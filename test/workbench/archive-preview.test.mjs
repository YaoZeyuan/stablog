import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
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

test('archive preview uses export cards and reuses CDN downloads for the ZIP', async t => {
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
  const image = 'https://wx1.sinaimg.cn/large/fixture.png?key=x&token=synthetic'
  const timestamp = Date.parse('2025-01-01T00:00:00+08:00') / 1000
  try {
    db.prepare('INSERT INTO total_user (author_uid, raw_json) VALUES (?, ?)').run(user.id, JSON.stringify(user))
    db.prepare('INSERT INTO total_mblog (id, author_uid, post_publish_at, raw_json) VALUES (?, ?, ?, ?)')
      .run('4201', user.id, timestamp, JSON.stringify({
        id: '4201', mid: '4201', created_timestamp_at: timestamp, user,
        text: '<a href="https://example.test/link">合成微博</a><script>window.fixture = 1</script>',
        pics: [{ large: { url: image } }],
      }))
  } finally { db.close() }

  const bytes = await readFile(new URL('../../dist/public/image/kanshan.png', import.meta.url))
  const realFetch = globalThis.fetch
  const imageRequests = []
  t.mock.method(globalThis, 'fetch', (source, init) => {
    const target = new URL(source)
    if (target.hostname === '127.0.0.1') return realFetch(source, init)
    assert.equal(target.href, image)
    imageRequests.push(new Headers(init.headers))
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
  assert.doesNotMatch(html, /<script|example\.test|sinaimg\.cn/)
  assert.equal(imageRequests.length, 0)

  const page = parse(html)
  const css = collect(page, 'link').map(link => link.href)
  assert.ok(css.includes('/css/customer.css'))
  for (const path of [...css, '/font/iconfont.ttf', '/image/sprite.svg']) {
    assert.equal((await fetch(base + path)).status, 200)
  }
  const sources = collect(page, 'img').map(img => img.src)
  assert.equal(sources.length, 2)
  assert.ok(sources.every(path => /^\/archive-images\/[a-f0-9]{64}$/.test(path)))
  const avatarResponse = await fetch(base + sources[0])
  assert.equal(avatarResponse.headers.get('content-type'), 'image/gif')
  assert.equal(imageRequests.length, 0)
  const pictureUrl = base + sources[1]
  assert.equal((await fetch(pictureUrl, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await fetch(base + '/archive-images/' + 'b'.repeat(64))).status, 403)
  for (let attempt = 0; attempt < 2; attempt++) {
    const picture = await fetch(pictureUrl)
    assert.equal(picture.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), bytes)
  }
  assert.equal(imageRequests.length, 1)
  assert.equal(imageRequests[0].get('referer'), 'https://weibo.com/')
  assert.equal(imageRequests[0].has('cookie'), false)

  const artifacts = await renderHtml({
    jobId: 'preview-cache',
    config: { configList: [{ uid: user.id }], imageQuilty: 'hd', outputStartAtMs: 0,
      outputEndAtMs: (timestamp + 1) * 1000, postAtOrderBy: 'asc', volumeSplitBy: 'single' },
  })
  assert.equal(artifacts.length, 1)
  assert.equal((await readFile(artifacts[0].archivePath)).readUInt32LE(0), 0x04034b50)
  assert.equal(imageRequests.length, 1)
})
