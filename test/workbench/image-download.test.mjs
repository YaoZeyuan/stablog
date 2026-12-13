import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import timers from 'node:timers/promises'

const require = createRequire(import.meta.url)
const Http = require('../../dist/library/http/index.js').default
const url = new URL('https://wx3.sinaimg.cn/large/fixture.jpg')
const image = () => new Response('fixture', { headers: { 'content-type': 'image/jpeg' } })
const reset = () => new TypeError('fetch failed', {
  cause: Object.assign(new Error('socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' }),
})

function skipWaits(t) {
  const waits = []
  t.mock.method(timers, 'setTimeout', async ms => { waits.push(ms) })
  return waits
}

test('图床断连和 5xx 错误每隔 5 秒重试，共享缓存并记录每次失败，第 5 次失败后停止', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stablog-image-'))
  const previous = process.env.STABLOG_DSH_DATA_DIR
  process.env.STABLOG_DSH_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.STABLOG_DSH_DATA_DIR
    else process.env.STABLOG_DSH_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  const { cacheArchiveImage, cacheArchiveImageWithSource } = require('../../dist/library/archive-image-cache.js')
  const logger = require('../../dist/library/logger.js').default
  const log = []
  const download = source => logger.forJob((level, message) => log.push({ level, message }), () => cacheArchiveImage(source))
  const waits = skipWaits(t)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), { referer: 'https://weibo.com/' })
    assert.equal(init.redirect, 'manual')
    calls++
    if (target.pathname.endsWith('/missing.jpg')) return new Response('', { status: [500, 503, 502, 504, 504][calls - 4] })
    assert.equal(target.href, url.href)
    if (calls === 1) throw reset()
    return calls === 2 ? new Response('', { status: 502 }) : image()
  })
  const controller = new AbortController()
  const first = download(url)
  const shared = cacheArchiveImageWithSource(new URL('#preview', url))
  const cancelled = cacheArchiveImageWithSource(url, controller.signal)
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  const [file, other] = await Promise.all([first, shared])
  assert.deepEqual(other, { filename: file, source: 'downloaded' })
  assert.equal(await readFile(file, 'utf8'), 'fixture')
  assert.equal(await download(url), file)
  assert.deepEqual(await cacheArchiveImageWithSource(url), { filename: file, source: 'cached' })
  assert.equal(calls, 3)
  assert.deepEqual(waits, [5000, 5000])
  assert.equal(log.length, 2)
  assert.ok(log.every(entry => entry.level === 'warn' && entry.message.includes(url.href)))
  assert.match(log[0].message, /第 1 次.*5 秒后重试[\s\S]*ECONNRESET/)
  assert.match(log[1].message, /第 2 次.*5 秒后重试[\s\S]*HTTP 502/)
  const missing = new URL('missing.jpg', url)
  assert.deepEqual(await Promise.all([download(missing), cacheArchiveImageWithSource(missing)]), [undefined, undefined])
  assert.equal(calls, 8)
  assert.deepEqual(waits.slice(2), [5000, 5000, 5000, 5000])
  assert.equal(log.length, 7)
  assert.match(log[5].message, /第 4 次.*5 秒后重试[\s\S]*HTTP 504/)
  assert.ok(log[6].message.includes(missing.href))
  assert.match(log[6].message, /第 5 次.*HTTP 504/)
  assert.doesNotMatch(log[6].message, /后重试/)

  await t.test('迁移旧文件名仍计为缓存命中，不会发起网络请求', async () => {
    const legacy = new URL('legacy.jpg', url)
    const digest = createHash('md5').update(legacy.href).digest('hex')
    const pool = join(dir, '缓存文件', 'imgPool')
    await writeFile(join(pool, digest + '_／large／legacy.jpg'), 'old image')
    const filename = join(pool, digest + '.jpg')
    assert.deepEqual(await cacheArchiveImageWithSource(legacy), { filename, source: 'cached' })
    assert.equal(await readFile(filename, 'utf8'), 'old image')
    assert.equal(await cacheArchiveImage(legacy), filename)
    assert.equal(calls, 8)
  })
})

test('每次下载独立限时 10 秒，超时或断连后等待 5 秒，第 5 次仍可成功', async t => {
  const waits = skipWaits(t)
  const timeouts = []
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 10_000)
    const timer = new AbortController()
    timeouts.push(timer)
    return timer.signal
  })
  t.mock.method(globalThis, 'fetch', async (_target, { signal }) => {
    assert.equal(signal.aborted, false)
    if (timeouts.length === 1 || timeouts.length === 4) {
      timeouts.at(-1).abort(new DOMException('timed out', 'TimeoutError'))
      signal.throwIfAborted()
    }
    if (timeouts.length === 2) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('partial'))
          controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }))
        },
      }))
    }
    if (timeouts.length === 3) throw reset()
    return image()
  })
  assert.equal((await Http.downloadImg(url)).toString(), 'fixture')
  assert.deepEqual(waits, [5000, 5000, 5000, 5000])
  assert.equal(timeouts.length, 5)
})

test('普通 4xx、非法重定向、非图片、证书错误和其他站点都不重试', async t => {
  const waits = skipWaits(t)
  let respond
  const request = t.mock.method(globalThis, 'fetch', async (target, init) => respond(target, init))
  for (const status of [403, 404, 429]) {
    respond = () => new Response('', { status })
    await assert.rejects(Http.downloadImg(url), new RegExp('HTTP ' + status))
  }
  respond = () => Response.redirect('https://wx3.sinaimg.cn.example.org/image.jpg')
  await assert.rejects(Http.downloadImg(url), /重定向到了不支持/)
  respond = () => new Response('not an image')
  await assert.rejects(Http.downloadImg(url), /其他类型/)
  respond = () => { throw new TypeError('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } }) }
  await assert.rejects(Http.downloadImg(url), /fetch failed/)
  respond = (_target, init) => {
    assert.equal(init.headers, undefined)
    throw reset()
  }
  await assert.rejects(Http.downloadImg(new URL('https://example.org/photo.jpg')), /fetch failed/)
  assert.equal(request.mock.callCount(), 7)
  assert.deepEqual(waits, [])
})

test('请求前和等待重试的 5 秒内都可以取消，不再发出请求', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => { throw reset() })
  await assert.rejects(Http.downloadImg(url, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(request.mock.callCount(), 0)
  const controller = new AbortController()
  const download = Http.downloadImg(url, controller.signal, () => queueMicrotask(() => controller.abort()))
  await assert.rejects(download, { name: 'AbortError' })
  assert.equal(request.mock.callCount(), 1)
})
