import WeiboApi, { type SearchPage, type WeiboRequest, type WeiboTrace } from '../../api/weibo.js'
import { isComplete, pendingArticleId } from '../../library/weibo-detail.js'
import { isSummary, needsLongText, setFullText } from '../../library/weibo-long-text.js'
import { markdownSource, renderMarkdown } from '../../library/weibo-markdown.js'
import type { TypeMblog } from '../../type/namespace/weibo.js'

export type FetchOptions = {
  signal: AbortSignal
  allowPartialPage?: boolean
  beforeRequest(): Promise<void>
  assertAccount(): void
  savePartial?(post: TypeMblog): Promise<void>
  onEvent?(event: { event: string; [key: string]: unknown }): void
}

export type ArchiveRow = {
  id: string
  account_uid: string
  is_retweet: number
  is_article: number
  raw_json: string
  post_publish_at: number
  complete: boolean
}

export { isComplete }

export function archiveRow(uid: string, post: TypeMblog): ArchiveRow {
  return {
    id: post.id,
    account_uid: uid,
    is_retweet: Number(!!post.retweeted_status),
    is_article: Number(!!post.article),
    raw_json: JSON.stringify(post),
    post_publish_at: post.created_timestamp_at,
    complete: isComplete(post),
  }
}

export default class FetchCustomer {
  private readonly api: WeiboApi

  constructor(request: WeiboRequest, trace?: WeiboTrace) {
    this.api = new WeiboApi(request, trace)
  }

  async fetchWorkbenchUser(uid: string, options: FetchOptions) {
    await options.beforeRequest()
    const user = await this.api.profile(uid, options.signal)
    return { user: { account_uid: uid, raw_json: JSON.stringify(user) } }
  }

  async fetchWorkbenchPage(uid: string, page: SearchPage, options: FetchOptions) {
    await options.beforeRequest()
    return this.api.searchProfile(uid, page, options.signal, options.allowPartialPage)
  }

  /** 外层微博与被转发微博的长文、文章分别补抓，已完成的部分随归档行保存。 */
  async fetchDetail(uid: string, post: TypeMblog, options: FetchOptions) {
    async function load(current: TypeMblog, detailType: 'show' | 'longtext' | 'article', resourceId: string, request: () => Promise<void>) {
      await options.beforeRequest()
      try {
        await request()
      } catch (error) {
        options.signal.throwIfAborted()
        if (error?.code !== 'WEIBO_UNAVAILABLE') throw error
        options.onEvent?.({
          event: 'detail_failed', uid, postId: post.id, detailPostId: current.id, detailType, resourceId, error,
        })
        return
      }
      // 下一项可能需要等待、重新登录或重启，先保存本条已经取得的部分。
      if (!isComplete(post)) await options.savePartial?.(post)
    }

    // 网页详情一次返回两层富文本。保留列表里的图片、文章等元数据，只合并 ID 匹配的完整正文。
    const quoted = post.retweeted_status
    if (needsLongText(post) && needsLongText(quoted)) {
      await load(post, 'show', post.bid, async () => {
        const result = await this.api.show(uid, post.bid, options.signal)
        if (result.idstr !== post.id || result.mblogid !== post.bid) return
        for (const [target, source] of [[post, result], [quoted, result.retweeted_status]] as const) {
          if (source?.idstr !== target.id || source.mblogid !== target.bid ||
              !source.text?.trim() || isSummary(source.text) || source.text === target.text) continue
          setFullText(target, source.text, source.text_raw, source.isMarkdown)
        }
      })
    }
    // 同一条转发内，同一篇文章即使请求失败也只尝试一次。空 ID 仍按层诊断。
    const attemptedArticles = new Set<string>()
    // 单段长文，或详情页仍缺少的那一段，才使用单独的展开接口。
    for (let current = post; current?.user; current = current.retweeted_status) {
      if (needsLongText(current)) {
        await load(current, 'longtext', current.bid, async () => {
          const detail = await this.api.longText(uid, current.bid, options.signal)
          if (detail === null) {
            // 保留列表正文，不能让后续的全文复用把摘要当成已下载的全文。
            current.longTextLoaded = false
            current.longTextUnavailable = true
            options.onEvent?.({
              event: 'longtext_unavailable', uid, postId: post.id, detailPostId: current.id, resourceId: current.bid,
            })
            return
          }
          if (detail.isMarkdown || current.isMarkdown) {
            const source = markdownSource(detail.longTextContent, detail.longTextContent_raw)
            setFullText(current, `<div class="markdown-body">${renderMarkdown(source)}</div>`, source, true)
          } else {
            setFullText(current, detail.longTextContent, detail.longTextContent_raw)
          }
        })
      }
      const id = pendingArticleId(current, post)
      if (id !== null && !attemptedArticles.has(id)) {
        if (id) attemptedArticles.add(id)
        await load(current, 'article', id, async () => {
          const result = await this.api.article(id, options.signal)
          // 转发和原微博可能引用同一篇文章。两层共用查询结果，保留列表正文和分享信息。
          for (let part = current; part?.user; part = part.retweeted_status) {
            if (pendingArticleId(part, post) !== id) continue
            if (result.state === 'available') part.article = result.article
            else if (result.state === 'deleted') part.articleDeleted = true
            else {
              part.articleUnavailable = true
              if (result.state === 'client_only') {
                // 仅保存文章卡片标题与已核对的提示语，不把响应里的设备、账号等查询参数写入档案。
                const title = part.page_info?.page_title
                part.article = {
                  object_id: id, title: typeof title === 'string' && title.trim() ? title.trim() : '微博文章',
                  content: result.message, clientOnly: true,
                }
              }
            }
          }
          if (result.state === 'available') return
          options.onEvent?.({
            uid, postId: post.id, detailPostId: current.id, resourceId: id,
            ...(result.state === 'deleted' ? { event: 'article_deleted' } :
              { event: 'article_unavailable', code: result.code, message: result.message }),
          })
        })
      }
    }
    return archiveRow(uid, post)
  }
}

export type WorkbenchFetcher = Pick<FetchCustomer, 'fetchWorkbenchUser' | 'fetchWorkbenchPage' | 'fetchDetail'>
