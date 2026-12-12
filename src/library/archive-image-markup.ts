import { defaultTreeAdapter as tree, html, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import { isWeiboImageUrl } from './http'
import { emotionSource, emotionUrl } from './weibo-emotions'
import type { TypeMblog } from '../type/namespace/weibo'

type Element = DefaultTreeAdapterTypes.Element
type ParentNode = DefaultTreeAdapterTypes.ParentNode

const ImageSourceAttributes = [
  'data-src', 'data-original', 'data-lazy-src', 'src', 'data-avatar-large', 'data-profile-image',
]
const ImageSrcsetAttributes = ['srcset', 'data-srcset']
const ReplacedImageAttributes = new Set([...ImageSourceAttributes, ...ImageSrcsetAttributes, 'sizes', 'data-archive-avatar'])

function attribute(element: Element, name: string) {
  return element.attrs.find(attr => attr.name === name && !attr.namespace)?.value.trim() ?? ''
}

const emoticonClass = 'wb-emoticon'
const emoticonSource = /^(?:https?:)?\/\/(?:[\w-]+\.)*sina(?:img|js)\.cn\/(?:[^?#]*\/)?(?:expression|emoticon|emoji)\//i
const bodyTags = new Set([
  'a', 'article', 'b', 'blockquote', 'caption', 'del', 'div', 'em', 'figcaption', 'figure', 'font',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'i', 'ins', 'li', 'mark', 'ol', 'p', 'picture', 'q', 's', 'section',
  'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul',
])

// 原始表情图片可能带查询参数，也可能已经换过 CDN 路径。优先按原图识别，再查别名。
function markEmoticon(image: Element) {
  const classes = attribute(image, 'class').split(/\s+/).filter(Boolean)
  if (classes.includes(emoticonClass) && /^\.\.\/image\/emotion-[\da-f]{32}\.(?:png|gif|jpg)$/.test(attribute(image, 'src'))) return
  if (!classes.includes(emoticonClass) && !/^(?:face|wb|emoticon|emoji)$/i.test(attribute(image, 'type'))
    && !classes.some(name => /^(?:W_img_face|face|emoji|emoticon)$/i.test(name))
    && !ImageSourceAttributes.some(name => emoticonSource.test(attribute(image, name))
      || /^(?:https?:)?\/\/face\.t\.sinajs\.cn\//i.test(attribute(image, name)))) return
  if (!classes.includes(emoticonClass)) {
    const existing = image.attrs.find(attr => attr.name === 'class')
    if (existing) existing.value = [...classes, emoticonClass].join(' ')
    else image.attrs.push({ name: 'class', value: emoticonClass })
  }
  const label = attribute(image, 'alt') || attribute(image, 'title')
  const url = imageSources(image).map(emotionSource).find(Boolean)
    ?? emotionUrl(label) ?? emotionUrl(attribute(image, 'title')) ?? (label && emotionUrl('[' + label + ']'))
  if (url) setImageSource(image, url)
  else replaceMissingImage(image)
}

export function webLink(value: string | undefined) {
  if (typeof value !== 'string') return
  const href = value.trim()
  if (!/^(?:https?:\/\/|\/)/i.test(href) || /[\\\u0000-\u001f]/.test(href)) return
  const url = URL.parse(href, 'https://weibo.com/')
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
  return url.href
}

function linkedImage(value: string) {
  const href = webLink(value)
  if (!href || emoticonSource.test(href)) return
  const source = new URL(href)
  if (!isWeiboImageUrl(source) || source.hostname === 'face.t.sinajs.cn') return
  if (/\.(?:avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)$/i.test(source.pathname)) return source
}

// 纯文本中的原图地址单独成链，保留原文和周围标点。已有链接、代码块等不切分。
const imageText = /(?<![\w=\/.:?&%#-])(?:https?:)?\/\/(?:[\w-]+\.)*sina(?:img|js)\.cn\/[\w.\/~%=?&#,+:;!@-]+/gi
const skipImageLinks = new Set(['head', 'script', 'style', 'noscript', 'textarea', 'template', 'pre', 'code', 'kbd', 'samp'])

export function* archiveImageLinks(parent: ParentNode): Generator<{ link: Element; source: URL }> {
  for (const child of [...parent.childNodes]) {
    if (tree.isTextNode(child)) {
      let start = 0
      for (const match of child.value.matchAll(imageText)) {
        const text = match[0].replace(/[.,!?:;]+$/, '')
        const source = linkedImage(text)
        if (!source) continue
        const link = tree.createElement('a', html.NS.HTML, [{ name: 'href', value: source.href }])
        tree.insertText(link, text)
        if (match.index > start) tree.insertTextBefore(parent, child.value.slice(start, match.index), child)
        tree.insertBefore(parent, link, child)
        start = match.index + text.length
        yield { link, source }
      }
      if (start) child.value = child.value.slice(start)
    } else if (tree.isElementNode(child) && child.namespaceURI === html.NS.HTML && !skipImageLinks.has(child.tagName)) {
      if (child.tagName === 'a') {
        // 微博的「查看图片」链接通常只带一个图标，原图在 href，与内部 img 无关。
        const source = linkedImage(attribute(child, 'href'))
        if (source) yield { link: child, source }
      } else {
        yield* archiveImageLinks(child)
      }
    }
  }
}

export function setImageLink(link: Element, href: string | undefined) {
  link.attrs = link.attrs.filter(attr => !['href', 'target', 'rel', 'download', 'ping', 'referrerpolicy', 'attributionsrc'].includes(attr.name))
  if (href) link.attrs.push({ name: 'href', value: href })
}

type Links = TypeMblog['url_struct']

function shortLink(text: string, sources: Links[]) {
  for (const links of sources) {
    if (!Array.isArray(links)) continue
    const match = links.find(item => item?.short_url === text)
    // 纯文本长微博可能只剩 t.cn 短链。此时 long_url 指向相册页面，原图在 pic_infos 里。
    if (match?.url_title === '查看图片' && Array.isArray(match.pic_ids) && match.pic_ids.length === 1) {
      const picture = match.pic_infos?.[match.pic_ids[0]]
      const original = linkedImage(picture?.large?.url ?? picture?.woriginal?.url ?? '')
      if (original) {
        original.protocol = 'https:'
        return { href: original.href, title: match.url_title }
      }
    }
    const href = webLink(match?.long_url)
    if (href) return { href, title: match.url_title }
  }
  return { href: text, title: undefined }
}

function renderInline(parent: ParentNode, sources: Links[], inLink = false) {
  for (const node of [...parent.childNodes]) {
    if (tree.isTextNode(node)) {
      let start = 0
      // 微博的 emoticonRender 也登记了空方括号，是否替换由清单决定。
      for (const match of node.value.matchAll(/\[[^[\]\r\n]*\]|https?:\/\/t\.cn\/[a-z0-9_-]+/gi)) {
        const text = match[0]
        let element: Element
        if (text.startsWith('[')) {
          const url = emotionUrl(text)
          if (!url) continue
          element = tree.createElement('img', html.NS.HTML, [
            { name: 'class', value: emoticonClass }, { name: 'alt', value: text }, { name: 'src', value: url },
          ])
        } else {
          if (inLink) continue
          const { href, title } = shortLink(text, sources)
          element = tree.createElement('a', html.NS.HTML, [
            { name: 'href', value: href }, { name: 'target', value: '_blank' }, { name: 'rel', value: 'noopener noreferrer' },
          ])
          tree.insertText(element, typeof title === 'string' && title.trim() ? title : text)
        }
        if (match.index > start) tree.insertTextBefore(parent, node.value.slice(start, match.index), node)
        tree.insertBefore(parent, element, node)
        start = match.index + text.length
      }
      if (start) node.value = node.value.slice(start)
    } else if (tree.isElementNode(node) && node.namespaceURI === html.NS.HTML) {
      if (node.tagName === 'img') markEmoticon(node)
      else if (bodyTags.has(node.tagName)) renderInline(node, sources, inLink || node.tagName === 'a')
    }
  }
}

export function renderWeiboText(text: string, plain = false, ...sources: Links[]) {
  if (!plain && !/\[|&#|<img\b|https?:\/\/t\.cn\//i.test(text)) return text
  // 纯文本长文没有 HTML 转义，必须先创建文本节点，不能把正文里的尖括号解析成标签。
  const fragment = plain ? tree.createDocumentFragment() : parseFragment(text)
  if (plain) tree.insertText(fragment, text)
  renderInline(fragment, sources)
  return serialize(fragment)
}

function sourcesFromSet(element: Element, name: string) {
  const sources: string[] = []
  let candidates = attribute(element, name)
  while ((candidates = candidates.replace(/^[,\s]+/, ''))) {
    const url = candidates.match(/^\S+/)![0]
    sources.push(url.replace(/,+$/, ''))
    candidates = candidates.slice(url.length)
    if (!url.endsWith(',')) {
      const next = candidates.indexOf(',')
      if (next === -1) break
      candidates = candidates.slice(next + 1)
    }
  }
  return sources
}

export function* imageElements(parent: ParentNode): Generator<Element> {
  for (const child of [...parent.childNodes]) {
    if (!tree.isElementNode(child)) continue
    if (child.tagName === 'script' || child.tagName === 'noscript') {
      tree.detachNode(child)
    } else if (child.tagName === 'img' && child.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      yield child
    } else {
      yield* imageElements(child)
    }
  }
}

// 有些文章图片直接来自 HTML，未经过 renderWeiboText。
export function* archiveImages(parent: ParentNode) {
  for (const image of imageElements(parent)) {
    markEmoticon(image)
    if (image.parentNode) yield image
  }
}

export function imageSources(image: Element) {
  const sources = ImageSourceAttributes.map(name => attribute(image, name))
  sources.push(...ImageSrcsetAttributes.flatMap(name => sourcesFromSet(image, name)))
  const parent = image.parentNode
  if (parent && tree.isElementNode(parent) && parent.tagName === 'picture') {
    for (const child of [...parent.childNodes]) {
      if (tree.isElementNode(child) && child.tagName === 'source') {
        sources.push(...ImageSrcsetAttributes.flatMap(name => sourcesFromSet(child, name)))
        tree.detachNode(child)
      }
    }
  }
  return sources.filter(Boolean)
}

export function isAvatarImage(image: Element) {
  return attribute(image, 'data-archive-avatar') === 'true'
}

export function setImageSource(image: Element, source: string) {
  image.attrs = image.attrs.filter(attr => !ReplacedImageAttributes.has(attr.name))
  image.attrs.push({ name: 'src', value: source })
}

export function replaceMissingImage(image: Element, { omit = false } = {}) {
  const label = attribute(image, 'class').split(/\s+/).includes(emoticonClass)
    && (attribute(image, 'alt') || attribute(image, 'title'))
  if (label) {
    tree.insertTextBefore(image.parentNode!, label, image)
  } else if (!omit) {
    const placeholder = tree.createElement('span', image.namespaceURI, [
      { name: 'class', value: 'archive-image-unavailable' },
      { name: 'role', value: 'img' },
      { name: 'aria-label', value: attribute(image, 'alt') || '图片不可用' },
    ])
    tree.insertText(placeholder, '[图片不可用]')
    tree.insertBefore(image.parentNode!, placeholder, image)
  }
  tree.detachNode(image)
}
