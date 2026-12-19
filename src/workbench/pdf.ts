import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultTreeAdapter as tree, parse, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5'
import { PDFDocument } from 'pdf-lib'
import type { Browser, Page } from 'playwright'
import type { HtmlVolume } from '../command/generate/customer.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'
import { imageElements } from '../library/archive-image-markup.js'
import { sanitizePreviewBody } from './archive-preview.js'
import { createCoverPrinter, type PrintCover } from './pdf-cover.js'
import { folioMarker } from './pdf-document.js'
import { batchImageFiles, imageMarker, type BatchImageFiles } from './pdf-image-index.js'
import { launchPdfBrowser } from './system-browser.js'

const pageWidth = 642
const maxPageHeight = 18_000
const batchSize = 80
const batchInputBytes = 32 * 1024 * 1024
const origin = 'https://archive.invalid'
const printUrl = origin + '/html/print.html'
const styles = ['normalize', 'markdown', 'customer', 'archive-preview', 'archive-pdf']

export interface PrintedBatch {
  bytes: Uint8Array
  posts: { date: string; pages: number }[]
  imageFiles?: BatchImageFiles
}

type PrintCard = { date: string; html: string }
type Element = DefaultTreeAdapterTypes.Element
const attr = (node: Element, name: string) => node.attrs.find(item => item.name === name)?.value
const hasClass = (node: Element, name: string) => attr(node, 'class')?.split(/\s+/).includes(name)

function textOf(node: Element): string {
  return node.childNodes.map(child => tree.isTextNode(child) ? child.value : tree.isElementNode(child) ? textOf(child) : '').join('')
}

// 每个「查看图片」后面还有一个不支持 popover 时用的本地链接。只展开该按钮指向的原图，
// 保留转发文字和自定义图注，避免把链接里的图标或缩略图当作第二张配图。
function printPhotos(parent: Element, viewers: Map<string, string>, scope = { text: '', shown: new Set<string>() }) {
  const children = [...parent.childNodes]
  for (const [index, child] of children.entries()) {
    if (child.parentNode !== parent) continue
    if (tree.isTextNode(child)) {
      scope.text += child.value
      continue
    }
    if (!tree.isElementNode(child)) continue
    if (child.tagName === 'button' && hasClass(child, 'archive-photo-thumb')) {
      const photo = child.childNodes.find(tree.isElementNode)
      if (photo?.tagName === 'img' && !scope.shown.has(attr(photo, 'src'))) {
        tree.detachNode(photo)
        tree.insertBefore(parent, photo, child)
      }
      tree.detachNode(child)
      continue
    }
    if (child.tagName !== 'button' || !hasClass(child, 'archive-photo-link')) {
      // 原博与外层是独立的图文，正文中多个转发者也可能共用一张图。
      const separate = hasClass(child, 'weibo-main') || hasClass(child, 'weibo-rp') || hasClass(child, 'article-content')
      printPhotos(child, viewers, separate ? undefined : scope)
      continue
    }
    const next = children[index + 1]
    const src = viewers.get(attr(child, 'popovertarget'))
    if (!src || !next || !tree.isElementNode(next) || next.tagName !== 'a' || attr(next, 'href') !== src) {
      tree.detachNode(child)
      continue
    }
    tree.detachNode(next)
    const label = textOf(child).trim()
    const reply = scope.text.split(/\/\/\s*(?=@)/)
    const author = reply.length > 1 ? /^(@[^\s:：/@]+)\s*[:：]/.exec(reply.at(-1))?.[1] : undefined
    const key = author ? author + ' ' + src : src
    const caption = label && label !== '查看图片' ? label : ''
    if (!scope.shown.has(key)) {
      scope.shown.add(key)
      const photo = tree.createElement('span', child.namespaceURI, [{ name: 'class', value: 'print-inline-photo' }])
      tree.insertText(photo, [author && author + ' 的配图', caption].filter(Boolean).join(' · '))
      tree.appendChild(photo, tree.createElement('img', child.namespaceURI, [{ name: 'src', value: src }, { name: 'alt', value: '配图' }]))
      tree.insertBefore(parent, photo, child)
    } else if (caption) {
      tree.insertTextBefore(parent, caption, child)
    }
    tree.detachNode(child)
  }
}

function* printableElements(markup: string) {
  const root = parse(markup).childNodes.find(tree.isElementNode)
  const body = root.childNodes.filter(tree.isElementNode).find(node => node.tagName === 'body')
  const children = body.childNodes.filter(tree.isElementNode)
  const container = children.find(node => hasClass(node, 'container'))
  // 弹窗编号从每天的第一张图重新开始，不能跨文件共用。
  const viewers = new Map<string, string>()
  for (const viewer of children) {
    if (!hasClass(viewer, 'archive-photo')) continue
    const image = viewer.childNodes.filter(tree.isElementNode).find(node => node.tagName === 'img')
    const src = image && attr(image, 'src')
    if (src?.startsWith('../image/')) viewers.set(attr(viewer, 'id'), src)
  }
  for (const node of container.childNodes.filter(tree.isElementNode)) {
    if (!attr(node, 'data-post-id')) continue
    printPhotos(node, viewers)
    sanitizePreviewBody(node)
    yield node
  }
}

export function* printablePosts(markup: string) {
  for (const node of printableElements(markup)) yield serializeOuter(node)
}

function localImagePath(url: URL | null) {
  if (url?.origin === origin && /^\/image\/[\w.-]+\.[a-z0-9]+$/i.test(url.pathname)) return url.pathname.slice(1)
}

// 输入大小只用于限制 Chromium 单次加载量。按本卷 image 目录的实际文件计量，
// 自动压缩后的 JPEG 与原图可能同名，不能按文件名回图片池取大小。内嵌图片已计入 HTML。
async function* cardBatches(directory: string, skip: number, order: BackupTaskConfig['postAtOrderBy'], signal?: AbortSignal) {
  const html = join(directory, 'html')
  const days = (await readdir(html)).filter(name => /^\d{4}-\d{2}-\d{2}\.html$/.test(name)).sort()
  // HTML 已按阅读顺序排好同一天的微博。先恢复日期顺序，再跳过断点前的记录。
  if (order === 'desc') days.reverse()
  const sizes = new Map<string, number>()
  const loaded = new Set<string>()
  let batch: PrintCard[] = []
  let bytes = 0
  for (const day of days) {
    signal?.throwIfAborted()
    const content = await readFile(join(html, day), { encoding: 'utf8', signal })
    for (const node of printableElements(content)) {
      signal?.throwIfAborted()
      if (skip > 0) {
        skip--
        continue
      }
      const paths = new Set<string>()
      for (const image of imageElements(node)) {
        const src = attr(image, 'src')
        if (!src || src.startsWith('data:')) continue
        const path = localImagePath(URL.parse(src, printUrl))
        if (path) paths.add(path)
      }
      const unknown = [...paths].filter(path => !sizes.has(path))
      for (let i = 0; i < unknown.length; i += 32) {
        signal?.throwIfAborted()
        await Promise.all(unknown.slice(i, i + 32).map(async path => {
          const file = await stat(join(directory, path)).catch(() => undefined)
          sizes.set(path, file?.size ?? 0)
        }))
      }
      const card = { date: day.slice(0, 10), html: serializeOuter(node) }
      const textBytes = Buffer.byteLength(card.html)
      let extra = textBytes
      for (const path of paths) if (!loaded.has(path)) extra += sizes.get(path)
      if (batch.length && (batch.length >= batchSize || bytes + extra > batchInputBytes)) {
        yield batch
        batch = []
        loaded.clear()
        bytes = 0
      }
      batch.push(card)
      bytes += textBytes
      for (const path of paths) {
        if (!loaded.has(path)) bytes += sizes.get(path)
        loaded.add(path)
      }
    }
  }
  if (batch.length) yield batch
}

async function layout(page: Page, title: string) {
  return page.evaluate(async ({ title, width, maxHeight, marker, imageMarker }) => {
    document.title = title
    const cards = Array.from(document.querySelectorAll<HTMLElement>('.container > [data-post-id]'))
    for (const image of document.images) image.loading = 'eager'
    await Promise.all(Array.from(document.images, async image => {
      try {
        await image.decode()
        // 只标记已经解码的本地图片。缺图时仍使用原来的描述，HTML 文件不变。
        const url = new URL(image.src)
        if (url.origin === location.origin && url.pathname.startsWith('/image/')) {
          image.alt = imageMarker + url.pathname.slice('/image/'.length)
        }
      } catch {
        if (image.matches('.wb-emoticon, .icon-link')) {
          image.replaceWith(image.alt)
          return
        }
        const missing = document.createElement('span')
        missing.className = 'archive-image-unavailable'
        missing.textContent = image.alt || '〔图片不可用〕'
        image.replaceWith(missing)
      }
    }))
    // 只要原博、转发或转发链中有长图或未知尺寸，本条的所有图集都保持单列。
    // 否则奇数张时首图通栏，余图成对等高。行内配图始终留在原来的转发文字下。
    for (const card of cards) {
      const stats = card.querySelector('.card-main > footer.m-ctrl-box')
      if (stats) {
        const folio = document.createElement('a')
        folio.className = 'print-folio'
        folio.href = marker
        stats.append(folio)
      }
      const photos = card.querySelectorAll<HTMLImageElement>('.weibo-main img:not(.wb-emoticon, .icon-link)')
      if (card.querySelector('.weibo-main .archive-image-unavailable') || Array.from(photos).some(image =>
        !image.naturalWidth || !image.naturalHeight || image.naturalHeight > image.naturalWidth * 2)) continue
      for (const gallery of card.querySelectorAll('.m-auto-list')) {
        const items = Array.from(gallery.querySelectorAll<HTMLElement>(':scope > .m-auto-box:has(img)'))
        for (let i = items.length % 2; i < items.length; i += 2) {
          const left = items[i], right = items[i + 1]
          const a = left.querySelector('img'), b = right.querySelector('img')
          // 宽度之比取两图宽高比之比，交叉相乘保证两个网格轨道均至少有 1fr。
          left.classList.add('print-pair')
          left.style.gridTemplateColumns = `${a.naturalWidth * b.naturalHeight}fr ${b.naturalWidth * a.naturalHeight}fr`
          left.append(...right.childNodes)
          right.remove()
        }
      }
    }
    await document.fonts.ready

    // 普通页的页码已在互动栏内。超长微博在结束前的各页另留页码空间。
    const top = 20, bottom = 6, continuationBottom = 38
    const heights = cards.map(card => Math.ceil((card.getBoundingClientRect().height + top + bottom + 4) / 4) * 4)
    const rules = document.createElement('style')
    rules.textContent = heights.map((height, index) =>
      `@page post${index} {size:${width}px ${Math.min(height, maxHeight)}px; margin:${top}px 0 ${height > maxHeight ? continuationBottom : bottom}px}`).join('\n')
    document.head.append(rules)
    cards.forEach((card, index) => { card.style.page = 'post' + index })
    return heights.map(height => height > maxHeight)
  }, { title, width: pageWidth, maxHeight: maxPageHeight, marker: folioMarker, imageMarker })
}

// 在同一份已排版的 DOM 内隔离超长微博。图片避断和字体取整会改变分页，页数以实际 PDF 为准。
async function* printBatch(page: Page, title: string, cards: PrintCard[], signal?: AbortSignal): AsyncGenerator<PrintedBatch> {
  const overflow = await layout(page, title)
  if (overflow.length !== cards.length) throw new Error(`PDF 微博数量异常，应有 ${cards.length} 条，实际排版 ${overflow.length} 条`)
  const ranges: [number, number][] = []
  let next = 0
  for (const [index, long] of overflow.entries()) {
    if (!long) continue
    if (next < index) ranges.push([next, index])
    ranges.push([index, index + 1])
    next = index + 1
  }
  if (next < cards.length) ranges.push([next, cards.length])

  while (ranges.length) {
    signal?.throwIfAborted()
    const [start, end] = ranges.shift()
    if (start || end < cards.length) {
      await page.evaluate(({ start, end }) => {
        document.querySelectorAll<HTMLElement>('.container > [data-post-id]').forEach((card, i) => {
          card.style.display = i >= start && i < end ? '' : 'none'
          card.style.breakBefore = i === start ? 'auto' : ''
        })
      }, { start, end })
    }
    const bytes = await page.pdf({ preferCSSPageSize: true, printBackground: true, tagged: true })
    signal?.throwIfAborted()
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false })
    const pages = pdf.getPageCount()
    signal?.throwIfAborted()
    if (end - start > 1 && pages !== end - start) {
      // 批次页数意外变化时二分重印，避免把续页误算给下一天。
      const mid = Math.floor((start + end) / 2)
      ranges.unshift([start, mid], [mid, end])
      continue
    }
    if (!pages) throw new Error(`PDF 排版异常，${cards[start].date} 的微博未生成任何页面`)
    yield {
      bytes, imageFiles: batchImageFiles(pdf),
      posts: cards.slice(start, end).map(({ date }) => ({ date, pages: end - start === 1 ? pages : 1 })),
    }
  }
}

export class PdfExporter {
  private browser?: Browser
  private css?: string
  private coverPrinter?: PrintCover
  private readonly signal?: AbortSignal

  constructor(signal?: AbortSignal) {
    this.signal = signal
  }

  private readonly abort = () => { void this.close() }

  async close() {
    this.signal?.removeEventListener('abort', this.abort)
    const browser = this.browser
    this.browser = undefined
    this.coverPrinter = undefined
    await browser?.close().catch(() => {})
  }

  private async getBrowser() {
    if (!this.browser) {
      this.browser = await launchPdfBrowser()
      if (this.signal?.aborted) await this.close()
      this.signal?.throwIfAborted()
      this.signal?.addEventListener('abort', this.abort, { once: true })
    }
    return this.browser
  }

  readonly printCover: PrintCover = async details => {
    this.signal?.throwIfAborted()
    try {
      this.coverPrinter ??= await createCoverPrinter(await this.getBrowser())
      return await this.coverPrinter(details)
    } catch (error) {
      this.signal?.throwIfAborted()
      throw error
    }
  }

  async *batches(directory: string, volume: HtmlVolume, skip = 0, order: BackupTaskConfig['postAtOrderBy'] = 'asc'): AsyncGenerator<PrintedBatch> {
    this.signal?.throwIfAborted()
    if (!Number.isSafeInteger(skip) || skip < 0 || skip > volume.postCount) throw new RangeError('PDF 续跑位置无效')
    const remaining = volume.postCount - skip
    if (skip > 0 && !remaining) return
    const browser = await this.getBrowser()
    const context = await browser.newContext({
      viewport: { width: pageWidth, height: 1100 }, locale: 'zh-CN',
      serviceWorkers: 'block', offline: true, javaScriptEnabled: false,
    })
    try {
      // 多卷共用首次排版时的样式，避免长时间导出中更新应用导致前后版式不同。
      this.css ??= (await Promise.all(styles.map(name => readFile(new URL('../public/css/' + name + '.css', import.meta.url), 'utf8')))).join('\n')
      let markup = ''
      // 用隔离的虚拟站点加载已经写入本卷的图片，不访问网络、登录会话或任意本地路径。
      await context.route('**/*', async route => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.href === printUrl && request.resourceType() === 'document') {
          return route.fulfill({ contentType: 'text/html; charset=utf-8', body: markup, headers: {
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src data:; base-uri 'none'; form-action 'none'",
          } })
        }
        const image = request.resourceType() === 'image' && localImagePath(url)
        if (image) return route.fulfill({ path: join(directory, image) }).catch(() => route.abort())
        return route.abort()
      })
      const page = await context.newPage()
      await page.emulateMedia({ media: 'print' })
      const { title } = volume
      let processed = 0
      for await (const batch of cardBatches(directory, skip, order, this.signal)) {
        this.signal?.throwIfAborted()
        markup = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${this.css}</style></head>` +
          `<body id="archive-preview"><div class="container">${batch.map(card => card.html).join('')}</div></body></html>`
        await page.goto(printUrl, { waitUntil: 'load' })
        markup = ''
        yield* printBatch(page, title, batch, this.signal)
        processed += batch.length
      }
      this.signal?.throwIfAborted()
      if (processed !== remaining || !processed) throw new Error(`PDF 微博数量异常，应有 ${remaining} 条，实际排版 ${processed} 条`)
    } catch (error) {
      this.signal?.throwIfAborted()
      throw error
    } finally {
      await context.close().catch(() => {})
    }
  }
}
