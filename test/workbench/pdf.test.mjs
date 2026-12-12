import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib'
import { renderHtml } from '../../dist/workbench/html.js'
import { hasPdfBrowser } from '../../dist/workbench/system-browser.js'

const require = createRequire(import.meta.url)
const start = Date.parse('2025-01-01T00:00:00+08:00') / 1000
const day = 86400
const user = { id: '42', screen_name: '合成账号', avatar_hd: 'https://ss1.sinaimg.cn/orj480/default_avatar_male_180&690' }
const picture = 'https://wx1.sinaimg.cn/large/pdf-fixture.png'

function fixture(index) {
  // 前 81 条跨三天、跨 80 条的打印批次。最后一天单独用于验证超长正文分页。
  const date = index < 2 ? 0 : index < 80 ? 1 : index === 80 ? 2 : 3
  const timestamp = start + date * day + index
  const id = String(42000 + index)
  const post = { id, mid: id, user, created_timestamp_at: timestamp, text: '今日随笔 ' + index }
  if (index === 1) {
    post.isMarkdown = true
    post.text = '## 海边散步\n\n' + '沿着海岸线向东走，天色渐渐暗下来。\n\n'.repeat(10)
    post.text_raw = post.text
  }
  if (index === 2) {
    post.retweeted_status = {
      id: '43', user: { id: '43', screen_name: '原作者' }, text: '午后的海面',
      pics: [{ pid: 'fixture', large: { url: picture } }],
    }
  }
  if (index === 80) post.text = '第三天<br>乘车去码头<br>在海边看日落<br>回家'
  if (index === 81) post.text = '第一页开头<br>' + '超长正文，保留每一行。<br>'.repeat(1000) + '最后一页结尾'
  return { id, account_uid: user.id, is_retweet: Number(!!post.retweeted_status), post_publish_at: timestamp, raw_json: JSON.stringify(post) }
}

function hasTextLayer(page) {
  const fonts = page.node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict)
  return fonts?.keys().some(key => fonts.lookup(key, PDFDict).has(PDFName.of('ToUnicode')))
}

test('工作台从本机档案按卷导出 HTML 和可检索的 PDF', async t => {
  const root = resolve('tmp')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'stablog-pdf-'))
  const previous = process.env.STABLOG_DSH_DATA_DIR
  process.env.STABLOG_DSH_DATA_DIR = dir
  let knex
  t.after(async () => {
    try {
      await knex?.destroy()
    } finally {
      if (previous === undefined) delete process.env.STABLOG_DSH_DATA_DIR
      else process.env.STABLOG_DSH_DATA_DIR = previous
      await rm(dir, { recursive: true, force: true })
    }
  })
  knex = require('../../dist/library/knex.js').default
  const schema = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
  const connection = await knex.client.acquireConnection()
  try {
    connection.exec(schema)
  } finally {
    await knex.client.releaseConnection(connection)
  }
  await knex('total_user').insert({ account_uid: user.id, raw_json: JSON.stringify(user) })
  await knex('total_mblog').insert(Array.from({ length: 82 }, (_, index) => fixture(index)))
  const image = await readFile(new URL('../../dist/public/image/kanshan.png', import.meta.url))
  const requests = []
  t.mock.method(globalThis, 'fetch', async input => {
    requests.push(String(input))
    return new Response(image, { headers: { 'content-type': 'image/png' } })
  })

  const config = {
    configList: [{ uid: user.id }], imageQuilty: 'default', postAtOrderBy: 'asc', volumeSplitBy: 'single',
    outputStartAtMs: start * 1000, outputEndAtMs: (start + 3 * day - 1) * 1000, exportPdf: true,
  }
  await t.test('不勾选 PDF 时只生成 ZIP', async () => {
    const artifacts = await renderHtml({
      jobId: 'html-only', config: { ...config, exportPdf: false, outputEndAtMs: (start + day - 1) * 1000 },
    })
    assert.deepEqual(artifacts.map(item => item.id), ['42-1'])
    assert.match(artifacts[0].filename, /\.zip$/)
  })

  const skip = await hasPdfBrowser() ? false : '未安装受支持的系统浏览器，跳过真实打印'
  await t.test('跨天和跨批次合并仍然一条一页，重复导出复用两个独立文件', { skip }, async () => {
    const progress = []
    const published = []
    const options = {
      config, jobId: 'pdf-book', onProgress: entry => progress.push(entry),
      onVolumePublished: item => { published.push(item.id) },
    }
    const files = await renderHtml(options)
    assert.deepEqual(files.map(item => item.id).sort(), ['42-1', '42-1-pdf'])
    assert.deepEqual(published.sort(), ['42-1', '42-1-pdf'])
    assert.ok(files.every(item => item.accountUid === '42'))
    const zip = files.find(item => item.id === '42-1')
    const pdf = files.find(item => item.id === '42-1-pdf')
    assert.match(pdf.filename, /\.pdf$/)
    assert.notEqual(zip.archivePath, pdf.archivePath)
    const html = await readFile(zip.archivePath)
    assert.equal(html.readUInt32LE(0), 0x04034b50)
    for (const date of ['01', '02', '03']) assert.ok(html.includes(Buffer.from('html/2025-01-' + date + '.html')))
    assert.ok(!html.includes(Buffer.from(pdf.filename)))
    assert.deepEqual(requests, [picture])

    const document = await PDFDocument.load(await readFile(pdf.archivePath))
    const pages = document.getPages()
    assert.equal(pages.length, 81)
    const [short, markdown, quoted] = pages
    assert.ok(pages.every(page => Math.abs(page.getWidth() - short.getWidth()) < 1))
    assert.ok(pages.every(hasTextLayer), '合并后各页应保留文字映射')
    assert.ok(markdown.getHeight() > short.getHeight() + 60)
    assert.ok(quoted.getHeight() > short.getHeight() + 100)
    assert.ok(pages.at(-1).getHeight() > short.getHeight())
    assert.ok(progress.some(item => item.stage === 'pdf' && item.pdfTotal === 81))
    assert.partialDeepStrictEqual(progress.at(-1), {
      stage: 'complete', pdfProcessed: 81, pdfTotal: 81, reusedPdfs: 0, reusedVolumes: 0,
    })

    const stamp = new Date('2020-01-01T00:00:00Z')
    for (const file of files) await utimes(file.archivePath, stamp, stamp)
    progress.length = published.length = 0
    const replay = await renderHtml(options)
    assert.deepEqual(replay, files)
    assert.deepEqual(published.sort(), ['42-1', '42-1-pdf'])
    assert.partialDeepStrictEqual(progress.at(-1), { stage: 'complete', reusedVolumes: 1, reusedPdfs: 1 })
    for (const file of files) assert.equal((await stat(file.archivePath)).mtimeMs, stamp.getTime())
    assert.deepEqual(requests, [picture])
  })

  await t.test('超长单条微博允许跨页，续页仍有文字层', { skip }, async () => {
    const files = await renderHtml({
      jobId: 'pdf-long',
      config: { ...config, outputStartAtMs: (start + 3 * day) * 1000, outputEndAtMs: (start + 4 * day) * 1000 },
    })
    const pdf = files.find(item => item.id === '42-1-pdf')
    const document = await PDFDocument.load(await readFile(pdf.archivePath))
    const pages = document.getPages()
    assert.ok(pages.length > 1)
    assert.ok(pages.every(page => page.getHeight() <= 18000 * 72 / 96 + 1))
    assert.ok(pages.every(hasTextLayer))
  })
})
