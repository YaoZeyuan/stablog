import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, realpath, rename, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib'
import { PdfVolumes, pdfPolicy } from '../../dist/workbench/pdf-volumes.js'

const account = { authorUid: '123', authorName: '山水手记', groupFingerprint: 'a'.repeat(64) }

async function setup(t, options = {}) {
  const dir = await realpath(await mkdtemp(join(process.cwd(), 'pdf-volumes-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const published = []
  const covers = []
  async function printCover(details) {
    covers.push(details)
    const pdf = await PDFDocument.create()
    pdf.addPage([500, 700])
    return pdf
  }
  const make = (policy = options, source = account) => new PdfVolumes(dir, dir, source, { ...pdfPolicy({}), ...policy },
    printCover, async (artifact, reused, oversized) => published.push({ ...artifact, reused, oversized }))
  return { make, published, covers, dir }
}

const indexPath = file => join(dirname(file.archivePath), 'pdf-images', basename(file.archivePath, '.pdf') + '.json')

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

test('PDF 允许 100 至 5000 MB，按年默认 5000 MB，普通默认 250 MB，HTML 的条数不限制 PDF', () => {
  assert.deepEqual(pdfPolicy({ volumeSplitCount: 1 }), { maxBytes: 250000000, maxPosts: Infinity, byYear: false })
  assert.deepEqual(pdfPolicy({ volumeSplitBy: 'year' }), { maxBytes: 5000000000, maxPosts: Infinity, byYear: true })
  for (const mb of [100, 500, 1001, 5000]) assert.equal(pdfPolicy({ volumeSplitBy: 'year', pdfVolumeSizeMb: mb }).maxBytes, mb * 1e6)
  for (const mb of [0, 99, 5001, 100.5]) assert.throws(() => pdfPolicy({ pdfVolumeSizeMb: mb }))
  for (const count of [0, 500001, 10.1]) assert.throws(() => pdfPolicy({ pdfVolumePostCount: count }))
})

test('PDF 书签按年、月、日跳到本卷当日首条，跨批次同日不重复，续页计入偏移', async t => {
  const { make, published, covers } = await setup(t)
  const volumes = make()
  await volumes.append(await batch([['2024-02-29', 3], ['2024-03-01']]))
  await volumes.append(await batch([['2024-03-01'], ['2025-01-03']]))
  const files = await volumes.flush()
  assert.equal(published.length, 1)
  assert.equal(published[0].filename, '山水手记(123)-微博整理-第001卷-4条-(2024-02-29~2025-01-03)_推荐使用多看阅读打开.pdf')
  const document = await PDFDocument.load(await readFile(files[0].archivePath))
  assert.equal(document.getTitle(), '山水手记(123)-微博整理-第001卷-4条-(2024-02-29~2025-01-03)')
  assert.equal(files[0].filename, '山水手记(123)-微博整理-第001卷(共001卷)-4条-(2024-02-29~2025-01-03)_推荐使用多看阅读打开.pdf')
  assert.equal(basename(files[0].archivePath), files[0].filename)
  assert.equal(basename(published[0].archivePath), published[0].filename)
  await assert.rejects(stat(published[0].archivePath), { code: 'ENOENT' })
  await assert.rejects(stat(indexPath(published[0])), { code: 'ENOENT' })
  assert.equal(JSON.parse(await readFile(indexPath(files[0]), 'utf8')).pdf, files[0].filename)
  assert.deepEqual(covers, [{ authorName: '山水手记', first: '2024-02-29', last: '2025-01-03' }])
  assert.deepEqual(await bookmarks(files[0]), { count: 7, output: {
    '2024年': 1, '2024年02月': 1, '2024年02月29日': 1, '2024年03月': 4, '2024年03月01日': 4,
    '2025年': 6, '2025年01月': 6, '2025年01月03日': 6,
  } })
})

test('合卷从对应的临时批次读回二进制流，跨写入缓冲区时也保持内容完整', async t => {
  const { make } = await setup(t)
  const volumes = make()
  const payload = PDFName.of('Payload')
  for (const byte of [13, 41]) {
    const pdf = await PDFDocument.create()
    const data = new Uint8Array(1_100_000).fill(byte)
    const ref = pdf.context.register(pdf.context.stream(data))
    for (let i = 0; i < 2; i++) pdf.addPage([500, 600]).node.set(payload, ref)
    await volumes.append({ bytes: await pdf.save(), posts: [{ date: '2025-10-01', pages: 2 }] })
  }
  const [file] = await volumes.flush()
  const pdf = await PDFDocument.load(await readFile(file.archivePath))
  const streams = pdf.getPages().slice(1).map(page => page.node.lookup(payload))
  assert.equal(streams.length, 4)
  for (const [index, value] of [[0, 13], [2, 41]]) {
    assert.equal(streams[index], streams[index + 1])
    assert.ok(Buffer.from(streams[index].getContents()).equals(Buffer.alloc(1_100_000, value)))
  }
})

test('同卷跨批次复用相同头像，保留不同色彩配置、蒙版和不同内容，各卷独立', async t => {
  const { make } = await setup(t, { maxPosts: 3 })
  const volumes = make()
  const jpeg = await readFile(new URL('../../src/public/image/cover.jpg', import.meta.url))
  const sourceObjects = []
  for (let batch = 0; batch < 4; batch++) {
    const pdf = await PDFDocument.create()
    const page = pdf.addPage()
    const avatar = await pdf.embedJpg(jpeg)
    sourceObjects.push(avatar.ref.objectNumber)
    page.drawImage(avatar)
    await pdf.flush()
    const image = pdf.context.lookup(avatar.ref)
    const profile = pdf.context.register(pdf.context.flateStream(batch === 2 ? 'other' : 'srgb', { N: 3 }))
    image.dict.set(PDFName.of('ColorSpace'), pdf.context.obj(['ICCBased', profile]))
    image.dict.set(PDFName.of('ColorTransform'), pdf.context.obj(0))
    // 另一个位置也引用头像，合卷后间接引用仍须可用。
    page.node.set(PDFName.of('Related'), pdf.context.obj([avatar.ref]))
    if (batch < 2) {
      const masked = image.clone()
      masked.dict.set(PDFName.of('Mask'), pdf.context.obj([0, 0, 0, 0, 0, 0]))
      page.node.set(PDFName.of('Masked'), pdf.context.register(masked))
      const changed = PDFRawStream.of(image.dict.clone(), Buffer.concat([jpeg, Buffer.from([batch])]))
      page.node.set(PDFName.of('Changed'), pdf.context.register(changed))
    }
    await volumes.append({
      bytes: await pdf.save(), posts: [{ date: '2025-10-01', pages: 1 }],
      imageFiles: { [avatar.ref.objectNumber]: ['avatar.jpg'] },
    }, new Map([['avatar.jpg', 'imgPool/compaction/avatar.jpg']]))
  }
  const [first, next] = await volumes.flush()
  const read = async file => PDFDocument.load(await readFile(file.archivePath))
  const document = await read(first)
  const avatars = document.getPages().slice(1).map(page => {
    const resources = page.node.Resources().lookup(PDFName.of('XObject'))
    const ref = resources.get(resources.keys()[0])
    assert.equal(ref, page.node.lookup(PDFName.of('Related')).get(0))
    return document.context.lookup(ref)
  })
  assert.equal(avatars[0], avatars[1])
  assert.notEqual(avatars[1], avatars[2])
  const index = async file => JSON.parse(await readFile(indexPath(file), 'utf8')).images.filter(row => row.files.includes('imgPool/compaction/avatar.jpg'))
  const records = await index(first)
  assert.deepEqual(records.map(entry => entry.sourceObject), sourceObjects.slice(0, 3))
  assert.equal(new Set(records.map(entry => entry.batch)).size, 3)
  assert.deepEqual(records.map(entry => entry.object), avatars.map(image => document.context.getObjectRef(image).objectNumber))
  assert.equal((await index(next)).length, 1)
  const streams = pdf => pdf.context.enumerateIndirectObjects().filter(([, obj]) => obj.dict?.get(PDFName.of('Filter')) === PDFName.of('DCTDecode'))
  assert.equal(streams(document).length, 6, '仅写入两份不同的头像，两份蒙版图片和两份不同内容的图片')
  const standalone = streams(await read(next))
  assert.equal(standalone.length, 1)
  assert.deepEqual(Buffer.from(standalone[0][1].contents), jpeg)
})

test('年界、条数、按文件长度恢复都以微博为单位，损坏的后续分卷不会跳过', async t => {
  const { make, published, covers } = await setup(t, { byYear: true, maxPosts: 2 })
  const volumes = make()
  await volumes.append(await batch([['2024-12-31', 2], ['2025-01-01'], ['2025-01-01'], ['2025-01-01']]))
  assert.equal(published.length, 2, '跨年和达到条数上限的分卷须在整本书完成前发布')
  assert.equal(volumes.currentPart.posts, 1)
  const files = await volumes.flush()
  assert.equal(published.length, 3)
  assert.ok(files.every((file, index) => file.filename.includes(`山水手记(123)-微博整理-第00${index + 1}卷(共003卷)`)))
  assert.deepEqual((await Promise.all(files.map(bookmarks))).map(item => item.count), [3, 3, 2])
  assert.deepEqual(covers.map(({ first, last }) => [first, last]), [
    ['2024-12-31', '2024-12-31'], ['2025-01-01', '2025-01-01'], ['2025-01-01', '2025-01-01'],
  ])
  await truncate(files[1].archivePath, 10)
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

test('补总卷数途中中断，已改名和未改名的 PDF 都能按原顺序恢复', async t => {
  const { dir, make, published } = await setup(t, { maxPosts: 1 })
  const volumes = make()
  await volumes.append(await batch([['2025-01-01'], ['2025-01-02']]))
  for (const file of published) assert.equal(basename(file.archivePath), file.filename)
  const files = await volumes.flush()
  const manifest = join(dir, (await readdir(dir)).find(name => name.endsWith('.jsonl')))
  // 模拟改名计划已落盘，第二卷仍然处于临时名。
  const parts = (await readFile(manifest, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  await writeFile(manifest, parts.map(part => JSON.stringify({ ...part, next: part.name, name: { copy: 1 } }) + '\n').join(''))
  await rename(files[1].archivePath, published[1].archivePath)
  await rename(indexPath(files[1]), indexPath(published[1]))
  const index = JSON.parse(await readFile(indexPath(published[1]), 'utf8'))
  await writeFile(indexPath(published[1]), JSON.stringify({ ...index, pdf: published[1].filename }))
  published.length = 0
  const resumed = make()
  await resumed.restore()
  assert.equal(resumed.skipIn(3), 2)
  assert.equal(published.length, 2)
  assert.ok(published.every(file => file.reused))
  assert.deepEqual(await resumed.flush(), files)
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.pdf')).sort(), files.map(file => file.filename))
  for (const file of files) assert.equal(JSON.parse(await readFile(indexPath(file), 'utf8')).pdf, file.filename)
})

test('兼容旧版哈希文件，恢复后 PDF 和图片索引一起使用可读卷名', async t => {
  const { dir, make, published } = await setup(t, { maxPosts: 1 })
  await make().append(await batch([['2025-10-01']]))
  const manifest = (await readdir(dir)).find(name => name.endsWith('.jsonl'))
  const { name, ...part } = JSON.parse(await readFile(join(dir, manifest), 'utf8'))
  await writeFile(join(dir, manifest), JSON.stringify(part) + '\n')
  const legacy = basename(manifest, '.jsonl') + '-1'
  await rename(published[0].archivePath, join(dir, legacy + '.pdf'))
  await rename(indexPath(published[0]), join(dir, 'pdf-images', legacy + '.json'))
  await writeFile(join(dir, 'pdf-images', legacy + '.json'), JSON.stringify({ pdf: legacy + '.pdf', images: [] }))
  published.length = 0
  const resumed = make()
  await resumed.restore()
  assert.equal(resumed.skipIn(1), 1)
  assert.equal(published[0].reused, true)
  assert.equal(basename(published[0].archivePath), published[0].filename)
  const [file] = await resumed.flush()
  assert.match(file.filename, /第001卷\(共001卷\)/)
  assert.equal(JSON.parse(await readFile(indexPath(file), 'utf8')).pdf, file.filename)
  assert.equal((await bookmarks(file)).count, 2)
})

test('同名卷保留原文件，按快照分别恢复，超长昵称也给索引和重名序号留足空间', async t => {
  const { make, dir } = await setup(t)
  const source = { ...account, authorName: '../长昵称'.repeat(100) }
  const changed = { ...source, groupFingerprint: 'b'.repeat(64) }
  const print = async current => {
    const volumes = make({}, current)
    await volumes.restore()
    assert.equal(volumes.skipIn(1), 0)
    await volumes.append(await batch([['2025-01-01']]))
    const [file] = await volumes.flush()
    assert.equal(dirname(file.archivePath), dir)
    assert.equal(basename(file.archivePath), file.filename)
    assert.ok(Buffer.byteLength(basename(indexPath(file))) <= 255)
    return file
  }
  const first = await print(source)
  const original = await readFile(first.archivePath)
  const second = await print(changed)
  assert.match(second.filename, / \(2\)\.pdf$/)
  assert.deepEqual(await readFile(first.archivePath), original)
  for (const [current, expected] of [[source, first], [changed, second]]) {
    const resumed = make({}, current)
    await resumed.restore()
    assert.equal(resumed.skipIn(1), 1)
    assert.deepEqual(await resumed.flush(), [expected])
  }
})

test('成品计入封面、书签和页码，单日过大允许拆分，单条超限保留完整内容并提示', async t => {
  const { make, published } = await setup(t, { maxBytes: 26000 })
  const volumes = make()
  await volumes.append(await batch(Array.from({ length: 5 }, () => ['2025-10-01', 1, 10000])))
  assert.ok(published.length > 0, '达到体积上限后立即发布，不能等到 flush')
  assert.ok((await stat(published[0].archivePath)).size > 0)
  await volumes.append(await batch([['2025-10-02', 2, 22000]]))
  const files = await volumes.flush()
  let count = 0
  for (const [i, file] of files.entries()) {
    const pages = (await bookmarks(file)).count - 1
    count += pages
    const size = (await stat(file.archivePath)).size
    assert.equal(published[i].oversized, size > 26000)
    if (published[i].oversized) {
      assert.equal(pages, 2)
      assert.match(file.filename, /-1条-\(2025-10-02~2025-10-02\)/)
    }
  }
  assert.equal(count, 7)
  assert.equal(published.filter(file => file.oversized).length, 1)
  assert.ok(published.length >= 4)
})
