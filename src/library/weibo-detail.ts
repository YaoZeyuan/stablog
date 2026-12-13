import { isEmpty } from 'lodash'
import type { TypeMblog } from '../type/namespace/weibo.js'
import { needsLongText } from './weibo-long-text.js'

function decodeCardValue(value: unknown) {
  if (typeof value !== 'string') return ''
  let decoded = value.trim()
  for (let i = 0; i < 3 && decoded.includes('%'); i++) {
    try { decoded = decodeURIComponent(decoded) } catch { break }
  }
  return decoded
}

function numericId(value: unknown) {
  return /^(?:1022:)?(\d{10,32})$/.exec(decodeCardValue(value))?.[1] ?? ''
}

function cardUrl(value: unknown) {
  if (typeof value !== 'string') return null
  // 按层解析，避免把内层地址编码过的 & 和 # 当成外层参数。
  let address = value.trim()
  for (let i = 0; i <= 3 && address; i++) {
    const url = URL.parse(address, address.startsWith('/') ? 'https://weibo.com/' : undefined)
    if (url) return url
    if (!address.includes('%')) break
    try { address = decodeURIComponent(address) } catch { break }
  }
  return null
}

/** null 表示没有微博文章入口。已确认是微博文章但缺少 ID 时保留空串，交给接口层诊断。 */
function articleLinkId(url: URL | null, depth = 0): string | null {
  if (!url || depth > 3 || url.username || url.password || url.port) return null
  const { protocol, hostname, pathname, searchParams, hash } = url
  const path = pathname.replace(/\/$/, '')
  if (protocol === 'sinaweibo:') {
    if (hostname === 'articlebrowser' || hostname === 'browser') {
      if (searchParams.has('url')) return articleLinkId(cardUrl(searchParams.get('url')), depth + 1)
      if (hostname === 'articlebrowser') return numericId(searchParams.get('object_id'))
    }
    if (hostname === 'infopage') {
      const id = numericId(searchParams.get('containerid'))
      if (id.startsWith('100160')) return id
    }
    return null
  }
  if (protocol !== 'https:' && protocol !== 'http:') return null
  if (hostname === 'm.weibo.cn' && path === '/feature/applink') {
    return articleLinkId(cardUrl(searchParams.get('scheme')), depth + 1)
  }
  if (hostname === 'media.weibo.cn' && path === '/article') {
    return numericId(searchParams.get('id') ?? searchParams.get('object_id'))
  }
  const fragment = new URLSearchParams(hash.replace(/^#\/?/, ''))
  if (hostname === 'weibo.com' || hostname === 'www.weibo.com') {
    if (path === '/ttarticle/p/show' || path === '/ttarticle/x/m/show') {
      return numericId(searchParams.get('id') ?? fragment.get('id'))
    }
    const mobile = /^\/ttarticle\/x\/m\/show\/id\/([^/]+)$/.exec(path)
    if (mobile) return numericId(mobile[1])
    // /p/ 也承载个人主页和普通分享卡，只有旧版文章使用 100160。
    const legacy = /^\/p\/(100160\d+)$/.exec(path)
    if (legacy) return numericId(legacy[1])
  }
  if (hostname === 'card.weibo.com') {
    const mobile = /^\/article\/m\/show\/id\/([^/]+)$/.exec(path)
    if (mobile) return numericId(mobile[1])
    if (path === '/article/h5/s') return numericId(searchParams.get('cid') ?? fragment.get('cid'))
  }
  return null
}

// 转发原文的链接常放在外层微博。只使用同一张卡片的映射，不能取第一条外链。
function cardLongUrl(post: TypeMblog, root: TypeMblog) {
  const { object_id, page_id, page_url } = post.page_info
  const id = page_id || numericId(object_id)
  for (const links of post === root ? [post.url_struct] : [post.url_struct, root.url_struct]) {
    if (!Array.isArray(links)) continue
    const match = links.find(link => link?.long_url && (
      (object_id && (link.actionlog?.oid === object_id || link.object_id === object_id)) ||
      (id && link.page_id === id) ||
      (page_url && (link.ori_url === page_url || link.short_url === page_url))))
    if (match) return match.long_url
  }
}

export function articleId(post: TypeMblog, root = post): string | null {
  const page = post.page_info
  if (page?.type !== 'article') return null
  const card = cardUrl(page.page_url)
  // 有些外站原文在微博有独立的头条文章副本，优先采用卡片中明确的站内正文地址。
  const canvas = card?.protocol === 'sinaweibo:' && card.hostname === 'wbcanvas'
  const shortLink = card?.hostname === 't.cn' && ['http:', 'https:'].includes(card.protocol)
  if (page.page_url && !canvas && !shortLink) return articleLinkId(card)
  const target = cardLongUrl(post, root)
  if (target) return articleLinkId(cardUrl(target))
  // 仅有对象编号的历史记录只认已知的微博文章类型。wbcanvas 和短链本身不能证明是文章。
  if (page.page_url) return null
  const id = numericId(page.object_id)
  return /^(?:100160|230940|230963)/.test(id) ? id : null
}

export function articleResolved(post: TypeMblog) {
  return !!post.article || post.articleDeleted === true || post.articleUnavailable === true
}

export function savedArticleId(post: TypeMblog, root: TypeMblog) {
  return numericId(post.article?.object_id) || articleId(post, root)
    || numericId(post.page_info?.object_id) || numericId(post.page_info?.page_id)
}

/** 同一条转发的两层都可能附带原博文章。只在原博可见且有正文时省去外层的副本。 */
export function visiblePostParts(post: TypeMblog) {
  const quoted = post.retweeted_status
  const original = quoted && quoted.state !== 7 && quoted.state !== 8 && !isEmpty(quoted.user) ? quoted : undefined
  const article = post.article
  if (!article || !original?.article?.content?.trim()) return { original, article }
  const outerId = savedArticleId(post, post)
  const innerId = savedArticleId(original, post)
  // 旧档案缺少编号时，只凭标题无法判定是同一篇文章。
  const duplicate = outerId && innerId
    ? outerId === innerId
    : article.title === original.article.title && article.content === original.article.content
  return { original, article: duplicate ? undefined : article }
}

export function pendingArticleId(post: TypeMblog, root = post) {
  return articleResolved(post) ? null : articleId(post, root)
}

export function isComplete(post: TypeMblog) {
  for (let current = post; current?.user; current = current.retweeted_status) {
    if (needsLongText(current) || pendingArticleId(current, post) !== null) return false
  }
  return true
}
