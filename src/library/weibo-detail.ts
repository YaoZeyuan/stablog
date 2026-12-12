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

// 旧版新浪博客和 36 氪分享卡也标为 article。只保留微博中的分享信息，不请求站外正文。
export function isExternalArticle(page: TypeMblog['page_info']) {
  if (page?.type !== 'article') return false
  if (/^(?:1017|1005001):/.test(decodeCardValue(page.object_id))) return true
  const link = URL.parse(decodeCardValue(page.page_url), 'https://weibo.com/')
  const target = link?.protocol === 'sinaweibo:' && link.searchParams.has('url')
    ? URL.parse(link.searchParams.get('url'), 'https://weibo.com/') : link
  // 缺少 URL 或 ID 的微博卡仍须按原规则诊断，不能把解析失败当作站外链接。
  return !!target && ['https:', 'http:'].includes(target.protocol) &&
    !/(^|\.)weibo\.(com|cn)$/i.test(target.hostname)
}

export function needsArticle(post: TypeMblog) {
  return !post.article && post.articleDeleted !== true && post.page_info?.type === 'article' && !isExternalArticle(post.page_info)
}

export function isComplete(post: TypeMblog) {
  for (let current = post; current?.user; current = current.retweeted_status) {
    if (needsLongText(current) || needsArticle(current)) return false
  }
  return true
}

/** 兼容 sinaweibo scheme 中经过多次编码的 object_id、ttarticle 和早期 /p/ 链接。 */
export function articleId(page: TypeMblog['page_info']) {
  for (const value of [page.object_id, page.page_url]) {
    const match = /(?:^|1022:|[?&#]id=|\/show\/id\/|weibo\.com\/p\/)(\d{10,32})(?=$|[?&#/])/.exec(decodeCardValue(value))
    if (match) return match[1]
  }
  return ''
}
