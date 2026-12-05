import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { copyFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defaultTreeAdapter as tree, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import Base from '../base'
import http from '../../library/http'
import PathConfig from '../../config/path'
import StringUtil from '../../library/util/string'
import TypeTaskConfig from '../../type/namespace/task_config'

type Element = DefaultTreeAdapterTypes.Element
type ParentNode = DefaultTreeAdapterTypes.ParentNode

const DefaultAvatar = '../image/default-avatar.gif'
const ImageBatchSize = 10
const ImageExtensions = new Set(['.avif', '.bmp', '.gif', '.ico', '.jpeg', '.jpg', '.png', '.svg', '.tif', '.tiff', '.webp'])
const ImageSourceAttributes = [
  'data-src', 'data-original', 'data-lazy-src', 'src', 'data-avatar-large', 'data-profile-image',
]
const ImageSrcsetAttributes = ['srcset', 'data-srcset']
const ReplacedImageAttributes = new Set([...ImageSourceAttributes, ...ImageSrcsetAttributes, 'sizes', 'data-archive-avatar'])

function attribute(element: Element, name: string) {
  return element.attrs.find(attr => attr.name === name && !attr.namespace)?.value.trim() ?? ''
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

function* imageElements(parent: ParentNode): Generator<Element> {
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

function imageSources(image: Element) {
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

function replaceMissingImage(image: Element) {
  const placeholder = tree.createElement('span', image.namespaceURI, [
    { name: 'class', value: 'archive-image-unavailable' },
    { name: 'role', value: 'img' },
    { name: 'aria-label', value: attribute(image, 'alt') || '图片不可用' },
  ])
  tree.insertText(placeholder, '[图片不可用]')
  tree.insertBefore(image.parentNode!, placeholder, image)
  tree.detachNode(image)
}

async function isCached(filename: string) {
  const info = await stat(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  return Boolean(info?.isFile() && info.size > 0)
}

function legacyImageCacheName(source: URL, digest: string) {
  let pathname = source.pathname
  if (!path.posix.extname(pathname)) pathname += '.jpg'
  return StringUtil.encodeFilename(`${digest}_${pathname.slice(-50)}`)
}

class GenerateBase extends Base {
  imageQuilty: TypeTaskConfig.imageQuilty = 'hd'
  protected workingDirectory?: string
  protected signal?: AbortSignal
  private readonly archivedImages = new Map<string, Promise<string | undefined>>()

  get htmlCachePath() {
    if (this.workingDirectory === undefined) {
      throw new Error('HTML 归档工作目录未初始化')
    }
    return this.workingDirectory
  }

  get htmlCacheHtmlPath() {
    return path.resolve(this.htmlCachePath, 'html')
  }

  get htmlCacheImgPath() {
    return path.resolve(this.htmlCachePath, 'image')
  }

  protected prepareHtmlResources() {
    this.archivedImages.clear()
    fs.mkdirSync(PathConfig.imgCachePath, { recursive: true })
    fs.mkdirSync(this.htmlCacheHtmlPath, { recursive: true })
    const resources = {
      css: ['bootstrap.css', 'customer.css', 'markdown.css', 'normalize.css'],
      font: ['iconfont.ttf'],
      image: ['cover.jpg', 'kanshan.png', 'sprite.svg', 'default-avatar.gif'],
    }
    for (const [directory, filenames] of Object.entries(resources)) {
      const destination = path.join(this.htmlCachePath, directory)
      fs.mkdirSync(destination, { recursive: true })
      for (const filename of filenames) {
        fs.copyFileSync(path.join(PathConfig.resourcePath, directory, filename), path.join(destination, filename))
      }
    }
  }

  async processContent(content: string) {
    const document = parse(content)
    const images = [...imageElements(document)]
    for (let index = 0; index < images.length; index += ImageBatchSize) {
      this.signal?.throwIfAborted()
      await Promise.all(images.slice(index, index + ImageBatchSize).map(image => this.localizeImage(image)))
    }
    return serialize(document)
  }

  private async localizeImage(image: Element) {
    const sources = imageSources(image)
    if (this.imageQuilty === 'none') {
      tree.detachNode(image)
      return
    }

    const isAvatar = attribute(image, 'data-archive-avatar') === 'true'
    let localSource: string | undefined
    for (const source of new Set(sources)) {
      localSource = await this.localImage(source)
      if (localSource) break
    }
    localSource ??= isAvatar ? DefaultAvatar : undefined
    if (!localSource) {
      replaceMissingImage(image)
      return
    }

    image.attrs = image.attrs.filter(attr => !ReplacedImageAttributes.has(attr.name))
    image.attrs.push({ name: 'src', value: localSource })
  }

  private async localImage(source: string) {
    this.signal?.throwIfAborted()
    if (/^data:image\//i.test(source)) return source
    if (source.startsWith('../image/')) {
      let file: string
      try {
        file = fileURLToPath(new URL(source, pathToFileURL(path.join(this.htmlCacheHtmlPath, 'index.html'))))
      } catch {
        return
      }
      return path.dirname(file) === this.htmlCacheImgPath && await isCached(file) ? source : undefined
    }

    const url = URL.parse(source.startsWith('//') ? `https:${source}` : source)
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    if (/(^|\.)sinaimg\.cn$/i.test(url.hostname) && /\/default_avatar_male_180(?:\.gif|&\d+)?$/i.test(url.pathname)) {
      return DefaultAvatar
    }

    const fragment = url.hash
    url.hash = ''
    const key = url.href
    let image = this.archivedImages.get(key)
    if (!image) {
      image = this.archiveImage(url)
      this.archivedImages.set(key, image)
    }
    const archived = await image
    if (archived) return archived + fragment
  }

  private async archiveImage(url: URL) {
    const digest = createHash('md5').update(url.href).digest('hex')
    const extension = path.posix.extname(url.pathname).toLowerCase()
    const filename = digest + (ImageExtensions.has(extension) ? extension : '.jpg')
    const cached = path.join(PathConfig.imgCachePath, filename)
    if (!await isCached(cached)) {
      const legacy = path.join(PathConfig.imgCachePath, legacyImageCacheName(url, digest))
      if (await isCached(legacy)) {
        await copyFile(legacy, path.join(this.htmlCacheImgPath, filename))
        return `../image/${filename}`
      }
      let bytes: Buffer
      try {
        bytes = await http.downloadImg(url, this.signal)
      } catch (error) {
        this.signal?.throwIfAborted()
        this.log(`图片下载失败（${url.hostname}）。${(error as Error).message}`)
        return
      }
      const temporary = `${cached}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, bytes, { flag: 'wx' })
        await rename(temporary, cached)
      } finally {
        await rm(temporary, { force: true })
      }
    }
    this.signal?.throwIfAborted()
    await copyFile(cached, path.join(this.htmlCacheImgPath, filename))
    return `../image/${filename}`
  }
}

export default GenerateBase
