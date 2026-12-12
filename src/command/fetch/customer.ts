import WeiboApi, { type SearchPage, type WeiboRequest } from '../../api/weibo.js'
import type { TypeMblog } from '../../type/namespace/weibo.js'

export type FetchOptions = {
  signal: AbortSignal
  beforeRequest(): Promise<void>
  assertAccount(): void
  onEvent?(event: { event: string; [key: string]: unknown }): void
}

export type ArchiveRow = {
  id: string
  author_uid: string
  is_retweet: number
  is_article: number
  raw_json: string
  post_publish_at: number
  complete: boolean
}

function needsLongText(post: TypeMblog) {
  return post.isLongText && !post.longTextLoaded
}

function needsArticle(post: TypeMblog) {
  return post.page_info?.type === 'article' && !post.article
}

export function archiveRow(uid: string, post: TypeMblog): ArchiveRow {
  let complete = true
  for (let current = post; current?.user; current = current.retweeted_status) {
    if (needsLongText(current) || needsArticle(current)) {
      complete = false
      break
    }
  }
  return {
    id: post.id,
    author_uid: uid,
    is_retweet: Number(!!post.retweeted_status),
    is_article: Number(!!post.article),
    raw_json: JSON.stringify(post),
    post_publish_at: post.created_timestamp_at,
    complete,
  }
}

/** 兼容 sinaweibo scheme 中经过多次编码的 object_id、ttarticle 和早期 /p/ 链接。 */
function articleId(page: TypeMblog['page_info']) {
  for (const value of [page.object_id, page.page_url]) {
    if (!value) continue
    let decoded = value
    for (let i = 0; i < 3 && decoded.includes('%'); i++) {
      try { decoded = decodeURIComponent(decoded) } catch { break }
    }
    const match = /(?:^|1022:|[?&#]id=|\/show\/id\/|weibo\.com\/p\/)(\d{10,32})(?=$|[?&#/])/.exec(decoded)
    if (match) return match[1]
  }
  return ''
}

async function renderMarkdown(content: string) {
  const { Marked } = await import('marked')
  const markdown = new Marked({
    renderer: {
      html({ text }) { return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') },
      link({ href, tokens }) { return /^https?:\/\//i.test(href) ? false : this.parser.parseInline(tokens) },
      image({ href }) { return /^https?:\/\//i.test(href) ? false : '' },
    },
  })
  return `<div class="markdown-body">${markdown.parse(content, { async: false })}</div>`
}

export default class FetchCustomer {
  private readonly api: WeiboApi

  constructor(request: WeiboRequest) {
    this.api = new WeiboApi(request)
  }

  async fetchWorkbenchUser(uid: string, options: FetchOptions) {
    await options.beforeRequest()
    const user = await this.api.profile(uid, options.signal)
    return { user: { author_uid: uid, raw_json: JSON.stringify(user) } }
  }

  async fetchWorkbenchPage(uid: string, page: SearchPage, options: FetchOptions) {
    await options.beforeRequest()
    return this.api.searchProfile(uid, page, options.signal)
  }

  /** 已保存的长文和文章可独立复用，一次请求失败只影响当前微博。 */
  async fetchDetail(uid: string, post: TypeMblog, options: FetchOptions) {
    try {
      for (let current = post; current?.user; current = current.retweeted_status) {
        if (needsLongText(current)) {
          await options.beforeRequest()
          const detail = await this.api.longText(uid, current.bid, options.signal)
          current.text = detail.isMarkdown ? await renderMarkdown(detail.longTextContent) : detail.longTextContent
          current.raw_text = detail.longTextContent_raw ?? current.raw_text
          current.longTextLoaded = true
        }
        if (needsArticle(current)) {
          await options.beforeRequest()
          current.article = await this.api.article(articleId(current.page_info), options.signal)
        }
      }
    } catch (error) {
      options.signal.throwIfAborted()
      if (error?.code !== 'WEIBO_UNAVAILABLE') throw error
      options.onEvent?.({ event: 'detail_failed', uid, postId: post.id, error })
    }
    return archiveRow(uid, post)
  }
}

export type WorkbenchFetcher = Pick<FetchCustomer, 'fetchWorkbenchUser' | 'fetchWorkbenchPage' | 'fetchDetail'>
