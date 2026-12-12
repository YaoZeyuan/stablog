import { isEmpty } from 'lodash'
import { defaultTreeAdapter as tree, html, parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import type { TypeMblog } from '../type/namespace/weibo.js'
import { webLink } from './archive-image-markup.js'
import { needsLongText, summaryText } from './weibo-long-text.js'
import { markdownSource } from './weibo-markdown.js'

type Node = DefaultTreeAdapterTypes.Node
type Element = DefaultTreeAdapterTypes.Element
type Links = TypeMblog['url_struct']
const { Marked } = require('marked') as typeof import('marked', { with: { 'resolution-mode': 'import' } })
// 在解析原生 Markdown 时丢弃图片节点，包括引用式图片和没有扩展名的图片地址。
const markdown = new Marked({ gfm: true, breaks: true, renderer: { image: () => '' } })
const hidden = new Set(['audio', 'embed', 'iframe', 'noscript', 'object', 'picture', 'script', 'style', 'template', 'title', 'video'])
const blocks = new Set(['article', 'div', 'figure', 'figcaption', 'p', 'section', 'table'])
const urlPattern = /(?:https?:)?\/\/[a-z0-9.-]+\/[\w./~%=?&#,+:;!@-]+/gi
const mediaLabel = /^(?:查看图片|查看视频|(?:.*的)?微博视频)$/

function attr(node: Element, key: string) {
  return node.attrs.find(item => item.name === key)?.value ?? ''
}

function quote(text: string) {
  return text.split('\n').map(line => line ? '> ' + line : '>').join('\n')
}

function isMedia(href: string) {
  const url = new URL(href)
  return /(^|\.)(?:sinaimg\.cn|(?:video|tv|photo)\.weibo\.com|weibocdn\.com)$/.test(url.hostname)
    || /(^|\.)weibo\.(?:com|cn)$/.test(url.hostname) && /^\/(?:tv|video|photo)(?:\/|$)/.test(url.pathname)
    || /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp|mp4|mov|m3u8|webm)$/i.test(url.pathname)
}

function code(node: Element, block: boolean) {
  const text = node.childNodes.filter(tree.isTextNode).map(child => child.value).join('')
  let length = block ? 3 : 1
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1)
  const fence = '`'.repeat(length)
  if (!block) return fence + text + fence
  const language = attr(node, 'class').match(/\blanguage-([\w+-]+)/)?.[1] ?? ''
  return '\n\n' + fence + language + '\n' + text.trimEnd() + '\n' + fence + '\n\n'
}

function renderBody(post: TypeMblog, shared?: Links) {
  // 转发的短链说明有时只出现在外层微博。优先使用当前层的说明。
  const links = [post.url_struct, shared].flatMap(list => Array.isArray(list) ? list : [])
  function link(address: string, label: string) {
    const match = links.find(item => item?.short_url === address)
    const href = webLink(match?.long_url) ?? webLink(address)
    if (!href) return label
    const info = typeof match?.url_title === 'string' ? match.url_title.trim() : ''
    const title = label === address && info ? info.replace(/</g, '&lt;') : label
    if (!title || isMedia(href) || mediaLabel.test(title) || mediaLabel.test(info)) return ''
    if (title === href) return href
    return '[' + title.replace(/([\[\]])/g, '\\$1') + '](' + href.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')'
  }

  function plain(text: string) {
    return text.replace(/</g, '&lt;').replace(urlPattern, value => {
      const address = value.replace(/[.,!?:;]+$/, '')
      return link(address, address) + value.slice(address.length)
    })
  }

  function visit(node: Node, inLink = false): string {
    if (tree.isTextNode(node)) return inLink ? node.value.replace(/</g, '&lt;') : plain(node.value)
    if (!tree.isElementNode(node) || node.namespaceURI !== html.NS.HTML) return ''
    const tag = node.tagName
    if (hidden.has(tag) || node.attrs.some(a => a.name === 'hidden')
      || /(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attr(node, 'style'))) return ''
    if (tag === 'br') return '\n'
    if (tag === 'code') return code(node, node.parentNode?.nodeName === 'pre')
    if (tag === 'pre' && !node.childNodes.some(child => child.nodeName === 'code')) return code(node, true)
    if (tag === 'img') {
      const alt = attr(node, 'alt') || attr(node, 'title')
      return /^\[[^\]\r\n]+\]$/.test(alt) || /(?:^|\s)(?:wb-emoticon|W_img_face|face|emoji|emoticon|wb)(?:\s|$)/i
        .test(attr(node, 'class') + ' ' + attr(node, 'type')) ? alt : ''
    }
    const text = node.childNodes.map(child => visit(child, inLink || tag === 'a')).join('')
    if (!text.trim()) return text
    if (tag === 'a') return attr(node, 'data-pid') ? '' : link(attr(node, 'href'), text.trim())
    if (tag === 'strong' || tag === 'b') return '**' + text + '**'
    if (tag === 'em' || tag === 'i') return '*' + text + '*'
    if (tag === 'del' || tag === 's') return '~~' + text + '~~'
    if (/^h[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + text.trim() + '\n\n'
    if (tag === 'blockquote') return '\n\n' + quote(text.trim()) + '\n\n'
    if (tag === 'li') return (node.parentNode?.nodeName === 'ol' ? '1. ' : '- ') + text.trim() + '\n'
    if (tag === 'tr') return '\n' + text.trim() + '\n'
    if (tag === 'th' || tag === 'td') return text + '  '
    if (blocks.has(tag) || tag === 'ul' || tag === 'ol') return '\n\n' + text.trim() + '\n\n'
    return text
  }

  function content(value: string) {
    if (!/[<&]/.test(value)) return plain(value)
    return parseFragment(value).childNodes.map(node => visit(node)).join('')
      .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  }

  const text = post.text || post.raw_text || post.text_raw || ''
  const raw = post.raw_text ?? post.text_raw
  const saved = post.longTextLoaded && text.startsWith('<div class="markdown-body">')
  let body: string
  if (needsLongText(post) || post.longTextUnavailable) body = content(summaryText(text))
  else if ((saved && raw) || (post.isMarkdown && !saved)) {
    body = content(markdown.parse(markdownSource(text, raw), { async: false }))
  } else if (post.longTextLoaded && text === raw) body = plain(text)
  else body = content(text)
  const article = post.article
  return [body.trim(), article?.title && '### ' + content(article.title), article?.content && content(article.content)]
    .filter(Boolean).join('\n\n')
}

/** 主微博的作者和时间由分卷写入方统一输出。转发内容独立缩进，保留其作者及文章。 */
export function renderMarkdownPost(post: TypeMblog): string {
  const body = renderBody(post)
  const original = post.retweeted_status
  if (!original) return body
  const visible = original.state !== 7 && original.state !== 8 && !isEmpty(original.user)
  const quoted = visible
    ? ['**@' + (original.user.screen_name || original.user.id) + '**', renderBody(original, post.url_struct)]
      .filter(Boolean).join('\n\n')
    : renderBody({ text: original.text } as TypeMblog) || '原微博不可见'
  return [body, quote(quoted)].filter(Boolean).join('\n\n')
}
