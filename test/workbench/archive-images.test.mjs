import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import test from 'node:test'
import { renderHtml } from '../../dist/workbench/html.js'
import { hasPdfBrowser, launchPdfBrowser } from '../../dist/workbench/system-browser.js'

const require = createRequire(import.meta.url)

function readZipEntries(zip) {
  const end = zip.length - 22
  assert.equal(zip.readUInt32LE(end), 0x06054b50)
  const count = zip.readUInt16LE(end + 10)
  let entry = zip.readUInt32LE(end + 16)
  const files = new Map()
  for (let index = 0; index < count; index++) {
    assert.equal(zip.readUInt32LE(entry), 0x02014b50)
    const method = zip.readUInt16LE(entry + 10)
    const compressedSize = zip.readUInt32LE(entry + 20)
    const nameLength = zip.readUInt16LE(entry + 28)
    const extraLength = zip.readUInt16LE(entry + 30)
    const commentLength = zip.readUInt16LE(entry + 32)
    const header = zip.readUInt32LE(entry + 42)
    const name = zip.toString('utf8', entry + 46, entry + 46 + nameLength)
    assert.equal(zip.readUInt32LE(header), 0x04034b50)
    const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28)
    const data = zip.subarray(start, start + compressedSize)
    assert.ok(method === 0 || method === 8)
    files.set(name, method === 8 ? inflateRawSync(data) : data)
    entry += 46 + nameLength + extraLength + commentLength
  }
  return files
}

function attribute(tag, name) {
  return new RegExp(`\\s${name}=["']([^"']*)["']`).exec(tag)?.[1]
}

test('the workbench ZIP bundles images and an avatar fallback for offline viewing', async t => {
  const temp = resolve('tmp')
  await mkdir(temp, { recursive: true })
  const dataDir = await mkdtemp(join(temp, 'stablog-archive-images-'))
  const previousDataDir = process.env.STABLOG_DSH_DATA_DIR
  process.env.STABLOG_DSH_DATA_DIR = dataDir
  let knex
  t.after(async () => {
    try {
      await knex?.destroy()
    } finally {
      if (previousDataDir === undefined) delete process.env.STABLOG_DSH_DATA_DIR
      else process.env.STABLOG_DSH_DATA_DIR = previousDataDir
      await rm(dataDir, { recursive: true, force: true })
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

  const avatarUrl = 'https://wx1.sinaimg.cn/large/stablog-avatar.png?size=180&fixture=valid'
  const emojiUrl = 'https://h5.sinaimg.cn/stablog-emoji.png'
  const responsiveUrl = 'https://wx1.sinaimg.cn/large/stablog-responsive.png'
  const pid = '4592edacgy1ijuhg25tzmj22dc35s1l0'
  const photoUrl = `https://wx2.sinaimg.cn/large/${pid}.jpg`
  const photoIcon = 'https://h5.sinaimg.cn/upload/2015/01/21/20/timeline_card_small_photo_default.png'
  const videoUrl = 'https://video.weibo.com/show?fid=1034:123'
  const missingUrl = 'https://wx1.sinaimg.cn/large/stablog-missing.png'
  const missingAvatarUrl = 'https://wx1.sinaimg.cn/large/stablog-missing-avatar.png'
  const defaultAvatarUrl = 'https://ss1.sinaimg.cn/orj480/default_avatar_male_180&690'
  const inlineImage = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  const image = await readFile(new URL('../../dist/public/image/kanshan.png', import.meta.url))
  const requests = []
  const referers = new Map()
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = String(input)
    requests.push(url)
    referers.set(url, new Headers(options.headers).get('referer'))
    if ([avatarUrl, emojiUrl, responsiveUrl, photoUrl, photoIcon].includes(url)) {
      return new Response(image, { headers: { 'content-type': 'image/png' } })
    }
    return new Response('', { status: 404 })
  })

  const user = { id: '42', screen_name: '合成账号', avatar_hd: avatarUrl }
  const missingAvatar = { ...user, avatar_hd: missingAvatarUrl }
  const defaultAvatar = { ...user, avatar_hd: defaultAvatarUrl }
  const timestamp = Date.parse('2025-01-01T00:00:00+08:00') / 1000
  const text = `<a href="${avatarUrl.replace('&', '&amp;')}">查看原图</a>
    <a target="_blank" data-pid="${pid}" href="${photoUrl}"><img class="icon-link" src="${photoIcon}">查看图片</a>
    文字地址 ${photoUrl}。
    <a target="_blank" href="${missingUrl}">失效图片</a>
    <a target="_blank" href="${videoUrl}">查看视频</a>
    <img class="fixture-emoji" alt="合成表情" data-src="//h5.sinaimg.cn/stablog-emoji.png">
    <img class="fixture-responsive" srcset="${responsiveUrl} 1x, ${responsiveUrl}?large 2x">
    <img src="${inlineImage}" alt="内联图片">
    <img src="${missingUrl}" alt="缺失配图">`
  await knex.transaction(async database => {
    await database('total_user').insert({ account_uid: user.id, raw_json: JSON.stringify(user) })
    await database('total_mblog').insert([user, user, missingAvatar, defaultAvatar].map((author, index) => {
      const id = `420${index}`
      return { id, account_uid: user.id, post_publish_at: timestamp, raw_json: JSON.stringify({
        id, mid: id, user: author, text: index === 0 ? text : '合成微博', created_timestamp_at: timestamp,
        pics: index === 0 ? [{ pid, large: { url: photoUrl } }] : [],
      }) }
    }))
  })

  const progress = []
  const options = {
    jobId: 'archive-images', onProgress: snapshot => progress.push(snapshot),
    config: { exportPdf: false, exportHtml: true, configList: [{ uid: user.id }], imageQuilty: 'auto', outputStartAtMs: 0,
      outputEndAtMs: (timestamp + 1) * 1000, postAtOrderBy: 'asc', volumeSplitBy: 'single' },
  }
  const artifacts = await renderHtml(options)
  assert.equal(progress[0].stage, 'preparing')
  assert.equal(progress[0].total, 0)
  const counts = progress.filter(item => item.stage === 'images')
  assert.ok(counts.every(item => item.total === 7))
  assert.deepEqual(counts.map(item => item.downloaded + item.cached + item.failed), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.ok(progress.some(item => item.stage === 'packing'))
  assert.deepEqual(progress.at(-1), {
    stage: 'complete', pages: 1, total: 7, downloaded: 5, cached: 0, failed: 2,
    completedVolumes: 1, volumes: 1, reusedVolumes: 0,
  })
  assert.equal(artifacts.length, 1)
  const files = readZipEntries(await readFile(artifacts[0].archivePath))
  const pages = [...files.keys()].filter(name => /^html\/\d{4}-\d{2}-\d{2}\.html$/.test(name))
  assert.equal(pages.length, 1)
  const [page] = pages
  const html = files.get(page).toString('utf8')
  const resolveAsset = reference => posix.normalize(posix.join(posix.dirname(page), reference))
  const imgTags = Array.from(html.matchAll(/<img\b[^>]*>/gi), match => match[0])
  const imgSources = imgTags.map(tag => attribute(tag, 'src'))
  assert.ok(!html.includes(inlineImage))
  const localSources = imgSources
  const converted = imgSources.find(source => source.includes('inline-'))
  assert.match(converted, /\.jpg$/)
  assert.equal(files.get(resolveAsset(converted)).readUInt16BE(), 0xffd8)
  for (const source of localSources) {
    assert.match(source ?? '', /^\.\.\/image\//)
    assert.ok(files.has(resolveAsset(source)), `ZIP entry is missing for ${source}`)
  }

  const emoji = imgTags.find(tag => attribute(tag, 'class') === 'fixture-emoji')
  assert.ok(emoji)
  assert.equal(attribute(emoji, 'alt'), '合成表情')
  assert.doesNotMatch(emoji, /data-src=/i)
  const emojiSource = attribute(emoji, 'src')
  assert.deepEqual(files.get(resolveAsset(emojiSource)), image)

  const responsive = imgTags.find(tag => attribute(tag, 'class') === 'fixture-responsive')
  assert.ok(responsive)
  assert.doesNotMatch(responsive, /srcset=/i)
  const responsiveSource = attribute(responsive, 'src')
  assert.deepEqual(files.get(resolveAsset(responsiveSource)), image)

  const fallback = '../image/default-avatar.jpg'
  assert.equal(localSources.filter(source => source === fallback).length, 2)
  assert.equal(files.get(resolveAsset(fallback)).readUInt16BE(), 0xffd8)
  assert.ok(![...files.keys()].some(filename => filename.endsWith('.gif')))
  const avatars = imgTags.filter(tag => attribute(tag, 'alt') === '').map(tag => attribute(tag, 'src')).filter(src => src !== fallback)
  assert.equal(avatars.length, 2)
  assert.equal(avatars[0], avatars[1])
  assert.deepEqual(files.get(resolveAsset(avatars[0])), image)
  assert.match(html, /class="archive-image-unavailable"[^>]*aria-label="缺失配图"[^>]*>\[图片不可用\]/)
  assert.doesNotMatch(html, /href="(?:https?:)?\/\/[^"]*\.sinaimg\.cn\//)
  assert.ok(html.includes(`<a target="_blank" href="${videoUrl}">查看视频</a>`))
  assert.ok(html.includes('<a>失效图片（图片不可用）</a>'))
  const photoAnchor = html.match(new RegExp(`<a [^>]*data-pid="${pid}"[^>]*>`))[0]
  const photo = attribute(photoAnchor, 'href')
  assert.match(photo, /^\.\.\/image\/[a-f0-9]{32}\.jpg$/)
  assert.deepEqual(files.get(resolveAsset(photo)), image)
  assert.equal(attribute(photoAnchor, 'target'), undefined)
  assert.ok(html.includes(`href="${avatars[0]}"`))
  assert.equal(referers.get(photoUrl), 'https://weibo.com/')
  assert.deepEqual(requests.toSorted(), [avatarUrl, emojiUrl, responsiveUrl, photoUrl, photoIcon, missingUrl, missingAvatarUrl].sort())
  // A text link, bare URL and regular post image share the same native popover.
  const triggers = [...html.matchAll(/<button [^>]*class="archive-photo-(?:link|thumb)"[^>]*>/g)].map(match => match[0])
  assert.equal(triggers.length, 4)
  const target = attribute(triggers.find(tag => tag.includes('archive-photo-thumb')), 'popovertarget')
  assert.equal(triggers.filter(tag => attribute(tag, 'popovertarget') === target).length, 3)
  assert.match(html, /<img class="icon-link" src="\.\.\/image\/[^"]+">查看图片<\/button>/)
  assert.ok(html.includes(`${photoUrl}</button>`))
  assert.ok(html.includes(`id="${target}" class="archive-photo" popover="auto"`))
  assert.ok(html.includes(`popovertarget="${target}" popovertargetaction="hide"`))
  assert.ok(html.includes(`src="${photo}" loading="lazy"`))
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)]
  assert.equal(scripts.length, 1)
  const viewer = (await readFile('dist/public/offline-viewer.js', 'utf8')).trim()
  assert.equal(scripts[0][1], viewer)
  const hash = createHash('sha256').update(viewer).digest('base64')
  assert.ok(html.includes(`script-src 'sha256-${hash}'; object-src 'none'; base-uri 'none'`))
  assert.doesNotMatch(html, /unsafe-inline|<script\s|\sonclick=/i)

  const stylesheetTags = Array.from(html.matchAll(/<link\b[^>]*>/gi), match => match[0])
    .filter(tag => attribute(tag, 'rel') === 'stylesheet')
  const stylesheets = stylesheetTags.map(tag => resolveAsset(attribute(tag, 'href')))
  assert.deepEqual(stylesheets.toSorted(), ['css/archive-preview.css', 'css/customer.css', 'css/image-viewer.css', 'css/markdown.css', 'css/normalize.css'])
  for (const name of [...stylesheets, 'index.html', 'css/catalog.css']) {
    assert.ok(files.has(name), `ZIP entry is missing for ${name}`)
  }
  assert.equal(files.has('html/index.html'), false)
  const catalog = files.get('index.html').toString('utf8')
  const day = page.slice(5, -5)
  assert.match(catalog, /href="\.\/css\/catalog\.css"/)
  assert.match(catalog, /<h1>合成账号 · 微博整理<\/h1>/)
  assert.ok(catalog.includes(`id="day-${day}" href="./html/${day}.html"`))
  assert.doesNotMatch(catalog, /<script\b|\sonclick=/i)
  assert.ok(html.includes(`href="../index.html#day-${day}"`))
  assert.ok(html.includes('name="viewport"'))

  await t.test('解压后离线看图，遮罩覆盖整个窗口，方向键切换图片，Esc 关闭', async t => {
    if (!await hasPdfBrowser()) return t.skip('未安装受支持的系统浏览器')
    const root = join(dataDir, 'reader')
    for (const folder of ['css', 'image', 'html']) await mkdir(join(root, folder), { recursive: true })
    for (const [name, data] of files) {
      if (/^(?:css|image|html)\/[\w.-]+$/.test(name)) await writeFile(join(root, name), data)
    }
    const browser = await launchPdfBrowser()
    t.after(() => browser.close())
    const reader = await browser.newPage({ offline: true, viewport: { width: 1440, height: 600 } })
    reader.setDefaultTimeout(5000)
    await reader.goto(pathToFileURL(join(root, page)).href)
    const nav = reader.locator('nav.footer-container')
    const bar = await nav.boundingBox()
    const readerWidth = await reader.evaluate(() => {
      const style = getComputedStyle(document.body)
      return document.body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    })
    assert.equal(bar.width, readerWidth)
    const widths = await nav.locator(':scope > *').evaluateAll(items => items.map(item => item.getBoundingClientRect().width))
    assert.equal(widths.length, 3)
    assert.ok(Math.max(...widths) - Math.min(...widths) < 1)
    await reader.locator('button.archive-photo-link').first().click()
    const dialog = reader.locator('#image-viewer')
    const picture = dialog.locator('#image-stage img')
    await picture.waitFor()
    assert.deepEqual(await dialog.boundingBox(), { x: 0, y: 0, width: 1440, height: 600 })
    assert.equal(await reader.locator('.archive-photo:popover-open').count(), 0)
    const first = await picture.getAttribute('src')
    await reader.keyboard.press('ArrowRight')
    await picture.waitFor()
    assert.equal(await picture.getAttribute('src'), photo)
    assert.notEqual(first, photo)
    await reader.keyboard.press('ArrowLeft')
    await picture.waitFor()
    assert.equal(await picture.getAttribute('src'), first)
    await reader.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  })

  await t.test('无图 HTML 与仅供 PDF 排版的页面保持禁用脚本', async () => {
    const { default: Generator } = require('../../dist/command/generate/base.js')
    const Weibo = require('../../dist/view/weibo.js').default
    const source = Weibo.render([{ id: '1', text: '正文', created_timestamp_at: 1735689600 }])
    const generator = new Generator()
    generator.workingDirectory = join(dataDir, 'without-viewer')
    generator.prepareResources(false)
    for (const exportHtml of [false, true]) {
      generator.imageQuilty = exportHtml ? 'none' : 'auto'
      const result = await generator.processContent(source, exportHtml)
      assert.ok(result.includes("script-src 'none'"))
      assert.doesNotMatch(result, /<script\b|image-viewer\.css/)
    }
  })

  await t.test('resuming skips completed ZIPs and a new export reuses cached images', async () => {
    const requestCount = requests.length
    await renderHtml(options)
    assert.equal(progress.at(-1).reusedVolumes, 1)
    assert.equal(progress.at(-1).total, 0)
    assert.equal(requests.length, requestCount)
    await renderHtml({ ...options, jobId: 'archive-images-warm' })
    assert.equal(progress.at(-1).cached, 5)
    assert.equal(progress.at(-1).downloaded, 0)
    assert.equal(progress.at(-1).failed, 2)
  })

  await t.test('image links and inline images share the same batch limit and cache', async t => {
    const { default: Generator, ImageConcurrency } = require('../../dist/command/generate/base.js')
    const generator = new Generator()
    generator.workingDirectory = join(dataDir, 'links')
    await mkdir(generator.htmlCacheImgPath, { recursive: true })
    let active = 0
    let peak = 0
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 20))
      active--
      return new Response(image, { headers: { 'content-type': 'image/png' } })
    })
    const urls = Array.from({ length: ImageConcurrency * 2 + 3 }, (_, i) => `https://wx2.sinaimg.cn/large/batch-${i}.png`)
    const links = urls.map(url => `<a target="_blank" href="${url}">查看图片</a>`).join('')
    const source = `<img src="${urls[0]}">` + links
    const first = await generator.processContent(source)
    assert.equal(first, await generator.processContent(source))
    assert.equal(first.match(/popover="auto"/g)?.length, urls.length)
    assert.doesNotMatch(first, /_blank|sinaimg\.cn/)
    assert.equal(fetch.mock.callCount(), urls.length)
    assert.ok(peak <= ImageConcurrency, `unexpected peak of ${peak} requests`)
  })

  await t.test('同名大图跨卷复用，首个地址过期时可用后续卷中的其他签名或域名', async t => {
    const { default: Generator } = require('../../dist/command/generate/base.js')
    const generator = new Generator()
    const expired = 'https://wx1.sinaimg.cn/large/alias.jpg?token=expired'
    const valid = 'https://wx2.sinaimg.cn/large/alias.jpg?token=valid'
    const pages = [`<img src="${expired}">`, `<a href="${valid}">查看图片</a><img src="${valid}">`]
    const queued = pages.map(content => {
      const images = new Map()
      assert.equal(generator.collectImages(content, images), 1)
      return images
    })
    const calls = []
    t.mock.method(globalThis, 'fetch', async url => {
      calls.push(String(url))
      return String(url) === valid ? new Response(image) : new Response('', { status: 403 })
    })
    const counts = []
    generator.onImages = snapshot => counts.push(snapshot)
    await generator.withImageDownloads(queued, async waitFor => {
      for (const [i, content] of pages.entries()) {
        await waitFor(i)
        generator.workingDirectory = join(dataDir, 'same-photo-' + i)
        generator.prepareResources(false)
        await generator.prepareVolumeImages(queued[i])
        const html = await generator.processContent(content)
        const file = createHash('md5').update(valid).digest('hex') + '.jpg'
        assert.ok(html.includes(`src="../image/${file}"`))
        assert.deepEqual(await readFile(join(generator.htmlCacheImgPath, file)), image)
      }
    })
    assert.deepEqual(calls, [expired, valid])
    assert.deepEqual(counts, [{ total: 1, downloaded: 1, cached: 0, failed: 0 }])
  })

  await t.test('同名头像按裁切路径独立回退，静态图标和外站图片不与配图合并', async t => {
    const { default: Generator } = require('../../dist/command/generate/base.js')
    const generator = new Generator()
    generator.workingDirectory = join(dataDir, 'avatar-crops')
    generator.prepareResources(false)
    const avatar = n => `https://tvax2.sinaimg.cn/crop.0.0.628.628.${n}/identical.jpg`
    const urls = [avatar(180), avatar(50), 'https://wx1.sinaimg.cn/large/identical.jpg',
      'https://h5.sinaimg.cn/upload/identical.jpg', 'https://example.com/identical.jpg']
    const calls = []
    t.mock.method(globalThis, 'fetch', async url => {
      calls.push(String(url))
      return String(url) === avatar(1024) ? new Response('', { status: 404 }) : new Response(image)
    })
    const html = await generator.processContent(
      `<img src="${avatar(1024)}" data-avatar-large="${avatar(180)}" data-archive-avatar="true">` +
      urls.slice(1).map(url => `<img src="${url}">`).join(''))
    assert.deepEqual(calls.toSorted(), [...urls, avatar(1024)].sort())
    assert.deepEqual([...html.matchAll(/<img\b[^>]*>/g)].map(tag => attribute(tag[0], 'src')),
      urls.map(url => '../image/' + createHash('md5').update(url).digest('hex') + '.jpg'))
  })

  await t.test('跨日期遵守图片并发上限，首批只要空出一个位置就开始下一张', async t => {
    const { default: Generator, ImageConcurrency } = require('../../dist/command/generate/base.js')
    assert.ok(Number.isSafeInteger(ImageConcurrency) && ImageConcurrency > 0)
    const generator = new Generator()
    generator.workingDirectory = join(dataDir, 'queue')
    await mkdir(generator.htmlCacheImgPath, { recursive: true })
    const queue = new Map()
    const total = ImageConcurrency * 2 + 2
    for (let i = 0; i < total; i++) {
      const photo = `<img src="https://wx1.sinaimg.cn/large/queue-${i}.png">`
      generator.collectImages(photo + photo, queue)
    }
    assert.equal(queue.size, total)
    const firstBatch = Promise.withResolvers()
    const releaseRest = Promise.withResolvers()
    const nextRequest = Promise.withResolvers()
    let active = 0
    let peak = 0
    let started = 0
    t.mock.method(globalThis, 'fetch', async () => {
      const order = ++started
      peak = Math.max(peak, ++active)
      if (order === ImageConcurrency) firstBatch.resolve()
      if (order === ImageConcurrency + 1) nextRequest.resolve(active)
      if (order === 1) await firstBatch.promise
      else if (order <= ImageConcurrency) await releaseRest.promise
      active--
      return new Response(image, { headers: { 'content-type': 'image/png' } })
    })
    const done = generator.prepareVolumeImages(queue)
    const guard = setTimeout(() => nextRequest.reject(new Error('慢请求阻塞了队列')), 5000)
    try {
      assert.equal(await nextRequest.promise, ImageConcurrency)
    } finally {
      clearTimeout(guard)
      firstBatch.resolve()
      releaseRest.resolve()
      await done
    }
    assert.equal(peak, ImageConcurrency)
    assert.equal(started, total)
  })

  await t.test('Beijing midnight separates archive days, titles, navigation and volumes on a US host', async t => {
    const originalZone = process.env.TZ
    process.env.TZ = 'America/New_York'
    t.after(() => {
      if (originalZone === undefined) delete process.env.TZ
      else process.env.TZ = originalZone
    })
    const previous = { id: '4199', user, text: '跨年前一秒', created_timestamp_at: timestamp - 1 }
    await knex('total_mblog').insert({
      id: previous.id, account_uid: user.id, post_publish_at: timestamp - 1, raw_json: JSON.stringify(previous),
    })
    const config = {
      exportPdf: false, exportHtml: true, configList: [{ uid: user.id }], imageQuilty: 'none', postAtOrderBy: 'asc',
      outputStartAtMs: (timestamp - 1) * 1000, outputEndAtMs: timestamp * 1000, volumeSplitBy: 'single',
    }
    const [archive] = await renderHtml({ jobId: 'midnight', config, onProgress: options.onProgress })
    assert.equal(progress.at(-1).total, 0)
    progress.length = 0
    await renderHtml({ jobId: 'two-volumes', config: { ...config, volumeSplitBy: 'year', imageQuilty: 'auto' },
      onProgress: options.onProgress })
    assert.deepEqual(progress.at(-1), {
      stage: 'complete', pages: 2, total: 7, downloaded: 0, cached: 5, failed: 2,
      completedVolumes: 2, volumes: 2, reusedVolumes: 0,
    })
    assert.ok(progress.filter(item => item.stage === 'images').every(item => item.total === 7))
    assert.equal(archive.filename, '合成账号(42)-微博整理-HTML-第001卷(共001卷)-5条-(2024-12-31~2025-01-01).zip')
    const days = readZipEntries(await readFile(archive.archivePath))
    const before = days.get('html/2024-12-31.html').toString('utf8')
    const after = days.get('html/2025-01-01.html').toString('utf8')
    assert.ok(before.includes('href="./2025-01-01.html">下一页'))
    assert.ok(after.includes('href="./2024-12-31.html">上一页'))
    assert.ok(after.includes('<title>2025-01-01</title>'))
    assert.ok(after.includes('<span class="time">2025-01-01</span>'))
    assert.doesNotMatch(after, /<img\b|popovertarget=|href="(?:https?:)?\/\/[^"]*\.sinaimg\.cn\//)
    assert.ok(after.includes('查看图片（未导出图片）'))
    assert.ok(after.includes(`href="${videoUrl}"`))
    assert.equal(before.includes('跨年前一秒'), true)
    assert.equal(after.includes('跨年前一秒'), false)
    const volumes = await renderHtml({ jobId: 'midnight-by-year', config: { ...config, volumeSplitBy: 'year' } })
    assert.deepEqual(volumes.map(item => item.filename), [
      '合成账号(42)-微博整理-HTML-第001卷(共002卷)-1条-(2024-12-31~2024-12-31).zip',
      '合成账号(42)-微博整理-HTML-第002卷(共002卷)-4条-(2025-01-01~2025-01-01).zip',
    ])
    const descending = { ...config, postAtOrderBy: 'desc', exportMarkdown: true }
    const mixed = await renderHtml({ jobId: 'midnight-desc', config: descending })
    const html = mixed.find(item => item.filename.endsWith('.zip'))
    assert.equal(html.filename, archive.filename)
    const reversed = readZipEntries(await readFile(html.archivePath))
    assert.match(reversed.get('index.html').toString(), /2024-12-31 至 2025-01-01[\s\S]*#year-2025[\s\S]*#year-2024/)
    assert.ok(reversed.get('html/2025-01-01.html').includes('href="./2024-12-31.html">下一页'))
    assert.ok(reversed.get('html/2024-12-31.html').includes('href="./2025-01-01.html">上一页'))
    const markdown = await readFile(mixed.find(item => item.filename.endsWith('.md')).archivePath, 'utf8')
    assert.match(markdown, /^# 合成账号（42）\n\n2024-12-31 至 2025-01-01 · 共 5 条微博\n\n## /)
    assert.match(markdown, /## 2025-01-01 00:00[\s\S]*## 2024-12-31 23:59\s+跨年前一秒/)
    assert.doesNotMatch(markdown, /sinaimg|video\.weibo|<img|data:image/)
    const beforeText = requests.length
    const textFiles = await renderHtml({ jobId: 'plain-text', onProgress: options.onProgress,
      config: { ...descending, exportHtml: false, volumeSplitBy: 'year', imageQuilty: 'auto' } })
    assert.equal(requests.length, beforeText)
    assert.deepEqual(textFiles.map(item => item.filename), [
      '合成账号(42)-微博整理-纯文本-第001卷(共002卷)-4条-(2025-01-01~2025-01-01).md',
      '合成账号(42)-微博整理-纯文本-第002卷(共002卷)-1条-(2024-12-31~2024-12-31).md',
    ])
    assert.partialDeepStrictEqual(progress.at(-1), { stage: 'complete', pages: 0, total: 0, markdownProcessed: 5, markdownVolumes: 2 })
  })

  await t.test('按年时仍限制每卷条数，超限的单日按阅读顺序拆分，每卷可从根目录独立阅读', async () => {
    const config = {
      ...options.config, imageQuilty: 'none', outputStartAtMs: timestamp * 1000,
      volumeSplitBy: 'year', volumeSplitCount: 3, postAtOrderBy: 'desc',
    }
    const parts = await renderHtml({ jobId: 'split-day', config })
    assert.deepEqual(parts.map(item => item.filename), [
      '合成账号(42)-微博整理-HTML-第001卷(共002卷)-3条-(2025-01-01~2025-01-01).zip',
      '合成账号(42)-微博整理-HTML-第002卷(共002卷)-1条-(2025-01-01~2025-01-01).zip',
    ])
    const ids = []
    for (const [index, part] of parts.entries()) {
      const files = readZipEntries(await readFile(part.archivePath))
      const catalog = files.get('index.html').toString('utf8')
      const page = files.get('html/2025-01-01.html').toString('utf8')
      assert.ok(catalog.includes(`<h1>合成账号 · 微博整理 · 第00${index + 1}卷</h1>`))
      assert.ok(catalog.includes(`<strong>${index ? 1 : 3}</strong>条<br/>微博`))
      assert.ok(catalog.includes('id="day-2025-01-01" href="./html/2025-01-01.html"'))
      assert.ok(page.includes('href="../index.html#day-2025-01-01"'))
      assert.doesNotMatch(page, /href="\.\/\d{4}-\d{2}-\d{2}\.html"/)
      ids.push([...page.matchAll(/data-post-id="(\d+)"/g)].map(match => match[1]))
    }
    assert.deepEqual(ids, [['4203', '4202', '4201'], ['4200']])
  })

  await t.test('HTML 每卷设为 10000 条时，5001 条微博可以在同一卷中完整阅读', async () => {
    const author = { id: '86', screen_name: '合成账号' }
    await knex('total_user').insert({ account_uid: author.id, raw_json: JSON.stringify(author) })
    const rows = Array.from({ length: 5001 }, (_, i) => {
      const id = String(860000 + i)
      return { id, account_uid: author.id, post_publish_at: timestamp,
        raw_json: JSON.stringify({ id, mid: id, user: author, created_timestamp_at: timestamp, text: '合成微博' }) }
    })
    await knex.batchInsert('total_mblog', rows, 200)
    const config = { ...options.config, configList: [{ uid: author.id }], imageQuilty: 'none', volumeSplitCount: 10000 }
    const parts = await renderHtml({ jobId: 'large-html-volume', config })
    assert.equal(parts.length, 1)
    assert.match(parts[0].filename, /-5001条-/)
    const page = readZipEntries(await readFile(parts[0].archivePath)).get('html/2025-01-01.html').toString()
    const ids = new Set([...page.matchAll(/data-post-id="(\d+)"/g)].map(match => match[1]))
    assert.deepEqual(ids, new Set(rows.map(row => row.id)))
  })

  await t.test('整组 PDF 指纹包含本账号各卷，后一卷变化不会影响前一卷 ZIP 的复用', async () => {
    const { GenerateCustomer } = require('../../dist/command/generate/customer.js')
    const author = { id: '85', screen_name: '山/海' }
    await knex('total_user').insert({ account_uid: author.id, raw_json: JSON.stringify(author) })
    const record = (id, text) => ({ id, account_uid: author.id, post_publish_at: timestamp,
      raw_json: JSON.stringify({ id, user: author, created_timestamp_at: timestamp, text }) })
    await knex('total_mblog').insert([record('8501', '山'), record('8502', '海')])
    const plan = async () => {
      const volumes = []
      await new GenerateCustomer().execute({
        config: { ...options.config, configList: [{ uid: author.id }], volumeSplitBy: 'single', volumeSplitCount: 1 },
        async prepareVolume(volume) { volumes.push(volume) },
        async writeVolume(volume) { assert.deepEqual(volume, volumes[volume.number - 1]) },
      })
      return volumes
    }
    const before = await plan()
    assert.deepEqual(before.map(v => v.lastVolume), [false, true])
    const group = createHash('sha256').update(before.map(v => v.fingerprint).join('')).digest('hex')
    for (const volume of before) {
      assert.partialDeepStrictEqual(volume, { authorName: '山/海', firstDay: '2025-01-01', lastDay: '2025-01-01', groupFingerprint: group })
      assert.match(volume.title, /^山／海\(85\)-微博整理-/)
    }
    await knex('total_mblog').where('id', '8502').update({ raw_json: record('8502', '湖').raw_json })
    const after = await plan()
    assert.equal(after[0].fingerprint, before[0].fingerprint)
    assert.notEqual(after[1].fingerprint, before[1].fingerprint)
    assert.notEqual(after[0].groupFingerprint, group)
  })

  await t.test('当前卷导出时持续下载后续卷，重复地址只计一次，下载结果仅复制到引用它的卷', { timeout: 15000 }, async t => {
    const author = { id: '76', screen_name: '连续下载', avatar_hd: 'https://wx1.sinaimg.cn/large/shared.png' }
    const url = i => `https://wx1.sinaimg.cn/large/volume-${i}.png`
    await knex('total_user').insert({ account_uid: author.id, raw_json: JSON.stringify(author) })
    await knex('total_mblog').insert([1, 2, 3].map(i => ({
      id: '76' + i, account_uid: author.id, post_publish_at: timestamp + i,
      raw_json: JSON.stringify({ id: '76' + i, user: author, created_timestamp_at: timestamp + i, text: `图${i}<img src="${url(i)}">` }),
    })))
    const packing = Promise.withResolvers()
    const started = []
    t.mock.method(globalThis, 'fetch', async input => {
      started.push(String(input))
      if (String(input) !== url(1) && String(input) !== author.avatar_hd) await packing.promise
      return new Response(image, { headers: { 'content-type': 'image/png' } })
    })
    const snapshots = []
    const volumes = await renderHtml({
      config: { ...options.config, configList: [{ uid: author.id }], outputEndAtMs: (timestamp + 3) * 1000, volumeSplitCount: 1 },
      jobId: 'continuous-images',
      onProgress(snapshot) {
        snapshots.push(snapshot)
        if (snapshot.stage === 'packing') packing.resolve()
      },
      async onVolumePublished(artifact) {
        if (artifact.id !== '76-1') return
        // 模拟首卷保存较慢，后两卷的图片应该在此期间完成。
        for (let i = 0; i < 200 && snapshots.at(-1).downloaded < 4; i++) await new Promise(resolve => setTimeout(resolve, 10))
        assert.partialDeepStrictEqual(snapshots.at(-1), { stage: 'packing', total: 4, downloaded: 4, completedVolumes: 0 })
      },
    })
    assert.equal(snapshots.find(s => s.stage === 'packing').downloaded, 2)
    assert.deepEqual(started.sort(), [author.avatar_hd, url(1), url(2), url(3)].sort())
    assert.equal(volumes.length, 3)
    for (const [index, part] of volumes.entries()) {
      const files = readZipEntries(await readFile(part.archivePath))
      const images = [...files.keys()].filter(name => /^image\/.*\.png$/.test(name))
      assert.deepEqual(images.sort(), [author.avatar_hd, url(index + 1)].map(src => 'image/' + createHash('md5').update(src).digest('hex') + '.png').sort())
    }
  })

  await t.test('打包出错会取消仍在进行的后续卷图片请求', async t => {
    const { default: Generator } = require('../../dist/command/generate/base.js')
    const generator = new Generator()
    const queues = [new Map(), new Map()]
    generator.collectImages('<img src="https://wx1.sinaimg.cn/large/cancel-next-volume.png">', queues[1])
    const started = Promise.withResolvers()
    const aborted = Promise.withResolvers()
    t.mock.method(globalThis, 'fetch', async (input, { signal }) => {
      started.resolve()
      await new Promise((_, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason) }, { once: true }))
    })
    await assert.rejects(generator.withImageDownloads(queues, async waitFor => {
      await waitFor(0)
      await started.promise
      throw new Error('打包中断')
    }), /打包中断/)
    await aborted.promise
  })

  await t.test('导出下载图片期间允许同一账号继续入库，当前卷仍使用已读取的微博', async t => {
    const account = { id: '77', screen_name: '并行备份', avatar_hd: 'https://wx1.sinaimg.cn/large/concurrent.png' }
    const add = (id, text) => knex('total_mblog').insert({
      id, account_uid: account.id, post_publish_at: timestamp,
      raw_json: JSON.stringify({ id, mid: id, user: account, created_timestamp_at: timestamp, text }),
    })
    await knex('total_user').insert({ account_uid: account.id, raw_json: JSON.stringify(account) })
    await add('7701', '首条微博')
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      await add('7702', '下载图片时抓到的新微博')
      return new Response(image, { headers: { 'content-type': 'image/png' } })
    })
    const config = { ...options.config, configList: [{ uid: account.id }] }
    async function exportedPage(jobId) {
      const [volume] = await renderHtml({ config, jobId })
      return readZipEntries(await readFile(volume.archivePath)).get('html/2025-01-01.html').toString('utf8')
    }
    const first = await exportedPage('before-insert')
    assert.match(first, /首条微博/)
    assert.doesNotMatch(first, /新微博/)
    assert.match(await exportedPage('after-insert'), /下载图片时抓到的新微博/)
    assert.equal(fetch.mock.callCount(), 1)
  })
})
