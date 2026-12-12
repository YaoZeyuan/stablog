import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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

test('图床 TLS 断连和 502 后退避重试，共用缓存，原日志保留每次失败的原因和地址', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stablog-image-'))
  const previous = process.env.STABLOG_DSH_DATA_DIR
  process.env.STABLOG_DSH_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.STABLOG_DSH_DATA_DIR
    else process.env.STABLOG_DSH_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  const { cacheArchiveImage } = require('../../dist/library/archive-image-cache.js')
  const logger = require('../../dist/library/logger.js').default
  const log = []
  const download = source => logger.forJob((level, message) => log.push({ level, message }), () => cacheArchiveImage(source))
  const waits = skipWaits(t)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.deepEqual(Object.fromEntries(new Headers(init.headers)), { referer: 'https://weibo.com/' })
    assert.equal(init.redirect, 'manual')
    calls++
    if (target.pathname.endsWith('/missing.jpg')) return new Response('', { status: [500, 503, 504][calls - 4] })
    assert.equal(target.href, url.href)
    if (calls === 1) throw reset()
    return calls === 2 ? new Response('', { status: 502 }) : image()
  })
  const [file, other] = await Promise.all([download(url), download(url)])
  assert.equal(file, other)
  assert.equal(await readFile(file, 'utf8'), 'fixture')
  assert.equal(await download(url), file)
  assert.equal(calls, 3)
  assert.deepEqual(waits, [500, 1000])
  assert.equal(log.length, 2)
  assert.ok(log.every(entry => entry.level === 'warn' && entry.message.includes(url.href)))
  assert.match(log[0].message, /第 1 次.*500 毫秒后重试[\s\S]*ECONNRESET/)
  assert.match(log[1].message, /第 2 次.*1000 毫秒后重试[\s\S]*HTTP 502/)
  const missing = new URL('missing.jpg', url)
  assert.equal(await download(missing), undefined)
  assert.equal(calls, 6)
  assert.equal(log.length, 5)
  assert.ok(log[4].message.includes(missing.href))
  assert.match(log[4].message, /第 3 次.*HTTP 504/)
  assert.doesNotMatch(log[4].message, /后重试/)
})

test('每次重试重新计时，响应体读取中断后重新获取完整内容', async t => {
  const waits = skipWaits(t)
  const timeouts = []
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 15000)
    const timer = new AbortController()
    timeouts.push(timer)
    return timer.signal
  })
  t.mock.method(globalThis, 'fetch', async (_target, { signal }) => {
    assert.equal(signal.aborted, false)
    if (timeouts.length === 1) {
      timeouts[0].abort(new DOMException('timed out', 'TimeoutError'))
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
    return image()
  })
  assert.equal((await Http.downloadImg(url)).toString(), 'fixture')
  assert.deepEqual(waits, [500, 1000])
  assert.equal(timeouts.length, 3)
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

test('请求前和退避等待中都可以取消，不再发出请求', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => { throw reset() })
  await assert.rejects(Http.downloadImg(url, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(request.mock.callCount(), 0)
  const controller = new AbortController()
  const download = Http.downloadImg(url, controller.signal, () => queueMicrotask(() => controller.abort()))
  await assert.rejects(download, { name: 'AbortError' })
  assert.equal(request.mock.callCount(), 1)
})
