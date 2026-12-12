import { escape } from 'lodash'
import { defaultTreeAdapter as tree, parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import { webLink } from './archive-image-markup.js'
import { isWeiboImageUrl } from './http/index.js'
import type { TypeMblog } from '../type/namespace/weibo.js'

// Node 26 支持同步加载 marked，供工作台和离线电子书的 React 渲染共用。
const { Marked } = require('marked') as typeof import('marked', { with: { 'resolution-mode': 'import' } })
const markdown = new Marked({
  gfm: true, breaks: true,
  renderer: {
    html({ text }) { return escape(text) },
    link({ href, tokens }) {
      const text = this.parser.parseInline(tokens)
      const url = webLink(href)
      return url ? '<a href="' + escape(url) + '" target="_blank" rel="noopener noreferrer">' + text + '</a>' : text
    },
    image({ href, text }) {
      const url = webLink(href)
      const label = escape(text)
      if (!url) return label
      if (!isWeiboImageUrl(new URL(url))) {
        return '<a href="' + escape(url) + '" target="_blank" rel="noopener noreferrer">' + (label || '查看图片') + '</a>'
      }
      return '<img src="' + escape(url) + '" alt="' + label + '">'
    },
  },
})

// 只有网页正文时，恢复微博插入的换行和表情名称。
function plainText(node: DefaultTreeAdapterTypes.Node): string {
  if (tree.isTextNode(node)) return node.value
  if (tree.isElementNode(node)) {
    if (node.tagName === 'br') return '\n'
    if (node.tagName === 'img') return node.attrs.find(attr => attr.name === 'alt')?.value ?? ''
    if (node.tagName === 'script' || node.tagName === 'style') return ''
  }
  return 'childNodes' in node ? node.childNodes.map(plainText).join('') : ''
}

export function markdownSource(text: string, raw?: string) {
  if (raw?.trim()) return raw
  return /<br\s*\/?>|<(?:a|img)\s/i.test(text) ? plainText(parseFragment(text)) : text
}

export function renderMarkdown(source: string) {
  return markdown.parse(source, { async: false })
}

export function markdownPost(post: TypeMblog) {
  // 早期备份只有解析后的外层 div。缺少原文时保留排版，不把 HTML 当原文复制。
  const saved = post.longTextLoaded && /^<div class="markdown-body">([\s\S]*)<\/div>$/.exec(post.text)
  if (!saved && post.isMarkdown !== true) return
  const raw = post.raw_text ?? post.text_raw
  const source = saved ? raw : markdownSource(post.text, raw)
  const html = saved && (post.isMarkdown || !source) ? saved[1] : renderMarkdown(source)
  return { source, html }
}
