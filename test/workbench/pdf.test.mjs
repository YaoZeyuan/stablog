import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { decodePDFRawStream, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib'
import sharp from 'sharp'
import { renderHtml } from '../../dist/workbench/html.js'
import { printablePosts } from '../../dist/workbench/pdf.js'
import { hasPdfBrowser } from '../../dist/workbench/system-browser.js'

const require = createRequire(import.meta.url)
const start = Date.parse('2025-01-01T00:00:00+08:00') / 1000
const day = 86400
const user = { id: '42', screen_name: '合成账号', avatar_hd: 'https://ss1.sinaimg.cn/orj480/default_avatar_male_180&690' }
const picture = 'https://wx1.sinaimg.cn/large/pdf-fixture.png'
const linkedPhoto = height => `https://wx1.sinaimg.cn/large/inline-${height}.svg`
const svg = height => `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="${height}"><rect width="100" height="${height}" fill="#99c"/></svg>`
const portrait = height => 'data:image/svg+xml;base64,' + Buffer.from(svg(height)).toString('base64')
const squares = (count, prefix = 'outer') => Array.from({ length: count }, (_, i) => ({
  pid: prefix + i, large: { url: picture + '#' + prefix + i },
}))

function fixture(index) {
  // 前 81 条跨三天、跨 80 条的打印批次。最后一天单独用于验证超长正文分页。
  const date = index < 2 ? 0 : index < 80 ? 1 : index === 80 ? 2 : 3
  const timestamp = start + date * day + index
  const id = String(42000 + index)
  const post = { id, mid: id, user, created_timestamp_at: timestamp, text: '今日随笔 ' + index }
  if (index === 0) {
    post.user = { ...user, mbrank: 7 }
    post.reposts_count = post.comments_count = post.attitudes_count = 123456789
    post.text = '<a href="https://weibo.com/42/abc">今日随笔 0</a>'
  }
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
  if (index >= 3 && index <= 5) post.pics = squares(index - 2)
  if (index === 6) post.text = `转发//@阿梨：山顶<a href="${picture}">查看图片</a>//@小林：山脚<a href="${picture}#2">查看图片</a>`
  if (index >= 7 && index <= 13) post.pics = squares(2)
  if (index >= 7 && index <= 9) {
    post.retweeted_status = {
      id: '44', user: { id: '44', screen_name: '山间来信' }, text: '沿途风景',
      pics: [{ pid: 'portrait', large: { url: portrait(199 + index - 7) } }, ...squares(2, 'original')],
    }
  }
  if (index === 10 || index === 11) post.text = `转发//@阿梨：山顶<a href="${linkedPhoto(index === 10 ? 200 : 201)}">查看图片</a>`
  if (index === 12) post.pics.push({ pid: 'broken', large: { url: 'data:image/png;base64,AA==' } })
  if (index === 13) {
    post.user = { ...user, avatar_hd: portrait(300) }
    post.text = `不受头像和图标影响<img class="icon-link" src="${portrait(300)}">`
  }
  if (index === 80) post.text = '第三天<br>乘车去码头<br>在海边看日落<br>回家'
  if (index === 81) post.text = '第一页开头<br>' + '超长正文，保留每一行。<br>'.repeat(1000) + '最后一页结尾'
  return { id, account_uid: user.id, is_retweet: Number(!!post.retweeted_status), post_publish_at: timestamp, raw_json: JSON.stringify(post) }
}

function hasTextLayer(page) {
  const fonts = page.node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict)
  return fonts?.keys().some(key => fonts.lookup(key, PDFDict).has(PDFName.of('ToUnicode')))
}

function bodyPagesAfterCover(pdf) {
  const [cover, ...pages] = pdf.getPages()
  assert.ok(Math.abs(cover.getWidth() - 642 * 72 / 96) < 1)
  assert.ok(Math.abs(cover.getHeight() - 908 * 72 / 96) < 1)
  assert.ok(hasTextLayer(cover), '封面保留可检索的文字')
  const links = cover.node.Annots()
  assert.equal(links?.size(), 1)
  const action = links.lookup(0, PDFDict).lookup(PDFName.of('A'))
  assert.equal(action.get(PDFName.of('S')), PDFName.of('URI'))
  assert.equal(new URL(action.lookup(PDFName.of('URI')).decodeText()).href, 'https://stablog.yaozeyuan.online/')
  const year = pdf.catalog.lookup(PDFName.of('Outlines')).lookup(PDFName.of('First'))
  assert.equal(year.lookup(PDFName.of('Dest')).get(0), pages[0].ref, '首个年份书签跳过封面，指向第二页的微博')
  return pages
}

function pageCommands(page) {
  const streams = page.node.Contents()
  return Array.from({ length: streams.size() }, (_, index) =>
    Buffer.from(decodePDFRawStream(streams.lookup(index, PDFRawStream)).decode()).toString('latin1')).join('\n')
}

function overlayCommands(page) {
  const streams = page.node.Contents()
  const footer = streams.lookup(streams.size() - 1, PDFRawStream)
  return Buffer.from(decodePDFRawStream(footer).decode()).toString()
}

function assertFolio(page, number, total) {
  const text = overlayCommands(page)
  const label = String(number).padStart(2, '0') + ' / ' + total
  assert.ok(text.includes('<' + Buffer.from(label).toString('hex').toUpperCase() + '>'), label)
  assert.match(text, / 12\.75 Tf\b/, '页码与互动栏均为 17 px')
  const [, r, g, b] = /([\d.]+) ([\d.]+) ([\d.]+) rg/.exec(text)
  assert.deepEqual([r, g, b].map(value => Math.round(value * 255)), [104, 111, 108])
  const [, x, y] = /1 0 0 1 ([\d.]+) ([\d.]+) Tm/.exec(text)
  assert.ok(Number(x) > page.getWidth() * 0.8, '页码靠右')
  return Number(y)
}

function cornerCount(page) {
  // 仅检查合卷时追加的图形，避免将头像、图片和文字中的曲线算作圆角。
  return (overlayCommands(page).match(/ c\b/g) ?? []).length
}

test('PDF 将原图放回各自的转发文字后，保留图注和配图，弹窗编号仅在当天有效', () => {
  function render(day) {
    const path = id => '../image/' + day + '-' + id + '.jpg'
    const link = (id, text = '查看图片') => `<button class="archive-photo-link" popovertarget="archive-photo-${id}"><img src="../image/icon.png">${text}</button><a href="${path(id)}">${text}</a>`
    const thumb = id => `<button class="archive-photo-thumb" popovertarget="archive-photo-${id}"><img src="${path(id)}"></button>`
    const viewers = [1, 2, 3].map(id => `<div class="archive-photo" id="archive-photo-${id}" popover="auto"><button>关闭大图</button><img src="${path(id)}"></div>`)
    return [...printablePosts(`<body><div class="container">
      <div data-post-id="1"><article class="weibo-main">开头//<a>@阿梨</a>：山顶${link(1)}//@小林:山脚${link(2, '路线图')}
        <div class="weibo-rp">原博${link(1)}${thumb(1)}${thumb(3)}</div></article></div>
      <div data-post-id="2">下一条${link(1)}</div>
    </div>${viewers.join('')}</body>`)]
  }
  for (const day of ['周一', '周二']) {
    const [first, second] = render(day)
    const sources = html => [...html.matchAll(/src="\.\.\/image\/([^"]+)"/g)].map(match => match[1])
    assert.deepEqual(sources(first), [day + '-1.jpg', day + '-2.jpg', day + '-1.jpg', day + '-3.jpg'])
    assert.deepEqual(sources(second), [day + '-1.jpg'])
    assert.match(first, /山顶.*@阿梨 的配图.*-1\.jpg.*山脚.*@小林 的配图.*路线图.*-2\.jpg/)
    assert.doesNotMatch(first + second, /button|popover|查看图片|关闭大图|icon\.png/)
  }
})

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
    for (const height of [200, 201]) {
      if (String(input) === linkedPhoto(height)) return new Response(svg(height), { headers: { 'content-type': 'image/svg+xml' } })
    }
    return new Response(image, { headers: { 'content-type': 'image/png' } })
  })

  const config = {
    configList: [{ uid: user.id }], imageQuilty: 'auto', postAtOrderBy: 'asc', volumeSplitBy: 'single',
    outputStartAtMs: start * 1000, outputEndAtMs: (start + 3 * day - 1) * 1000, exportPdf: true, exportHtml: true,
  }
  await t.test('只勾选 HTML 时只生成可直接打开的阅读目录', async () => {
    const artifacts = await renderHtml({
      jobId: 'html-only', config: { ...config, exportPdf: false, outputEndAtMs: (start + day - 1) * 1000 },
    })
    assert.deepEqual(artifacts.map(item => item.id), ['42-1'])
    const [book] = artifacts
    assert.equal(basename(book.archivePath), book.filename)
    assert.match(book.filename, /-HTML-.*\)$/)
    assert.ok((await stat(join(book.archivePath, 'index.html'))).isFile())
    assert.ok(!(await readdir(dirname(book.archivePath))).some(name => /\.(zip|pdf)$/.test(name)))
  })

  const skip = await hasPdfBrowser() ? false : '未安装受支持的系统浏览器，跳过真实打印'
  await t.test('按年导出时，首年排版期间继续下载次年图片，次年排版之前首卷即可保存', { skip, timeout: 60000 }, async t => {
    // 默认字号需要换行的昵称也应只生成一页封面。
    const author = { ...user, id: '81', screen_name: '山茶小屋的四季日记' }
    const url = 'https://wx1.sinaimg.cn/large/later-year.png'
    await knex('total_user').insert({ account_uid: author.id, raw_json: JSON.stringify(author) })
    await knex('total_mblog').insert([start - 1, start].map((timestamp, i) => ({
      id: '81' + i, account_uid: author.id, post_publish_at: timestamp,
      raw_json: JSON.stringify({ id: '81' + i, user: author, created_timestamp_at: timestamp,
        text: i ? `元旦<img src="${url}">` : '跨年' }),
    })))
    const printing = Promise.withResolvers()
    const progress = []
    const saved = []
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      await printing.promise
      return new Response(image, { headers: { 'content-type': 'image/png' } })
    })
    const files = await renderHtml({
      jobId: 'pdf-prefetch', config: { ...config, configList: [{ uid: author.id }], outputStartAtMs: (start - 1) * 1000,
        exportHtml: false, volumeSplitBy: 'year' },
      async onVolumePublished(file) {
        assert.equal(basename(file.archivePath), file.filename)
        const pdf = await PDFDocument.load(await readFile(file.archivePath))
        saved.push([file.id, bodyPagesAfterCover(pdf).length, progress.at(-1).pdfProcessed])
      },
      onProgress(event) {
        progress.push(event)
        if (event.stage === 'pdf') printing.resolve()
      },
    })
    assert.equal(fetch.mock.callCount(), 1)
    assert.equal(progress.find(entry => entry.stage === 'pdf').downloaded, 0)
    assert.partialDeepStrictEqual(progress.find(entry => entry.downloaded === 1), { stage: 'pdf', pdfProcessed: 0 })
    assert.deepEqual(saved, [['81-1-pdf', 1, 1], ['81-2-pdf', 1, 2]])
    const yearBoundary = progress.find(entry => entry.stage === 'images' && entry.pdfProcessed === 1)
    assert.partialDeepStrictEqual(yearBoundary, { pdfVolumes: 1, latestPdfId: '81-1-pdf' })
    assert.ok(progress.some(entry => entry.pdfPart?.number === 1 && entry.pdfPart.writing && entry.pdfPart.estimatedBytes > 0))
    assert.equal(progress.at(-1).pdfPart, undefined)
    assert.deepEqual(files.map(item => item.id), ['81-1-pdf', '81-2-pdf'])
  })

  await t.test('跨天和跨批次合并只加一页封面，正文一条一页，重复导出复用独立的 HTML 目录和 PDF', { skip }, async () => {
    const progress = []
    const published = []
    const options = {
      config, jobId: 'pdf-book', onProgress: entry => progress.push(entry),
      onVolumePublished: item => { published.push(item.id) },
    }
    const files = await renderHtml(options)
    assert.deepEqual(files.map(item => item.id).sort(), ['42-1', '42-1-pdf'])
    assert.ok(progress.some(entry => entry.pdfPart?.posts > 0 && !entry.pdfPart.writing && entry.pdfPart.estimatedBytes > 0))
    assert.deepEqual(published.sort(), ['42-1', '42-1-pdf'])
    assert.ok(files.every(item => item.accountUid === '42'))
    const book = files.find(item => item.id === '42-1')
    const pdf = files.find(item => item.id === '42-1-pdf')
    assert.match(pdf.filename, /\.pdf$/)
    assert.equal(basename(book.archivePath), book.filename)
    assert.equal(dirname(book.archivePath), dirname(pdf.archivePath))
    const html = await readdir(book.archivePath, { recursive: true })
    assert.ok(html.includes('index.html'))
    for (const date of ['01', '02', '03']) assert.ok(html.includes(join('html', '2025-01-' + date + '.html')))
    assert.ok(!html.some(name => name.endsWith('.pdf')))
    assert.ok(!(await readdir(dirname(book.archivePath))).some(name => name.endsWith('.zip')))
    const expectedRequests = [picture, linkedPhoto(200), linkedPhoto(201)].sort()
    assert.deepEqual(requests.toSorted(), expectedRequests)

    const bytes = await readFile(pdf.archivePath)
    assert.ok(!bytes.includes(Buffer.from('https://archive.invalid/folio')), '成品不保留排版用的占位链接')
    assert.ok(bytes.includes(Buffer.from('https://weibo.com/42/abc')), '保留原文链接')
    const document = await PDFDocument.load(bytes)
    const pages = bodyPagesAfterCover(document)
    assert.equal(pages.length, 81)
    const [short, markdown, quoted] = pages
    // 在最终 PDF 里核对字号，防止打印样式重新被网页模板的固定小字号覆盖。
    const content = pageCommands(short)
    // 这条会员微博没有配图，唯一的图像是默认头像。
    const draws = [...content.matchAll(/\/(\S+)\s+Do\b/g)]
    assert.equal(draws.length, 1, '保留默认头像，不额外绘制会员皇冠')
    const objects = short.node.Resources().lookup(PDFName.of('XObject'), PDFDict)
    const avatarImage = objects.lookup(PDFName.of(draws[0][1]), PDFRawStream)
    assert.equal(avatarImage.dict.get(PDFName.of('Subtype')), PDFName.of('Image'))
    const index = JSON.parse(await readFile(join(dirname(pdf.archivePath), 'pdf-images', basename(pdf.archivePath, '.pdf') + '.json'), 'utf8'))
    assert.equal(index.pdf, basename(pdf.archivePath))
    const avatars = index.images.filter(entry => entry.files.includes('imgPool/compaction/default-avatar.jpg'))
    assert.ok(new Set(avatars.map(entry => entry.batch)).size >= 2, '两个打印批次都应能查到默认头像')
    assert.deepEqual([...new Set(avatars.map(entry => entry.object))], [objects.get(PDFName.of(draws[0][1])).objectNumber])
    assert.ok(index.images.some(entry => entry.files.some(name => name.endsWith('.png'))), '浏览器重编码后的 PNG 也能关联文件名')
    assert.ok(!bytes.includes(Buffer.from('archive-image:')), '排版标记不进入成品')
    assert.match(content, /\s23 Tf\b/, '昵称为 23 px')
    assert.match(content, /\s26 Tf\b/, '正文为 26 px')
    assert.match(content, /\s18 Tf\b/, '日期为 18 px')
    // #f8f8f8 对应三个 248/255 分量。矩形从纸张左边缘开始，覆盖全部 642 px。
    assert.match(pageCommands(quoted), /(?:0?\.972\d*\s+){3}rg\s+0 \d+ 642 \d+ re\b/, '转发背景通栏且为中性浅灰')
    const y = assertFolio(short, 1, 81)
    assert.equal(cornerCount(short), 4, '单页微博四角均为圆角')
    const baseline = / 17 Tf\s+1 0 0 -1 27 ([\d.]+) Tm/.exec(content)
    assert.ok(baseline, '找到转发数字所在行')
    const statsY = short.getHeight() - (20 + Number(baseline[1])) * 72 / 96
    assert.ok(Math.abs(statsY - y) < 1, '页码与互动栏基线对齐')
    assertFolio(pages.at(-1), 81, 81)
    assert.ok(Math.abs(short.getWidth() - 642 * 72 / 96) < 1)
    assert.ok(pages.every(page => Math.abs(page.getWidth() - short.getWidth()) < 1))
    assert.ok(pages.every(hasTextLayer), '合并后各页应保留文字映射')
    assert.ok(markdown.getHeight() > short.getHeight() + 60)
    assert.ok(quoted.getHeight() > short.getHeight() + 100)
    const [single, pair, triple, replies] = pages.slice(3, 7).map(page => page.getHeight())
    assert.ok(single > short.getHeight() + 400, '一张方图占满正文宽度')
    assert.ok(pair > short.getHeight() + 100 && pair < single, '两张方图并排等高')
    assert.ok(triple > single + 100 && triple < single + 300, '三张方图首张通栏，其余两张并排')
    assert.ok(replies > triple, '转发链中两张原图均跟随文字完整展开')
    const [below, equal, above, linkedEqual, linkedAbove, unknown, avatar] = pages.slice(7, 14).map(page => page.getHeight())
    assert.ok(equal >= below && equal - below < 12, '100×199 与 100×200 均为普通图')
    assert.ok(above > equal + 1100, '原博中 100×201 的长图使内外两组配图都变成单列')
    assert.ok(linkedAbove > linkedEqual + 600, '转发链长图也会让同条微博的图集切换为单列')
    assert.ok(unknown > single + 400, '尺寸未知时使用单列')
    assert.ok(Math.abs(avatar - pair) < 5, '头像和行内小图不参与判断')
    assert.ok(pages.at(-1).getHeight() > short.getHeight())
    assert.ok(progress.some(item => item.stage === 'pdf' && item.pdfTotal === 81))
    assert.partialDeepStrictEqual(progress.at(-1), {
      stage: 'complete', pdfProcessed: 81, pdfTotal: 81, reusedPdfs: 0, reusedVolumes: 0,
    })

    const stamp = new Date('2020-01-01T00:00:00Z')
    const outputs = [pdf.archivePath, join(book.archivePath, 'index.html')]
    for (const path of outputs) await utimes(path, stamp, stamp)
    progress.length = published.length = 0
    const replay = await renderHtml(options)
    assert.deepEqual(replay, files)
    assert.deepEqual(published.sort(), ['42-1', '42-1-pdf'])
    assert.partialDeepStrictEqual(progress.at(-1), { stage: 'complete', reusedVolumes: 1, reusedPdfs: 1 })
    for (const path of outputs) assert.equal((await stat(path)).mtimeMs, stamp.getTime())
    assert.deepEqual(requests.toSorted(), expectedRequests)
  })

  await t.test('从新到旧时 PDF 正文、卷号、日期书签保持同序，卷名仍标最早到最晚日期', { skip }, async () => {
    const files = await renderHtml({
      jobId: 'pdf-desc',
      config: { ...config, exportHtml: false, postAtOrderBy: 'desc', pdfVolumePostCount: 2,
        outputStartAtMs: (start + day + 78) * 1000 },
    })
    assert.deepEqual(files.map(file => file.filename), [
      '合成账号(42)-微博整理-第001卷(共002卷)-2条-(2025-01-02~2025-01-03)_推荐使用多看阅读打开.pdf',
      '合成账号(42)-微博整理-第002卷(共002卷)-1条-(2025-01-02~2025-01-02)_推荐使用多看阅读打开.pdf',
    ])
    const pdf = await PDFDocument.load(await readFile(files[0].archivePath))
    const [latest, previous] = bodyPagesAfterCover(pdf)
    assertFolio(latest, 1, 2)
    assertFolio(previous, 2, 2)
    const next = await PDFDocument.load(await readFile(files[1].archivePath))
    assertFolio(bodyPagesAfterCover(next)[0], 1, 1)
    assert.ok(latest.getHeight() > previous.getHeight(), '第三天的多行正文应排在第二天的短微博之前')
    const month = pdf.catalog.lookup(PDFName.of('Outlines')).lookup(PDFName.of('First')).lookup(PDFName.of('First'))
    const first = month.lookup(PDFName.of('First'))
    const second = first.lookup(PDFName.of('Next'))
    for (const [bookmark, label, page] of [[first, '03日', latest], [second, '02日', previous]]) {
      assert.equal(bookmark.lookup(PDFName.of('Title')).decodeText(), label)
      assert.equal(bookmark.lookup(PDFName.of('Dest')).get(0), page.ref)
    }
  })

  await t.test('仅导 PDF 跳过 HTML 阅读目录，断点复用后卷名更新总数', { skip }, async t => {
    const { default: View } = require('../../dist/view/base.js')
    t.mock.method(View, 'renderIndex', () => assert.fail('PDF 不生成 HTML 目录'))
    const progress = []
    const names = []
    const options = {
      jobId: 'pdf-only', config: { ...config, exportHtml: false, pdfVolumePostCount: 1, outputEndAtMs: (start + day - 1) * 1000 },
      onProgress: event => progress.push(event),
      onPdfNamesReady: async files => {
        for (const file of files) {
          assert.equal(basename(file.archivePath), file.filename)
          assert.ok((await stat(file.archivePath)).isFile())
        }
        names.push(files.map(file => file.filename))
      },
    }
    const files = await renderHtml(options)
    assert.deepEqual(files.map(file => file.id), ['42-1-pdf', '42-2-pdf'])
    assert.deepEqual(names, [[
      '合成账号(42)-微博整理-第001卷(共002卷)-1条-(2025-01-01~2025-01-01)_推荐使用多看阅读打开.pdf',
      '合成账号(42)-微博整理-第002卷(共002卷)-1条-(2025-01-01~2025-01-01)_推荐使用多看阅读打开.pdf',
    ]])
    assert.deepEqual(await renderHtml(options), files)
    assert.deepEqual(names[0], names[1])
    assert.ok(progress.every(p => p.stage !== 'packing' && !p.volumes && !p.completedVolumes && !p.reusedVolumes))
    assert.partialDeepStrictEqual(progress.at(-1), { pages: 0, stage: 'complete', pdfVolumes: 2, reusedPdfs: 2 })
    const saved = await readdir(dirname(files[0].archivePath))
    assert.equal(saved.filter(name => name.endsWith('.pdf')).length, 2)
    assert.ok(saved.every(name => name === 'pdf-images' || /\.(pdf|jsonl)$/.test(name)))
    assert.deepEqual(saved.filter(name => name.endsWith('.pdf')).sort(), names[0])
    assert.equal((await readdir(join(dirname(files[0].archivePath), 'pdf-images'))).length, 2)
  })

  await t.test('PDF 预估使用实际打印批次，自动压缩和原图即使同名也不会混用', { skip }, async t => {
    const author = { ...user, id: '82' }
    const url = 'https://wx1.sinaimg.cn/large/size-estimate.jpg'
    const filename = createHash('md5').update(url).digest('hex') + '.jpg'
    const original = await sharp({ create: {
      width: 3600, height: 600, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 45 },
    } }).jpeg({ quality: 98 }).toBuffer()
    assert.ok(original.length > 300_000)
    const fetch = t.mock.method(globalThis, 'fetch', async () =>
      new Response(original, { headers: { 'content-type': 'image/jpeg' } }))
    await knex('total_user').insert({ account_uid: author.id, raw_json: JSON.stringify(author) })
    await knex('total_mblog').insert({
      id: '820', account_uid: author.id, post_publish_at: start,
      raw_json: JSON.stringify({ id: '820', user: author, created_timestamp_at: start,
        text: '同名 JPEG', pics: [{ pid: 'estimate', large: { url } }] }),
    })
    const { htmlOutputPath, imgCachePath } = require('../../dist/config/path.js').default
    const estimates = {}
    const compressed = join(imgCachePath, 'compaction', filename)
    for (const variant of ['auto', 'raw', 'cached']) {
      const mode = variant === 'raw' ? 'raw' : 'auto'
      const jobId = 'pdf-size-' + variant
      const before = variant === 'cached' ? (await stat(compressed)).mtimeMs : undefined
      const [pdf] = await renderHtml({
        jobId, config: { ...config, configList: [{ uid: author.id }], imageQuilty: mode, exportHtml: false },
        onProgress({ pdfPart }) {
          if (!pdfPart?.posts || pdfPart.writing) return
          const batch = join(htmlOutputPath, jobId, '.pending', '82-batch-1.pdf')
          assert.equal(pdfPart.estimatedBytes, statSync(batch).size)
          estimates[variant] = pdfPart.estimatedBytes
        },
      })
      const index = JSON.parse(await readFile(join(dirname(pdf.archivePath), 'pdf-images', basename(pdf.archivePath, '.pdf') + '.json'), 'utf8'))
      const selected = mode === 'auto' ? 'imgPool/compaction/' + filename : 'imgPool/' + filename
      assert.ok(index.images.some(entry => entry.files.includes(selected)))
      if (variant === 'cached') assert.equal((await stat(compressed)).mtimeMs, before)
    }
    assert.equal(fetch.mock.callCount(), 1)
    assert.equal((await stat(join(imgCachePath, filename))).size, original.length)
    assert.ok((await stat(compressed)).size < original.length)
    assert.ok(estimates.auto < estimates.raw)
    assert.ok(estimates.cached < estimates.raw)
  })

  await t.test('超长单条微博允许跨页，续页仍有文字层', { skip }, async () => {
    const files = await renderHtml({
      jobId: 'pdf-long',
      config: { ...config, outputStartAtMs: (start + 3 * day) * 1000, outputEndAtMs: (start + 4 * day) * 1000 },
    })
    const pdf = files.find(item => item.id === '42-1-pdf')
    const document = await PDFDocument.load(await readFile(pdf.archivePath))
    const pages = bodyPagesAfterCover(document)
    assert.ok(pages.length > 1)
    const positions = pages.map((page, index) => assertFolio(page, index + 1, pages.length))
    assert.equal(cornerCount(pages[0]), 2, '长微博首页只有上方圆角')
    assert.ok(pages.slice(1, -1).every(page => cornerCount(page) === 0), '中间的续页不重复画圆角')
    assert.equal(cornerCount(pages.at(-1)), 2, '长微博末页只有下方圆角')
    assert.ok(positions.slice(0, -1).every(y => y > 0 && y < 38 * 72 / 96), '续页前的页码位于预留区域内')
    assert.ok(positions.at(-1) > 38 * 72 / 96, '末页页码随互动栏出现在正文末尾')
    assert.ok(pages.every(page => page.getHeight() <= 18000 * 72 / 96 + 1))
    assert.ok(pages.every(hasTextLayer))
  })
})
