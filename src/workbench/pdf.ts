import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultTreeAdapter as tree, parse, serializeOuter, type DefaultTreeAdapterTypes } from 'parse5'
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib'
import type { Browser, Page } from 'playwright'
import type { HtmlVolume } from '../command/generate/customer.js'
import { sanitizePreviewBody } from './archive-preview.js'
import { launchPdfBrowser } from './system-browser.js'

const pageWidth = 642
const maxPageHeight = 18_000
const batchSize = 80
const origin = 'https://archive.invalid'
const printUrl = origin + '/html/print.html'
const styles = ['normalize', 'markdown', 'customer', 'archive-preview', 'archive-pdf']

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

export function* printablePosts(markup: string) {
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
    yield serializeOuter(node)
  }
}

async function* cards(directory: string, signal?: AbortSignal) {
  const html = join(directory, 'html')
  const days = (await readdir(html)).filter(name => /^\d{4}-\d{2}-\d{2}\.html$/.test(name)).sort()
  for (const day of days) {
    signal?.throwIfAborted()
    yield* printablePosts(await readFile(join(html, day), 'utf8'))
  }
}

async function layout(page: Page, title: string) {
  return page.evaluate(async ({ title, width, maxHeight }) => {
    document.title = title
    const cards = Array.from(document.querySelectorAll<HTMLElement>('.container > [data-post-id]'))
    for (const image of document.images) image.loading = 'eager'
    await Promise.all(Array.from(document.images, async image => {
      try {
        await image.decode()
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

    // 续页也为页眉、页脚留白。Chromium 对物理尺寸做舍入，额外留几个像素避免多出空白页。
    const top = 28, bottom = 46
    const heights = cards.map(card => Math.ceil((card.getBoundingClientRect().height + top + bottom + 4) / 4) * 4)
    const rules = document.createElement('style')
    rules.textContent = heights.map((height, index) =>
      `@page post${index} {size:${width}px ${Math.min(height, maxHeight)}px; margin:${top}px 0 ${bottom}px}`).join('\n')
    document.head.append(rules)
    cards.forEach((card, index) => { card.style.page = 'post' + index })
    return { count: cards.length, hasOverflow: heights.some(height => height > maxHeight) }
  }, { title, width: pageWidth, maxHeight: maxPageHeight })
}

// 超长微博可能占多页，只有合并所有批次后才知道分卷的实际页数。
async function numberPages(document: PDFDocument) {
  const font = await document.embedFont(StandardFonts.Helvetica)
  const pages = document.getPages()
  for (const [index, page] of pages.entries()) {
    const label = String(index + 1).padStart(2, '0') + ' / ' + pages.length
    page.drawText(label, {
      font, size: 9, color: rgb(100 / 255, 128 / 255, 117 / 255),
      x: page.getWidth() - 22.5 - font.widthOfTextAtSize(label, 9), y: 14,
    })
  }
}

export class PdfExporter {
  private browser?: Browser
  private readonly signal?: AbortSignal

  constructor(signal?: AbortSignal) {
    this.signal = signal
  }

  private readonly abort = () => { void this.close() }

  async close() {
    this.signal?.removeEventListener('abort', this.abort)
    await this.browser?.close().catch(() => {})
  }

  async write(directory: string, output: string, volume: HtmlVolume, advance: (posts: number) => void) {
    this.signal?.throwIfAborted()
    if (!this.browser) {
      this.browser = await launchPdfBrowser()
      this.signal?.throwIfAborted()
      this.signal?.addEventListener('abort', this.abort, { once: true })
    }
    const context = await this.browser.newContext({
      viewport: { width: pageWidth, height: 1100 }, locale: 'zh-CN',
      serviceWorkers: 'block', offline: true, javaScriptEnabled: false,
    })
    try {
      const css = await Promise.all(styles.map(name => readFile(new URL('../public/css/' + name + '.css', import.meta.url), 'utf8')))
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
        if (url.origin === origin && request.resourceType() === 'image' && /^\/image\/[\w.-]+\.[a-z0-9]+$/i.test(url.pathname)) {
          return route.fulfill({ path: join(directory, url.pathname.slice(1)) }).catch(() => route.abort())
        }
        return route.abort()
      })
      const page = await context.newPage()
      await page.emulateMedia({ media: 'print' })
      const { title, postCount } = volume
      let merged = postCount > batchSize ? await PDFDocument.create() : undefined
      merged?.setTitle(title)
      let processed = 0
      let batch: string[] = []
      for await (const card of cards(directory, this.signal)) {
        this.signal?.throwIfAborted()
        batch.push(card)
        if (batch.length < batchSize && processed + batch.length < postCount) continue

        markup = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${css.join('\n')}</style></head>` +
          `<body id="archive-preview"><div class="container">${batch.join('')}</div></body></html>`
        await page.goto(printUrl, { waitUntil: 'load' })
        const measured = await layout(page, title)
        const bytes = await page.pdf({ preferCSSPageSize: true, printBackground: true, tagged: true })
        this.signal?.throwIfAborted()
        const part = await PDFDocument.load(bytes, { updateMetadata: false })
        if (measured.count !== batch.length || part.getPageCount() < batch.length ||
            (!measured.hasOverflow && part.getPageCount() !== batch.length)) {
          throw new Error(`PDF 排版异常，第 ${processed + 1} 条起的 ${batch.length} 条微博生成了 ${part.getPageCount()} 页`)
        }
        if (merged) {
          const pages = await merged.copyPages(part, part.getPageIndices())
          for (const pdfPage of pages) merged.addPage(pdfPage)
        } else {
          merged = part
        }
        processed += batch.length
        advance(batch.length)
        batch = []
      }
      if (processed !== postCount || !processed) throw new Error(`PDF 微博数量异常，应有 ${postCount} 条，实际排版 ${processed} 条`)
      await numberPages(merged)
      await writeFile(output, await merged.save())
    } finally {
      await context.close().catch(() => {})
    }
  }
}
