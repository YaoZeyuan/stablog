import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { parse } from 'parse5'
import { renderHtml } from '../../dist/workbench/html.js'
import { startWorkbench } from '../../dist/workbench/server.js'

function collect(node, tagName) {
  return [
    ...(node.tagName === tagName ? [Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]))] : []),
    ...(node.childNodes ?? []).flatMap(child => collect(child, tagName)),
  ]
}

function deferredCards(page) {
  const html = page.childNodes.find(node => node.tagName === 'html')
  const body = html.childNodes.find(node => node.tagName === 'body')
  const container = body.childNodes.find(node => node.tagName === 'div')
  assert.ok(container.attrs.some(attr => attr.name === 'class' && attr.value === 'container'))
  assert.deepEqual(container.childNodes.map(node => node.tagName), ['template'])
  assert.equal(collect(page, 'img').length, 0, '可见卡片挂载前不应加载整页图片')
  return container.childNodes[0].content
}

const localImage = /^\/archive-images\/[a-f0-9]{64}$/

test('不同账号的原图和表情标签均使用内置图片，预览和两个 HTML 阅读目录只下载普通配图', async t => {
  const tmp = resolve('tmp')
  await mkdir(tmp, { recursive: true })
  const dataDir = await mkdtemp(join(tmp, 'stablog-preview-'))
  const token = 'a'.repeat(64)
  const service = await startWorkbench(dataDir, token)
  t.after(async () => {
    await service.close()
    await rm(dataDir, { recursive: true, force: true })
  })

  const db = new Database(join(dataDir, 'stablog.sqlite'))
  const user = { id: '42', screen_name: '合成账号', avatar_hd: 'https://ss1.sinaimg.cn/orj480/default_avatar_male_180&690' }
  const other = { ...user, id: '43', screen_name: '另一账号' }
  const image = 'https://wx1.sinaimg.cn/large/fixture.png?key=x&token=synthetic'
  const emotion = 'https://face.t.sinajs.cn/t4/appstyle/expression/ext/normal/65/201810_ybnew_mobile.png'
  const timestamp = Date.parse('2025-01-01T00:00:00+08:00') / 1000
  try {
    const insertUser = db.prepare('INSERT INTO total_user (account_uid, raw_json) VALUES (?, ?)')
    const insertPost = db.prepare('INSERT INTO total_mblog (id, account_uid, post_publish_at, raw_json) VALUES (?, ?, ?, ?)')
    for (const post of [{
      id: '4201', user, pics: [{ large: { url: image } }],
      text: `<a href="https://example.test/link">合成微博</a><script>window.fixture = 1</script>
        <a href="${image.replace('&', '&amp;')}">查看原图</a>
        <img alt="[允悲]" title="[允悲]" src="${emotion.replace('https:', '')}">`,
    }, { id: '4301', user: other, text: '[yunbei][允悲][手套][未知表情_12345]' }]) {
      insertUser.run(post.user.id, JSON.stringify(post.user))
      insertPost.run(post.id, post.user.id, timestamp, JSON.stringify({ ...post, mid: post.id, created_timestamp_at: timestamp }))
    }
  } finally { db.close() }

  const bytes = await readFile(new URL('../../dist/public/image/kanshan.png', import.meta.url))
  const realFetch = globalThis.fetch
  const imageRequests = []
  t.mock.method(globalThis, 'fetch', (source, init) => {
    const target = new URL(source)
    if (target.hostname === '127.0.0.1') return realFetch(source, init)
    imageRequests.push(target.href)
    const headers = new Headers(init.headers)
    assert.equal(headers.get('referer'), 'https://weibo.com/')
    assert.equal(headers.has('cookie'), false)
    return Promise.resolve(new Response(bytes, { headers: { 'Content-Type': 'image/png' } }))
  })
  const base = `http://127.0.0.1:${service.port}`
  const previewUrl = base + '/api/archives/42/preview'
  assert.equal((await fetch(previewUrl)).status, 403)
  const response = await fetch(previewUrl, { headers: { 'x-stablog-session': token } })
  assert.equal(response.status, 200)
  const { html, total } = await response.json()
  assert.equal(total, 1)
  assert.match(html, /class="mblog-container"/)
  assert.ok(html.includes('<span class="time">2025-01-01</span>'))
  assert.match(html, /合成微博/)
  assert.doesNotMatch(html, /<script|sina(?:img|js)\.cn/)
  assert.equal(imageRequests.length, 0)

  const page = parse(html)
  const cards = deferredCards(page)
  assert.ok(cards.childNodes[0].attrs.some(attr => attr.name === 'data-post-id' && attr.value === '4201'))
  assert.ok(collect(cards, 'a').some(link => link.href === 'https://example.test/link'
    && link.target === '_blank' && link.rel === 'noopener noreferrer'))
  const css = collect(page, 'link').map(link => link.href)
  assert.ok(css.includes('/css/customer.css'))
  assert.equal(css.at(-1), '/css/archive-preview.css')
  assert.equal(collect(page, 'body')[0].id, 'archive-preview')
  for (const path of [...css, '/font/iconfont.ttf', '/image/sprite.svg']) {
    assert.equal((await fetch(base + path)).status, 200)
  }
  const sources = collect(cards, 'img').filter(img => img.class !== 'wb-emoticon').map(img => img.src)
  assert.equal(sources.length, 2)
  assert.ok(sources.every(path => localImage.test(path)))
  assert.ok(collect(cards, 'a').some(link => link.href === sources[1] && !link.target))
  assert.ok(collect(cards, 'img').some(img => img.src === sources[0] && img.tabindex === '0'))
  const refresh = await fetch(previewUrl + '?ids=4201', { headers: { 'x-stablog-session': token } })
  const refreshed = parse((await refresh.json()).html)
  assert.equal(collect(refreshed, 'template').length, 0, '按 ID 补全时直接返回可替换的卡片')
  assert.deepEqual(collect(refreshed, 'img'), collect(cards, 'img'))
  const avatarResponse = await fetch(base + sources[0])
  assert.equal(avatarResponse.headers.get('content-type'), 'image/gif')
  assert.equal(imageRequests.length, 0)

  const second = await fetch(base + '/api/archives/43/preview', { headers: { 'x-stablog-session': token } })
  assert.equal(second.status, 200)
  const { html: secondHtml } = await second.json()
  assert.ok(secondHtml.includes('[未知表情_12345]'))
  const faces = doc => collect(doc, 'img').filter(img => img.class === 'wb-emoticon')
  const existing = faces(cards)
  const labels = faces(deferredCards(parse(secondHtml)))
  assert.deepEqual(existing.map(img => img.alt), ['[允悲]'])
  assert.deepEqual(labels.map(img => img.alt), ['[yunbei]', '[允悲]', '[手套]'])
  const png = existing[0].src
  const gif = labels[2].src
  assert.match(png, /^\/emotions\/[0-9a-f]+\.png$/)
  assert.match(gif, /^\/emotions\/[0-9a-f]+\.gif$/)
  assert.deepEqual(labels.map(image => image.src), [png, png, gif])
  await Promise.all([...existing, ...labels].map(async ({ src }) => {
    const response = await fetch(base + src)
    assert.equal(response.status, 200)
    const data = Buffer.from(await response.arrayBuffer())
    if (src.endsWith('.gif')) {
      assert.equal(response.headers.get('content-type'), 'image/gif')
      assert.match(data.toString('ascii', 0, 6), /^GIF8[79]a$/)
    } else {
      assert.equal(response.headers.get('content-type'), 'image/png')
      assert.equal(data.toString('hex', 0, 8), '89504e470d0a1a0a')
    }
  }))
  assert.deepEqual(imageRequests, [])

  const pictureUrl = base + sources[1]
  assert.equal((await fetch(pictureUrl, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await fetch(base + '/archive-images/' + 'b'.repeat(64))).status, 403)
  for (let attempt = 0; attempt < 2; attempt++) {
    const picture = await fetch(pictureUrl)
    assert.equal(picture.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), bytes)
  }
  assert.deepEqual(imageRequests, [image])

  const artifacts = await renderHtml({
    jobId: 'preview-cache',
    config: { exportHtml: true, exportPdf: false, configList: [{ uid: user.id }, { uid: other.id }], imageQuilty: 'auto', outputStartAtMs: 0,
      outputEndAtMs: (timestamp + 1) * 1000, postAtOrderBy: 'asc', volumeSplitBy: 'single' },
  })
  assert.equal(artifacts.length, 2)
  for (const artifact of artifacts) {
    assert.equal(basename(artifact.archivePath), artifact.filename)
    assert.ok((await readFile(join(artifact.archivePath, 'index.html'))).length)
    const images = await readdir(join(artifact.archivePath, 'image'))
    assert.ok(images.includes('emotion-' + basename(png)))
    assert.ok(!images.includes('emotion-' + basename(gif)))
    assert.equal(images.includes('emotion-' + basename(gif, '.gif') + '.jpg'), artifact.id === '43-1')
  }
  assert.deepEqual(imageRequests, [image])
})
