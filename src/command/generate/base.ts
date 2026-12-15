import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { copyFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defaultTreeAdapter as tree, html, parse, serialize, type DefaultTreeAdapterTypes } from 'parse5'
import Base from '../base'
import { cacheArchiveImageWithSource, isDefaultWeiboAvatar, isNonemptyFile } from '../../library/archive-image-cache'
import { exportImageSource } from '../../library/export-image'
import { isEmotionUrl, readEmotion } from '../../library/weibo-emotions'
import {
  archiveImageLinks, archiveImages, imageSources, isAvatarImage, setImageLink, setImageSource, replaceMissingImage,
} from '../../library/archive-image-markup'
import PathConfig from '../../config/path'
import TypeTaskConfig from '../../type/namespace/task_config'

type Element = DefaultTreeAdapterTypes.Element

export const ImageConcurrency = 20
export type VolumeImages = Map<string, string[]>
type ImageStatus = 'downloaded' | 'cached' | 'failed'
type LocalImage = { path: string; source?: 'downloaded' | 'cached' }
export type ImageCounts = { total: number; downloaded: number; cached: number; failed: number }

async function runImageQueue<T>(items: T[], signal: AbortSignal | undefined, handle: (item: T) => Promise<unknown>,
  onError?: (error: unknown) => void) {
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
      onError?.(error)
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

const photoHost = /^w[xws]\d+\.sinaimg\.cn$/i

function remoteUrl(source: string) {
  const url = URL.parse(source.startsWith('//') ? `https:${source}` : source)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
  // 导入的旧档案可能只给了中图或缩略图。只替换微博配图的尺寸目录，保留参数和片段。
  if (!url.port && photoHost.test(url.hostname)) {
    url.pathname = url.pathname.replace(/^\/(?:mw\d+|orj\d+|wap\d+|thumbnail|bmiddle|thumb\d+)\/(?=[^/]+$)/i, '/large/')
  }
  return url
}

// 候选地址按原始优先级尝试。遇到本地资源即止，避免额外请求后面的低优先级图。
function* remoteCandidates(sources: string[]): Generator<URL, undefined> {
  for (const source of sources) {
    if (/^data:image\//i.test(source) || isEmotionUrl(source) || source.startsWith('../image/')) return
    const url = remoteUrl(source)
    if (!url) continue
    if (isDefaultWeiboAvatar(url)) return
    url.hash = ''
    yield url
  }
}

// 仅在微博大图目录按文件名复用。头像不同裁切尺寸、静态图标等可能同名，须保留完整地址。
function imageIdentity(url: URL) {
  if (!url.port && photoHost.test(url.hostname) && /^\/large\/[^/]+\.(?:jpe?g|png|gif|webp|avif)$/i.test(url.pathname)) {
    return 'sinaimg:' + path.posix.basename(url.pathname)
  }
  return url.href
}

async function downloadPhoto(urls: Set<string>, signal?: AbortSignal) {
  for (const href of urls) {
    const file = await cacheArchiveImageWithSource(new URL(href), signal)
    if (file) return file
  }
}

// 备用地址和 HTTP 重试不增加总数。
function imageKey(sources: string[]) {
  const first = remoteCandidates(sources).next().value
  if (first) return imageIdentity(first)
}

function element(tag: string, attributes: Record<string, string>) {
  return tree.createElement(tag, html.NS.HTML, Object.entries(attributes).map(([name, value]) => ({ name, value })))
}

function readOfflineViewer() {
  // 开发模式直接运行 TS，发布包只读取构建好的脚本。
  const source: string = __filename.endsWith('.ts')
    ? require('../../../script/build-ui.cjs').buildOfflineViewer()
    : fs.readFileSync(path.join(PathConfig.resourcePath, 'offline-viewer.js'), 'utf8')
  const script = source.replace(/\r\n?/g, '\n').trim()
  const hash = createHash('sha256').update(script).digest('base64')
  return { script, hash }
}

let offlineViewer: ReturnType<typeof readOfflineViewer>

export function addOfflineViewer(document: DefaultTreeAdapterTypes.Document) {
  const children = document.childNodes.find(tree.isElementNode)?.childNodes.filter(tree.isElementNode)
  const head = children?.find(child => child.tagName === 'head')
  const body = children?.find(child => child.tagName === 'body')
  const policy = head?.childNodes.filter(tree.isElementNode).find(child => child.tagName === 'meta' &&
    child.attrs.some(attr => attr.name === 'http-equiv' && attr.value === 'Content-Security-Policy'))
    ?.attrs.find(attr => attr.name === 'content')
  if (!body || !policy?.value.includes("script-src 'none'")) return

  // 只放行打包好的固定脚本，微博内容、路径和图片地址不参与拼接。
  const { script, hash } = offlineViewer ??= readOfflineViewer()
  policy.value = policy.value.replace("script-src 'none'", `script-src 'sha256-${hash}'`)
  tree.appendChild(head, element('link', { rel: 'stylesheet', href: '../css/image-viewer.css' }))
  const node = element('script', {})
  tree.insertText(node, script)
  tree.appendChild(body, node)
}

function addPhotoViewers(document: DefaultTreeAdapterTypes.Document, resources: (Element | { link: Element })[]) {
  const root = document.childNodes.find(tree.isElementNode)
  const body = root?.childNodes.find((child): child is Element => tree.isElementNode(child) && child.tagName === 'body')
  if (!body) return
  // The native popovers double as a fallback without scripts and a photo index for PDF layout.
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
  imageQuilty: TypeTaskConfig.imageQuilty = 'auto'
  protected workingDirectory?: string
  protected signal?: AbortSignal
  // PDF 图片索引只记录相对路径。原件与压缩件可能同名，不能靠扩展名判断。
  readonly imageCacheFiles = new Map<string, string>()
  private readonly archivedImages = new Map<string, Promise<LocalImage | undefined>>()
  private readonly photoUrls = new Map<string, Set<string>>()
  // 任务内共享图片池的文件名（含失败结果），各卷只缓存自己目录下的副本。
  private readonly poolFiles = new Map<string, ReturnType<typeof cacheArchiveImageWithSource>>()
  private readonly imageState = new Map<string, ImageStatus | 'pending'>()
  private readonly counts: ImageCounts = { total: 0, downloaded: 0, cached: 0, failed: 0 }
  protected onImages?: (counts: ImageCounts) => void

  // 在下载首卷前收集所有卷的同名地址。首选地址签名过期时，依次尝试其他域名或签名。
  private planImages(document: DefaultTreeAdapterTypes.Document) {
    const resources = [...archiveImages(document), ...archiveImageLinks(document)]
    return resources.map(resource => {
      const sources = 'link' in resource ? [resource.source.href] : imageSources(resource)
      if (this.imageQuilty !== 'none') {
        for (const url of remoteCandidates(sources)) {
          const key = imageIdentity(url)
          if (key === url.href) continue
          if (!this.photoUrls.has(key)) this.photoUrls.set(key, new Set())
          this.photoUrls.get(key).add(url.href)
        }
      }
      return { resource, sources }
    })
  }

  protected collectImages(content: string, queue: VolumeImages) {
    if (this.imageQuilty === 'none') return 0
    const document = parse(content)
    for (const { sources } of this.planImages(document)) {
      const key = imageKey(sources)
      if (!key) continue
      this.imageState.set(key, 'pending')
      // 同一首选地址可能带不同的备用地址，保留各组候选。
      queue.set(JSON.stringify(sources), sources)
    }
    this.counts.total = this.imageState.size
    return this.counts.total
  }

  protected async withImageDownloads(volumes: VolumeImages[], write: (waitFor: (index: number) => Promise<void>) => Promise<void>) {
    // 所有卷共用一组下载位。按卷、日期、正文中的出现顺序取图，某一卷就绪即可独立排版。
    const controller = new AbortController()
    const signal = this.signal ? AbortSignal.any([this.signal, controller.signal]) : controller.signal
    const tasks = new Map<string, { sources: string[]; notify: (() => void)[] }>()
    const ready = volumes.map(images => new Promise<void>(resolve => {
      let remaining = images.size
      if (!remaining) return resolve()
      const done = () => { if (--remaining === 0) resolve() }
      for (const [key, sources] of images) {
        const task = tasks.get(key)
        if (task) task.notify.push(done)
        else tasks.set(key, { sources, notify: [done] })
      }
    }))
    const downloads = runImageQueue([...tasks.values()], signal, async ({ sources, notify }) => {
      let outcome: ImageStatus = 'failed'
      for (const url of remoteCandidates(sources)) {
        const file = await this.poolFile(url, signal)
        if (file) {
          outcome = file.source
          break
        }
      }
      this.recordImage(sources, outcome)
      for (const done of notify) done()
    }, error => controller.abort(error))
    tasks.clear()
    // 写盘异常也要唤醒等待中的卷。打包或排版退出时停止后续下载，等在途任务收尾。
    const settled = downloads.catch(() => {})
    try {
      await write(async index => {
        await Promise.race([ready[index], settled])
        signal.throwIfAborted()
      })
      await downloads
    } finally {
      controller.abort()
      await settled
    }
  }

  protected async prepareVolumeImages(queue: VolumeImages) {
    // 从图片池复制到当前卷，后续卷的下载只写入图片池。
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
    this.imageCacheFiles.clear()
    fs.mkdirSync(this.htmlCacheHtmlPath, { recursive: true })
    // PDF 排版直接加载插件内的样式，只需准备图片。
    const resources = {
      ...(exportHtml && { css: ['archive-preview.css', 'catalog.css', 'customer.css', 'image-viewer.css', 'markdown.css', 'normalize.css'] }),
      image: [],
    }
    for (const [directory, filenames] of Object.entries(resources)) {
      const destination = path.join(this.htmlCachePath, directory)
      fs.mkdirSync(destination, { recursive: true })
      for (const filename of filenames) {
        fs.copyFileSync(path.join(PathConfig.resourcePath, directory, filename), path.join(destination, filename))
      }
    }
  }

  async processContent(content: string, exportHtml = false) {
    const document = parse(content)
    const images = this.planImages(document)
    await runImageQueue(images, this.signal, async ({ resource, sources }) => {
      if (!('link' in resource)) return this.localizeImage(resource, sources)
      const omit = this.imageQuilty === 'none'
      const local = omit ? undefined : await this.resolveImage(sources)
      setImageLink(resource.link, local)
      if (!local) tree.insertText(resource.link, omit ? '（未导出图片）' : '（图片不可用）')
    })
    if (this.imageQuilty !== 'none') {
      addPhotoViewers(document, images.map(item => item.resource))
      if (exportHtml && images.length) addOfflineViewer(document)
    }
    return serialize(document)
  }

  private async localizeImage(image: Element, sources: string[]) {
    if (this.imageQuilty === 'none') {
      replaceMissingImage(image, { omit: true })
      return
    }

    let localSource = await this.resolveImage(sources)
    if (!localSource && isAvatarImage(image)) localSource = (await this.defaultAvatar())?.path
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
    this.recordImage(sources, local?.source ?? 'failed')
    return local?.path
  }

  private recordImage(sources: string[], outcome: ImageStatus) {
    const key = this.onImages && imageKey(sources)
    const previous = key && this.imageState.get(key)
    if (previous === 'pending' || (previous === 'failed' && outcome !== 'failed')) {
      // 另一卷可能成功补回之前失败的同一张图。
      if (previous === 'failed') this.counts.failed--
      this.imageState.set(key, outcome)
      this.counts[outcome]++
      this.onImages({ ...this.counts })
    }
  }

  private async saveImage(input: string | Buffer, name: string, inline?: string): Promise<LocalImage | undefined> {
    const result = await exportImageSource(input, name, this.imageQuilty, this.signal)
    if (!result) return
    if (inline && result === input) return { path: inline }
    const filename = typeof result === 'string' ? path.basename(result) : name
    const destination = path.join(this.htmlCacheImgPath, filename)
    if (typeof result === 'string') {
      await copyFile(result, destination)
      const relative = path.relative(PathConfig.imgCachePath, result)
      if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
        this.imageCacheFiles.set(filename, 'imgPool/' + relative.split(path.sep).join('/'))
      }
    } else await writeFile(destination, result)
    return { path: '../image/' + filename }
  }

  private defaultAvatar() {
    const name = 'default-avatar.gif'
    if (!this.archivedImages.has(name)) {
      this.archivedImages.set(name, this.saveImage(path.join(PathConfig.resourcePath, 'image', name), name))
    }
    return this.archivedImages.get(name)
  }

  private async localImage(source: string): Promise<LocalImage | undefined> {
    this.signal?.throwIfAborted()
    if (/^data:image\//i.test(source)) {
      const comma = source.indexOf(',')
      if (comma < 0) return
      const key = 'inline-' + createHash('sha256').update(source).digest('hex')
      if (!this.archivedImages.has(key)) {
        const payload = source.slice(comma + 1).replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        const data = Buffer.from(payload, /;base64$/i.test(source.slice(0, comma)) ? 'base64' : 'latin1')
        this.archivedImages.set(key, this.saveImage(data, key, source))
      }
      return this.archivedImages.get(key)
    }
    if (isEmotionUrl(source)) {
      let result = this.archivedImages.get(source)
      if (!result) {
        const data = readEmotion(source)
        if (!data) return
        const filename = 'emotion-' + path.basename(source)
        result = this.saveImage(data, filename)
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
    if (isDefaultWeiboAvatar(url)) return this.defaultAvatar()

    const fragment = url.hash
    url.hash = ''
    const key = imageIdentity(url)
    let image = this.archivedImages.get(key)
    if (!image) {
      image = this.archiveImage(url)
      this.archivedImages.set(key, image)
    }
    const archived = await image
    if (archived) return { ...archived, path: archived.path + fragment }
  }

  private poolFile(url: URL, signal?: AbortSignal) {
    url.hash = ''
    const key = imageIdentity(url)
    let file = this.poolFiles.get(key)
    if (!file) {
      const photos = this.photoUrls.get(key)
      file = photos ? downloadPhoto(photos, signal) : cacheArchiveImageWithSource(url, signal)
      this.poolFiles.set(key, file)
    }
    return file
  }

  private async archiveImage(url: URL) {
    const cached = await this.poolFile(url, this.signal)
    if (!cached) return
    this.signal?.throwIfAborted()
    const saved = await this.saveImage(cached.filename, path.basename(cached.filename))
    if (saved) return { ...saved, source: cached.source }
  }
}

export default GenerateBase
