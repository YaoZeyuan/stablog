import { isEmpty } from 'lodash'
import { defaultTreeAdapter as tree, html, parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import type { TypeMblog } from '../type/namespace/weibo'
import { renderWeiboText } from './archive-image-markup'
import { needsLongText, summaryText } from './weibo-long-text'
import { markdownPost } from './weibo-markdown'

type Links = TypeMblog['url_struct']

const hidden = new Set(['audio', 'embed', 'iframe', 'noscript', 'object', 'script', 'style', 'template', 'title', 'video'])
const blocks = new Set(['article', 'blockquote', 'caption', 'div', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'hr', 'li', 'ol', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr', 'ul'])

// 只转换显示在正文里的短链。单独渲染链接可沿用工作台的标题选择规则，
// 无需为普通文字或表情读取图片资源库。
function linkLabels(text: string, links?: Links, shared?: Links): string {
  if ((!links?.length && !shared?.length) || !/https?:\/\/t\.cn\//i.test(text)) return text
  return text.replace(/\[[^[\]\r\n]*\]|https?:\/\/t\.cn\/[a-z0-9_-]+/gi, token =>
    token.startsWith('[') ? token : visibleText(renderWeiboText(token, true, links, shared)))
}

export function visibleText(text: string, links?: Links, shared?: Links): string {
  if (!text) return ''
  if (!/[<&]/.test(text)) return linkLabels(text, links, shared)
  const parts: string[] = []
  function visit(parent: DefaultTreeAdapterTypes.ParentNode, allowLinks: boolean) {
    for (const node of parent.childNodes) {
      if (tree.isTextNode(node)) {
        parts.push(allowLinks ? linkLabels(node.value, links, shared) : node.value)
        continue
      }
      if (!tree.isElementNode(node) || node.namespaceURI !== html.NS.HTML) continue
      const tag = node.tagName
      if (hidden.has(tag) || node.attrs.some(attr => attr.name === 'hidden'
        || (attr.name === 'style' && /(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attr.value)))) continue
      if (tag === 'img') {
        const alt = node.attrs.find(attr => attr.name === 'alt')?.value
        if (alt && (/^\[[^\]\r\n]*\]$/.test(alt) || node.attrs.some(attr =>
          (attr.name === 'class' || attr.name === 'type') && /(?:^|\s)(?:wb-emoticon|W_img_face|face|emoji|emoticon|wb)(?:\s|$)/i.test(attr.value)))) {
          parts.push(alt)
        }
        continue
      }
      const block = blocks.has(tag)
      if (block || tag === 'br') parts.push('\n')
      visit(node, allowLinks && tag !== 'a' && tag !== 'code' && tag !== 'pre')
      if (block) parts.push('\n')
    }
  }
  visit(parseFragment(text), true)
  return parts.join('').replace(/[ \t\u00a0]+/g, ' ').replace(/(?: *\n *)+/g, '\n').trim()
}

// 与 Base 的 PostText 一致，未补全时只检索摘要。已补全的纯文本需原样保留尖括号和实体。
function body(post: TypeMblog, shared?: Links) {
  const text = post.text ?? ''
  if (needsLongText(post) || post.longTextUnavailable) return visibleText(summaryText(text), post.url_struct, shared)
  const markdown = markdownPost(post)
  if (markdown) return visibleText(markdown.html, post.url_struct, shared)
  if (post.longTextLoaded && text === post.raw_text) return linkLabels(text, post.url_struct, shared)
  return visibleText(text, post.url_struct, shared)
}

function articleText(article: TypeMblog['article']) {
  return article ? [article.title, visibleText(article.content)].filter(Boolean).join('\n') : ''
}

export function archiveSearchText(post: TypeMblog) {
  const quoted = post.retweeted_status
  const visible = quoted && quoted.state !== 7 && quoted.state !== 8 && !isEmpty(quoted.user)
  return {
    body: body(post),
    // 已删除或不可见的原博只显示接口返回的提示，不显示原始备份中的文章。
    quote: visible ? body(quoted, post.url_struct) : visibleText(quoted?.text),
    article: articleText(post.article),
    quoteArticle: visible ? articleText(quoted.article) : '',
  }
}
