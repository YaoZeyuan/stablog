import { createHmac } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { defaultTreeAdapter as tree, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import type { TypeMblog } from '../type/namespace/weibo.js'
import { isEmotionUrl, readEmotion } from '../library/weibo-emotions.js'

const require = createRequire(import.meta.url)
const { archiveImageLinks, archiveImages, imageSources, isAvatarImage, replaceMissingImage, setImageLink, setImageSource, webLink } =
  require('../library/archive-image-markup.js') as typeof import('../library/archive-image-markup.js')
const { cacheArchiveImage, isDefaultWeiboAvatar, isWeiboImageUrl } =
  require('../library/archive-image-cache.js') as typeof import('../library/archive-image-cache.js')
type Parent = DefaultTreeAdapterTypes.ParentNode
type PreviewImage = { sources: URL[]; kind: 'photo' | 'avatar' | 'job-avatar' }

const stylesheetNames = ['customer.css', 'markdown.css', 'normalize.css', 'archive-preview.css']
const staticFiles = new Map([
  ...stylesheetNames.map(name => ['/css/' + name, 'text/css; charset=utf-8'] as const),
  ['/css/image-viewer.css', 'text/css; charset=utf-8'],
  ['/font/iconfont.ttf', 'font/ttf'],
  ['/image/sprite.svg', 'image/svg+xml'],
  ['/image/default-avatar.gif', 'image/gif'],
])
const imageTypes: Record<string, string> = {
  '.avif': 'image/avif', '.bmp': 'image/bmp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.tif': 'image/tiff', '.tiff': 'image/tiff', '.webp': 'image/webp',
}
const removedElements = new Set(['audio', 'base', 'embed', 'iframe', 'link', 'meta', 'noscript', 'object',
  'script', 'source', 'style', 'template', 'track', 'video'])
const removedAttributes = new Set(['href', 'action', 'formaction', 'poster', 'srcdoc', 'background', 'style', 'autofocus',
  'target', 'rel', 'download', 'ping', 'attributionsrc', 'referrerpolicy'])
const missingImage = '<svg xmlns="http://www.w3.org/2000/svg" width="176" height="44"><rect width="176" height="44" rx="6" fill="#edf1ef"/><text x="88" y="27" text-anchor="middle" font-size="14" fill="#54665f">图片不可用</text></svg>'
const maxImageReferences = 4096

const localImage = /^\/archive-images\/([a-f0-9]{64})$/
const imageActionAttributes = new Set(['tabindex', 'role', 'aria-haspopup', 'aria-label'])

export function sanitizePreviewBody(parent: Parent, inLink = false) {
  for (const child of [...parent.childNodes]) {
    if (!tree.isElementNode(child)) continue
    if (child.namespaceURI !== 'http://www.w3.org/1999/xhtml' || removedElements.has(child.tagName)) {
      tree.detachNode(child)
      continue
    }
    const href = child.tagName === 'a' ? webLink(child.attrs.find(attr => attr.name === 'href')?.value) : undefined
    child.attrs = child.attrs.filter(attr => !attr.namespace && !attr.name.startsWith('on')
      && !removedAttributes.has(attr.name)
      && (attr.name !== 'src' || child.tagName === 'img'))
    if (href) child.attrs.push(
      { name: 'href', value: href },
      { name: 'target', value: '_blank' },
      { name: 'rel', value: 'noopener noreferrer' },
    )
    if (!inLink && child.tagName === 'img' && child.attrs.some(attr => attr.name === 'src' && localImage.test(attr.value))
      && !child.attrs.some(attr => attr.name === 'class' && /(?:^|\s)(?:wb-emoticon|icon-link|video-img)(?:\s|$)/.test(attr.value))) {
      const label = child.attrs.find(attr => attr.name === 'alt')?.value.trim()
      child.attrs = child.attrs.filter(attr => !imageActionAttributes.has(attr.name))
      child.attrs.push(
        { name: 'tabindex', value: '0' },
        { name: 'role', value: 'button' },
        { name: 'aria-haspopup', value: 'dialog' },
        { name: 'aria-label', value: label ? '放大图片，' + label : '放大图片' },
      )
    }
    sanitizePreviewBody(child, inLink || Boolean(href))
  }
}

function readImageSource(source: string) {
  const url = URL.parse(source.startsWith('//') ? `https:${source}` : source)
  return url && isWeiboImageUrl(url) ? url : undefined
}

function imageUrls(values: unknown[]) {
  return [...new Set(values)].filter((value): value is string => typeof value === 'string')
    .map(readImageSource).filter((url): url is URL => Boolean(url))
}

function assetHeaders(type: string) {
  return {
    'Content-Type': type,
    'Cache-Control': 'private, no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  }
}

async function sendAsset(response: ServerResponse, filename: string, type: string, cache = false) {
  const metadata = await stat(filename)
  response.writeHead(200, {
    ...assetHeaders(type), 'Content-Length': metadata.size,
    ...(cache && { 'Cache-Control': 'private, max-age=3600' }),
  })
  await pipeline(createReadStream(filename), response)
}

export function createArchivePreview(resourcePath: string, imageCachePath: string, session: string) {
  const WeiboView = require('../view/weibo.js').default as typeof import('../view/weibo.js').default
  // Browsers can't attach the API session header to an img request. Capabilities are
  // issued for authenticated archive and job records and contain no user URLs.
  const references = new Map<string, PreviewImage>()

  function registerImage(image: PreviewImage) {
    const token = createHmac('sha256', session)
      .update(JSON.stringify([image.kind, image.sources.map(source => source.href)]))
      .digest('hex')
    references.delete(token)
    references.set(token, image)
    if (references.size > maxImageReferences) references.delete(references.keys().next().value!)
    return `/archive-images/${token}`
  }

  function jobAvatar(values: unknown[]) {
    const sources = imageUrls(values).filter(url => !isDefaultWeiboAvatar(url))
    return sources.length ? registerImage({ sources, kind: 'job-avatar' }) : undefined
  }

  function render(posts: TypeMblog[], { deferCards = false } = {}) {
    if (!posts.length) return ''
    const document = parse(WeiboView.render(posts))
    const root = document.childNodes.find(node => tree.isElementNode(node) && node.tagName === 'html')
    if (!root || !tree.isElementNode(root)) return ''
    for (const node of root.childNodes) {
      if (!tree.isElementNode(node)) continue
      if (node.tagName === 'head') {
        for (const child of [...node.childNodes]) {
          if (tree.isElementNode(child) && child.tagName === 'link') {
            const href = child.attrs.find(attr => attr.name === 'href')?.value
            const path = href?.replace(/^\.\.\//, '/')
            if (path && staticFiles.get(path)?.startsWith('text/css')) {
              child.attrs = [{ name: 'rel', value: 'stylesheet' }, { name: 'href', value: path }]
              continue
            }
          }
          tree.detachNode(child)
        }
        const policy = tree.createElement('meta', node.namespaceURI, [
          { name: 'http-equiv', value: 'Content-Security-Policy' },
          { name: 'content', value: "default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'none'" },
        ])
        if (node.childNodes.length) tree.insertBefore(node, policy, node.childNodes[0])
        else tree.appendChild(node, policy)
      }
      if (node.tagName !== 'body') continue
      node.attrs.push({ name: 'class', value: 'workbench' })
      for (const image of archiveImages(node)) {
        const original = imageSources(image)
        const inline = original[0]
        if (inline && isEmotionUrl(inline)) continue
        const avatar = isAvatarImage(image)
        const sources = imageUrls(original)
        if (inline && /^data:image\//i.test(inline)) setImageSource(image, inline)
        else if (sources.length) setImageSource(image, registerImage({ sources, kind: avatar ? 'avatar' : 'photo' }))
        else if (avatar) setImageSource(image, '/image/default-avatar.gif')
        else replaceMissingImage(image)
      }
      sanitizePreviewBody(node)
      for (const { link, source } of archiveImageLinks(node)) {
        setImageLink(link, registerImage({ sources: [source], kind: 'photo' }))
        link.attrs = link.attrs.filter(attr => attr.name !== 'aria-haspopup')
        link.attrs.push({ name: 'aria-haspopup', value: 'dialog' })
      }
      // 先清洗再放进惰性模板，避免 iframe 解析时就请求整页图片。
      if (deferCards) {
        const container = node.childNodes.find(child => tree.isElementNode(child) && child.tagName === 'div'
          && child.attrs.some(attr => attr.name === 'class' && attr.value === 'container'))
        if (!container || !tree.isElementNode(container)) continue
        const template = tree.createElement('template', container.namespaceURI, []) as DefaultTreeAdapterTypes.Template
        const content = tree.createDocumentFragment()
        tree.setTemplateContent(template, content)
        for (const card of [...container.childNodes]) {
          tree.detachNode(card)
          tree.appendChild(content, card)
        }
        tree.appendChild(container, template)
      }
    }
    return serialize(document)
  }

  async function serve(pathname: string, request: IncomingMessage, response: ServerResponse) {
    if (request.method !== 'GET' || request.headers['sec-fetch-site'] === 'cross-site') return false
    if (isEmotionUrl(pathname)) {
      const image = readEmotion(pathname)
      if (!image) return false
      response.writeHead(200, {
        ...assetHeaders(imageTypes[extname(pathname)]),
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Content-Length': image.length,
      })
      response.end(image)
      return true
    }
    const type = staticFiles.get(pathname)
    if (type) {
      await sendAsset(response, join(resourcePath, pathname.slice(1)), type)
      return true
    }
    const token = localImage.exec(pathname)?.[1]
    const reference = token && references.get(token)
    if (!reference) return false
    const abort = new AbortController()
    const cancelled = () => abort.abort()
    response.once('close', cancelled)
    try {
      for (const source of reference.sources) {
        if (isDefaultWeiboAvatar(source)) {
          await sendAsset(response, join(resourcePath, 'image/default-avatar.gif'), 'image/gif')
          return true
        }
        const filename = await cacheArchiveImage(source, abort.signal)
        if (!filename) continue
        const file = await realpath(filename)
        if (dirname(file) !== await realpath(imageCachePath)) continue
        // 任务进度刷新时会重绘卡片，允许浏览器复用本次会话的头像。
        await sendAsset(response, file, imageTypes[extname(file)] ?? 'image/jpeg', reference.kind === 'job-avatar')
        return true
      }
      if (reference.kind === 'job-avatar') {
        response.writeHead(404, { ...assetHeaders('text/plain'), 'Cache-Control': 'private, max-age=60' })
        response.end()
      } else if (reference.kind === 'avatar') {
        await sendAsset(response, join(resourcePath, 'image/default-avatar.gif'), 'image/gif')
      } else {
        response.writeHead(200, assetHeaders('image/svg+xml'))
        response.end(missingImage)
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error
    } finally {
      response.off('close', cancelled)
    }
    return true
  }

  return { render, jobAvatar, serve }
}
