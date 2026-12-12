import fs from 'node:fs'
import { copyFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defaultTreeAdapter as tree, html, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import Base from '../base'
import { cacheArchiveImageWithSource, isDefaultWeiboAvatar, isNonemptyFile } from '../../library/archive-image-cache'
import { isEmotionUrl, readEmotion } from '../../library/weibo-emotions'
import {
  archiveImageLinks, archiveImages, imageSources, isAvatarImage, setImageLink, setImageSource, replaceMissingImage,
} from '../../library/archive-image-markup'
import PathConfig from '../../config/path'
import TypeTaskConfig from '../../type/namespace/task_config'

type Element = DefaultTreeAdapterTypes.Element

const DefaultAvatar = '../image/default-avatar.gif'
export const ImageConcurrency = 20
export type VolumeImages = Map<string, string[]>
type ImageStatus = 'downloaded' | 'cached' | 'failed'
type LocalImage = { path: string; source?: 'downloaded' | 'cached' }
export type ImageCounts = { total: number; downloaded: number; cached: number; failed: number }

async function runImageQueue<T>(items: T[], signal: AbortSignal | undefined, handle: (item: T) => Promise<unknown>) {
  let cursor = 0
  async function worker() {
    try {
      while (cursor < items.length) {
        signal?.throwIfAborted()
        await handle(items[cursor++])
      }
    } catch (error) {
      // 发生写盘等不可恢复的异常时，等待其他已开始的写操作退出，再清理临时目录。
      cursor = items.length
      throw error
    }
  }
  const workers = Array.from({ length: Math.min(items.length, ImageConcurrency) }, worker)
  try {
    await Promise.all(workers)
  } catch (error) {
    await Promise.allSettled(workers)
    throw error
  }
}

function remoteUrl(source: string) {
  const url = URL.parse(source.startsWith('//') ? `https:${source}` : source)
  if (url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url
}

// 一个 img 的候选地址是同一张图的不同来源。用首选地址去重，备用地址和 HTTP 重试不增加总数。
function imageKey(sources: string[]) {
  for (const source of sources) {
    if (/^data:image\//i.test(source) || isEmotionUrl(source) || source.startsWith('../image/')) return
    const url = remoteUrl(source)
    if (!url) continue
    if (isDefaultWeiboAvatar(url)) return
    url.hash = ''
    return url.href
  }
}

function element(tag: string, attributes: Record<string, string>) {
  return tree.createElement(tag, html.NS.HTML, Object.entries(attributes).map(([name, value]) => ({ name, value })))
}

function addPhotoViewers(document: DefaultTreeAdapterTypes.Document, resources: (Element | { link: Element })[]) {
  const root = document.childNodes.find(tree.isElementNode)
  const body = root?.childNodes.find((child): child is Element => tree.isElementNode(child) && child.tagName === 'body')
  if (!body) return
  // One native, script-free popover per local photo, shared by repeated links and thumbnails.
  const viewers = new Map<string, string>()
  for (const resource of resources) {
    const link = 'link' in resource
    const item = link ? resource.link : resource
    const parent = item.parentNode
    if (!parent || !tree.isElementNode(parent)) continue
    if (!link && (parent.tagName !== 'div' ||
      !parent.attrs.some(attr => attr.name === 'class' && attr.value.split(/\s+/).includes('m-imghold-square')))) continue
    const source = item.attrs.find(attr => attr.name === (link ? 'href' : 'src'))?.value
    if (!source?.startsWith('../image/')) continue
    let id = viewers.get(source)
    if (!id) {
      id = 'archive-photo-' + (viewers.size + 1)
      viewers.set(source, id)
      const viewer = element('div', { id, class: 'archive-photo', popover: 'auto', role: 'dialog', 'aria-label': '微博图片' })
      const close = element('button', { type: 'button', popovertarget: id, popovertargetaction: 'hide' })
      tree.insertText(close, '关闭大图 ×')
      tree.appendChild(viewer, close)
      tree.appendChild(viewer, element('img', { src: source, loading: 'lazy', alt: '微博图片' }))
      tree.appendChild(body, viewer)
    }
    const trigger = element('button', {
      type: 'button', class: link ? 'archive-photo-link' : 'archive-photo-thumb',
      popovertarget: id, 'aria-label': '查看大图',
    })
    tree.insertBefore(parent, trigger, item)
    const children = link ? [...item.childNodes] : [item]
    for (const child of children) {
      tree.detachNode(child)
      tree.appendChild(trigger, child)
    }
    // Browsers without popover support keep the local link.
    if (link) {
      if (!children.length) tree.insertText(trigger, '查看图片')
      tree.insertText(item, children.filter(tree.isTextNode).map(node => node.value).join('').trim() || '查看图片')
    }
  }
}

class GenerateBase extends Base {
  imageQuilty: TypeTaskConfig.imageQuilty = 'hd'
  protected workingDirectory?: string
  protected signal?: AbortSignal
  private readonly archivedImages = new Map<string, Promise<LocalImage | undefined>>()
  private readonly failedUrls = new Set<string>()
  private readonly imageState = new Map<string, ImageStatus | 'pending'>()
  private readonly counts: ImageCounts = { total: 0, downloaded: 0, cached: 0, failed: 0 }
  protected onImages?: (counts: ImageCounts) => void

  protected collectImages(content: string, queue: VolumeImages) {
    if (this.imageQuilty === 'none') return 0
    const document = parse(content)
    const images = [...archiveImages(document), ...archiveImageLinks(document)]
    for (const image of images) {
      const sources = 'link' in image ? [image.source.href] : imageSources(image)
      const key = imageKey(sources)
      if (!key) continue
      this.imageState.set(key, 'pending')
      if (!queue.has(key)) queue.set(key, sources)
    }
    this.counts.total = this.imageState.size
    return this.counts.total
  }

  protected async prepareVolumeImages(queue: VolumeImages) {
    // 按卷跨日期排队。头像和正文中重复的地址只占一个下载位，避免逐页等待慢请求。
    await runImageQueue([...queue.values()], this.signal, sources => this.resolveImage(sources))
    queue.clear()
  }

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

  protected prepareResources(exportHtml: boolean) {
    this.archivedImages.clear()
    fs.mkdirSync(this.htmlCacheHtmlPath, { recursive: true })
    // PDF 排版直接加载插件内的样式，只需准备图片。
    const resources = {
      ...(exportHtml && { css: ['archive-preview.css', 'catalog.css', 'customer.css', 'markdown.css', 'normalize.css'] }),
      image: ['default-avatar.gif'],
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
    const resources = [...archiveImages(document), ...archiveImageLinks(document)]
    await runImageQueue(resources, this.signal, async resource => {
      if (!('link' in resource)) return this.localizeImage(resource)
      const omit = this.imageQuilty === 'none'
      const local = omit ? undefined : await this.resolveImage([resource.source.href])
      setImageLink(resource.link, local)
      if (!local) tree.insertText(resource.link, omit ? '（未导出图片）' : '（图片不可用）')
    })
    if (this.imageQuilty !== 'none') addPhotoViewers(document, resources)
    return serialize(document)
  }

  private async localizeImage(image: Element) {
    const sources = imageSources(image)
    if (this.imageQuilty === 'none') {
      replaceMissingImage(image, { omit: true })
      return
    }

    let localSource = await this.resolveImage(sources)
    localSource ??= isAvatarImage(image) ? DefaultAvatar : undefined
    if (!localSource) {
      replaceMissingImage(image)
      return
    }

    setImageSource(image, localSource)
  }

  private async resolveImage(sources: string[]) {
    let local: LocalImage | undefined
    for (const source of new Set(sources)) {
      local = await this.localImage(source)
      if (local) break
    }
    const key = this.onImages && imageKey(sources)
    const previous = key && this.imageState.get(key)
    if (previous === 'pending' || (previous === 'failed' && local?.source)) {
      // 另一卷可能成功补回之前失败的同一张图。
      if (previous === 'failed') this.counts.failed--
      const outcome = local?.source ?? 'failed'
      this.imageState.set(key, outcome)
      this.counts[outcome]++
      this.onImages({ ...this.counts })
    }
    return local?.path
  }

  private async localImage(source: string): Promise<LocalImage | undefined> {
    this.signal?.throwIfAborted()
    if (/^data:image\//i.test(source)) return { path: source }
    if (isEmotionUrl(source)) {
      let result = this.archivedImages.get(source)
      if (!result) {
        const data = readEmotion(source)
        if (!data) return
        const filename = 'emotion-' + path.basename(source)
        result = writeFile(path.join(this.htmlCacheImgPath, filename), data).then(() => ({ path: '../image/' + filename }))
        this.archivedImages.set(source, result)
      }
      return result
    }
    if (source.startsWith('../image/')) {
      let file: string
      try {
        file = fileURLToPath(new URL(source, pathToFileURL(path.join(this.htmlCacheHtmlPath, 'index.html'))))
      } catch {
        return
      }
      return path.dirname(file) === this.htmlCacheImgPath && await isNonemptyFile(file) ? { path: source } : undefined
    }

    const url = remoteUrl(source)
    if (!url) return
    if (isDefaultWeiboAvatar(url)) return { path: DefaultAvatar }

    const fragment = url.hash
    url.hash = ''
    const key = url.href
    let image = this.archivedImages.get(key)
    if (!image) {
      image = this.archiveImage(url)
      this.archivedImages.set(key, image)
    }
    const archived = await image
    if (archived) return { ...archived, path: archived.path + fragment }
  }

  private async archiveImage(url: URL) {
    if (this.failedUrls.has(url.href)) return
    const cached = await cacheArchiveImageWithSource(url, this.signal)
    if (!cached) {
      this.failedUrls.add(url.href)
      return
    }
    this.signal?.throwIfAborted()
    const filename = path.basename(cached.filename)
    await copyFile(cached.filename, path.join(this.htmlCacheImgPath, filename))
    return { path: `../image/${filename}`, source: cached.source }
  }
}

export default GenerateBase
