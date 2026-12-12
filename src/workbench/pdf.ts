import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultTreeAdapter as tree, parse, serializeOuter } from 'parse5'
import { PDFDocument } from 'pdf-lib'
import type { Browser, Page } from 'playwright'
import type { HtmlVolume } from '../command/generate/customer.js'
import { sanitizePreviewBody } from './archive-preview.js'
import { launchPdfBrowser } from './system-browser.js'

const pageWidth = 676
const maxPageHeight = 18_000
const batchSize = 80
const origin = 'https://archive.invalid'
const printUrl = origin + '/html/print.html'
const styles = ['normalize', 'markdown', 'customer', 'bootstrap', 'archive-preview', 'archive-pdf']

async function* cards(directory: string, signal?: AbortSignal) {
  const html = join(directory, 'html')
  const days = (await readdir(html)).filter(name => /^\d{4}-\d{2}-\d{2}\.html$/.test(name)).sort()
  for (const day of days) {
    signal?.throwIfAborted()
    const doc = parse(await readFile(join(html, day), 'utf8'))
    const root = doc.childNodes.find(tree.isElementNode)
    const body = root.childNodes.filter(tree.isElementNode).find(node => node.tagName === 'body')
    const container = body.childNodes.find(tree.isElementNode)
    // 只取顶层微博，保留原文、文章和本地图片，排除导航、弹窗和页面脚本。
    for (const node of container.childNodes.filter(tree.isElementNode)) {
      if (!node.attrs.some(attr => attr.name === 'data-post-id')) continue
      sanitizePreviewBody(node)
      yield serializeOuter(node)
    }
  }
}

async function layout(page: Page, title: string, offset: number, total: number) {
  return page.evaluate(async ({ title, offset, total, width, maxHeight }) => {
    document.title = title
    const cards = Array.from(document.querySelectorAll<HTMLElement>('.container > [data-post-id]'))
    for (const [index, card] of cards.entries()) {
      const footer = document.createElement('div')
      footer.className = 'print-index'
      const number = document.createElement('span')
      number.textContent = `${offset + index + 1} / ${total}`
      footer.append('稳部落 · 微博档案', number)
      card.append(footer)
    }
    for (const image of document.images) image.loading = 'eager'
    await Promise.all(Array.from(document.images, async image => {
      try {
        await image.decode()
      } catch {
        image.replaceWith(image.alt || '〔图片不可用〕')
      }
    }))
    await document.fonts.ready

    // Chromium 对物理页尺寸做舍入，额外留几个像素，避免把底栏挤到一张空白页。
    const heights = cards.map(card => Math.ceil((card.getBoundingClientRect().height + 4) / 4) * 4)
    const rules = document.createElement('style')
    rules.textContent = heights.map((height, index) =>
      `@page post${index} {size:${width}px ${Math.min(height, maxHeight)}px; margin:0}`).join('\n')
    document.head.append(rules)
    cards.forEach((card, index) => { card.style.page = 'post' + index })
    return { count: cards.length, hasOverflow: heights.some(height => height > maxHeight) }
  }, { title, offset, total, width: pageWidth, maxHeight: maxPageHeight })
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
      const merged = postCount > batchSize ? await PDFDocument.create() : undefined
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
        const measured = await layout(page, title, processed, postCount)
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
          await writeFile(output, bytes)
        }
        processed += batch.length
        advance(batch.length)
        batch = []
      }
      if (processed !== postCount || !processed) throw new Error(`PDF 微博数量异常，应有 ${postCount} 条，实际排版 ${processed} 条`)
      if (merged) await writeFile(output, await merged.save())
    } finally {
      await context.close().catch(() => {})
    }
  }
}
