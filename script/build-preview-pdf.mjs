// 手动更新文档站样张。先构建插件和 website，再从根目录执行 node script/build-preview-pdf.mjs。
// 仅使用静态站点内的示例数据，不读取本机档案，Vercel 构建也无需安装浏览器。
import assert from 'node:assert/strict'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PDFDocument } from 'pdf-lib'
import { createCoverPrinter, prependCover } from '../dist/workbench/pdf-cover.js'
import { addDateBookmarks } from '../dist/workbench/pdf-document.js'
import { launchPdfBrowser } from '../dist/workbench/system-browser.js'

const website = fileURLToPath(new URL('../website/', import.meta.url))
const site = join(website, '.vitepress', 'dist')
const output = fileURLToPath(new URL('../output/pdf/', import.meta.url))
const origin = 'https://preview.invalid'
const browser = await launchPdfBrowser()
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    const path = resolve(site, '.' + decodeURIComponent(url.pathname))
    if (url.origin !== origin || !path.startsWith(site + sep)) return route.abort()
    return route.fulfill({ path }).catch(() => route.abort())
  })
  await page.emulateMedia({ media: 'print' })
  await page.goto(origin + '/preview.html?format=pdf')
  await page.waitForSelector('.paper .folio', { timeout: 10000 })
  const dates = await page.evaluate(async () => {
    // 与文档页共用图片组件和排版，移除文档站的导航和搜索栏。
    const main = document.querySelector('.layout-preview')
    document.body.replaceChildren(main)
    document.title = '稳部落 · 微博排版样张'
    const css = document.createElement('style')
    document.head.append(css)
    css.textContent = 'html,body{width:642px;margin:0;padding:0;background:white} *{print-color-adjust:exact}'
    await Promise.all(Array.from(document.images, img => img.decode()))
    await document.fonts.ready
    const posts = Array.from(main.querySelectorAll('[data-scene]'))
    // 正式导出也按微博高度设置命名页，每页留出 Chromium 取整所需的余量。
    const heights = posts.map(el => Math.ceil(el.getBoundingClientRect().height) + 4)
    css.textContent += heights.map((h, i) => '@page sample' + i + '{size:642px ' + h + 'px;margin:0}').join('')
    posts.forEach((el, i) => { el.style.page = 'sample' + i })
    return posts.map(post => post.querySelector('header time').textContent.slice(0, 10))
  })
  const bytes = await page.pdf({ printBackground: true, preferCSSPageSize: true, tagged: true })
  const doc = await PDFDocument.load(bytes)
  assert.ok(dates.length > 0 && dates.every(day => /^\d{4}-\d\d-\d\d$/.test(day)))
  assert.equal(doc.getPageCount(), dates.length, '请检查跨页或空白页')
  addDateBookmarks(doc, dates)
  const printCover = await createCoverPrinter(browser)
  const sorted = dates.toSorted()
  await prependCover(doc, await printCover({ authorName: '排版样张', first: sorted[0], last: sorted.at(-1) }))
  await mkdir(output, { recursive: true })
  const sample = join(output, 'stablog-preview.pdf')
  await writeFile(sample, await doc.save())
  await copyFile(sample, join(website, 'public/preview/sample.pdf'))
  await copyFile(sample, join(site, 'preview/sample.pdf'))
  console.log(sample, doc.getPageCount(), '页')
} finally {
  await browser.close()
}
