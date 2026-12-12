import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { PDFDocument } from 'pdf-lib'
import { PdfExporter } from '../../dist/workbench/pdf.js'
import { hasPdfBrowser } from '../../dist/workbench/system-browser.js'

test('PDF 已全部导出时不再打开浏览器，拒绝无效续跑位置并响应取消', async () => {
  const controller = new AbortController()
  const pdf = new PdfExporter(controller.signal)
  const volume = { title: '已完成', postCount: 2 }
  assert.ok((await pdf.batches('', volume, 2).next()).done)
  for (const skip of [-1, 1.5, 3]) await assert.rejects(pdf.batches('', volume, skip).next(), RangeError)
  controller.abort()
  await assert.rejects(pdf.batches('', volume).next(), { name: 'AbortError' })
})

test('PDF 按日期和页内顺序续跑，单条跨页不会错配下一天的页数', async t => {
  if (!await hasPdfBrowser()) return t.skip('未安装受支持的系统浏览器')
  await mkdir('tmp', { recursive: true })
  const root = await mkdtemp(join('tmp', 'stablog-pdf-batches-'))
  const pdf = new PdfExporter()
  t.after(async () => {
    await pdf.close()
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, 'html'))
  const long = '正文<br>'.repeat(800)
  const day = (date, lines) => writeFile(join(root, 'html', date + '.html'),
    '<div class="container">' + lines.map((text, i) =>
      `<div class="mblog-container" data-post-id="${date}-${i}"><article class="weibo-main">${text}</article></div>`
    ).join('') + '</div>')
  await day('2026-01-02', ['最后一条'])
  await day('2025-12-31', [long, '同一天的第二条'])
  await day('2026-01-01', [long, '续页之后的短微博'])

  const posts = []
  for await (const batch of pdf.batches(root, { title: '跨年', postCount: 5 }, 1)) {
    const document = await PDFDocument.load(batch.bytes)
    assert.equal(document.getPageCount(), batch.posts.reduce((sum, post) => sum + post.pages, 0))
    posts.push(...batch.posts)
  }
  assert.deepEqual(posts, [
    { date: '2025-12-31', pages: 1 }, { date: '2026-01-01', pages: 2 },
    { date: '2026-01-01', pages: 1 }, { date: '2026-01-02', pages: 1 },
  ])

  const descending = []
  for await (const batch of pdf.batches(root, { title: '跨年倒序', postCount: 5 }, 2, 'desc')) {
    descending.push(...batch.posts)
  }
  assert.deepEqual(descending, [
    { date: '2026-01-01', pages: 1 }, { date: '2025-12-31', pages: 2 }, { date: '2025-12-31', pages: 1 },
  ])
})
