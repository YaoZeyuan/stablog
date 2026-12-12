import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, stat, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import { PDFDocument, PDFName } from 'pdf-lib'
import { PdfVolumes, pdfPolicy } from '../../dist/workbench/pdf-volumes.js'

const account = { authorUid: '123', authorName: '山水手记', groupFingerprint: 'a'.repeat(64) }

async function setup(t, options = {}) {
  const dir = await mkdtemp(join(process.cwd(), 'pdf-volumes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published = []
  const make = (policy = options) => new PdfVolumes(dir, dir, account, { ...pdfPolicy({}), ...policy },
    async (artifact, reused, oversized) => published.push({ ...artifact, reused, oversized }))
  return { make, published }
}

async function batch(records) {
  const pdf = await PDFDocument.create()
  const posts = []
  for (const [date, pages = 1, bytes = 0] of records) {
    posts.push({ date, pages })
    for (let i = 0; i < pages; i++) {
      const page = pdf.addPage([500, 600])
      if (bytes) page.node.set(PDFName.of('Payload'), pdf.context.register(pdf.context.stream(new Uint8Array(bytes))))
    }
  }
  return { bytes: await pdf.save(), posts }
}

async function bookmarks(file) {
  const pdf = await PDFDocument.load(await readFile(file.archivePath))
  const pages = pdf.getPages()
  const output = {}
  function visit(parent, prefix = '') {
    let item = parent.lookup(PDFName.of('First'))
    while (item) {
      const title = prefix + item.lookup(PDFName.of('Title')).decodeText()
      const dest = item.lookup(PDFName.of('Dest')).get(0)
      output[title] = pages.findIndex(page => page.ref === dest)
      visit(item, title)
      item = item.lookup(PDFName.of('Next'))
    }
  }
  assert.equal(String(pdf.catalog.get(PDFName.of('PageMode'))), '/UseOutlines')
  visit(pdf.catalog.lookup(PDFName.of('Outlines')))
  return { count: pages.length, output }
}

test('PDF 文件上限为 100 至 1000 MB，默认 500 MB，HTML 的条数不限制 PDF', () => {
  assert.deepEqual(pdfPolicy({ volumeSplitCount: 1 }), { maxBytes: 500000000, maxPosts: Infinity, byYear: false })
  for (const mb of [100, 1000]) assert.equal(pdfPolicy({ pdfVolumeSizeMb: mb }).maxBytes, mb * 1e6)
  for (const mb of [0, 99, 1001, 100.5]) assert.throws(() => pdfPolicy({ pdfVolumeSizeMb: mb }))
  for (const count of [0, 500001, 10.1]) assert.throws(() => pdfPolicy({ pdfVolumePostCount: count }))
})

test('PDF 书签按年、月、日跳到本卷当日首条，跨批次同日不重复，续页计入偏移', async t => {
  const { make, published } = await setup(t)
  const volumes = make()
  await volumes.append(await batch([['2024-02-29', 3], ['2024-03-01']]))
  await volumes.append(await batch([['2024-03-01'], ['2025-01-03']]))
  const files = await volumes.flush()
  assert.equal(published.length, 1)
  assert.equal(files[0].filename, '山水手记(123)-微博整理-第001卷(共001卷)-4条-(2024-02-29~2025-01-03).pdf')
  assert.deepEqual(await bookmarks(published[0]), { count: 6, output: {
    '2024年': 0, '2024年02月': 0, '2024年02月29日': 0, '2024年03月': 3, '2024年03月01日': 3,
    '2025年': 5, '2025年01月': 5, '2025年01月03日': 5,
  } })
})

test('年界、条数、按文件长度恢复都以微博为单位，损坏的后续分卷不会跳过', async t => {
  const { make, published } = await setup(t, { byYear: true, maxPosts: 2 })
  const volumes = make()
  await volumes.append(await batch([['2024-12-31', 2], ['2025-01-01'], ['2025-01-01'], ['2025-01-01']]))
  assert.equal(published.length, 2, '跨年和达到条数上限的分卷须在整本书完成前发布')
  assert.equal(volumes.currentPart.posts, 1)
  const files = await volumes.flush()
  assert.equal(published.length, 3)
  assert.ok(files.every((file, index) => file.filename.includes(`山水手记(123)-微博整理-第00${index + 1}卷(共003卷)`)))
  assert.deepEqual((await Promise.all(published.map(bookmarks))).map(item => item.count), [2, 2, 1])
  await truncate(published[1].archivePath, 10)
  published.length = 0
  const resumed = make()
  await resumed.restore()
  assert.equal(published.length, 1)
  assert.equal(published[0].reused, true)
  assert.equal(resumed.skipIn(4), 1)
  assert.equal(resumed.skipIn(1), 0)
  const changed = make({ byYear: false })
  await changed.restore()
  assert.equal(changed.skipIn(4), 0)
})

test('成品计入书签、页码和结构开销，单日过大允许拆分，单条超限保留完整内容并提示', async t => {
  const { make, published } = await setup(t, { maxBytes: 26000 })
  const volumes = make()
  await volumes.append(await batch(Array.from({ length: 5 }, () => ['2025-10-01', 1, 10000])))
  assert.ok(published.length > 0, '达到体积上限后立即发布，不能等到 flush')
  assert.ok((await stat(published[0].archivePath)).size > 0)
  await volumes.append(await batch([['2025-10-02', 2, 22000]]))
  await volumes.flush()
  let count = 0
  for (const file of published) {
    const pages = (await bookmarks(file)).count
    count += pages
    const size = (await stat(file.archivePath)).size
    assert.equal(file.oversized, size > 26000)
    if (file.oversized) {
      assert.equal(pages, 2)
      assert.match(file.filename, /-1条-\(2025-10-02~2025-10-02\)/)
    }
  }
  assert.equal(count, 7)
  assert.equal(published.filter(file => file.oversized).length, 1)
  assert.ok(published.length >= 4)
})
