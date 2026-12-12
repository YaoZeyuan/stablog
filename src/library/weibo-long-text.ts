import type { TypeMblog } from '../type/namespace/weibo.js'

// 只识别列表末尾的网页控件，正文中用户写的“展开”是正常内容。
const expandControl = /<span\b[^>]*\bclass=["']expand["'][^>]*>\s*展开\s*<\/span>\s*$/i

export function isSummary(text: string) {
  return expandControl.test(text)
}

export function needsLongText(post: TypeMblog) {
  return !!post?.user && !post.longTextUnavailable && ((post.isLongText && !post.longTextLoaded) || isSummary(post.text))
}

export function summaryText(text: string) {
  return text.replace(expandControl, '')
}

export function setFullText(post: TypeMblog, text: string, raw?: string, isMarkdown?: boolean) {
  if (isMarkdown) post.isMarkdown = true
  post.text = text
  post.raw_text = post.text_raw = raw
  post.longTextLoaded = true
  delete post.longTextUnavailable
}
