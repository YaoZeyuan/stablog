import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createCredentialStore, createWeiboAuth } from '../../dist/workbench/auth.js'

const validSession = url => url?.hostname === 'weibo.com'
  ? Response.json({ ok: 1, data: { list: [] } })
  : Response.json({ ok: 1, data: { login: true, uid: '456' } })
const desktopCheck = 'https://weibo.com/ajax/statuses/mymblog?uid=456&page=1&feature=0'
const cookie = (name, value, domain, path = '/', expires = -1) => ({ name, value, domain, path, expires })
const mobile = cookie('SUB', 'only-mobile', '.weibo.cn')
const desktop = cookie('SUB', 'only-desktop', '.weibo.com')

function memoryStore(initial) {
  let data = initial
  return {
    async load() { return structuredClone(data) },
    async save(value) { data = structuredClone(value) },
    async clear() { data = undefined },
  }
}

async function waitForLogin(auth) {
  for (let attempt = 0; attempt < 20 && auth.status().state === 'logging_in'; attempt++) await delay(5)
  return auth.status()
}

test('validates Cookie after browser closure and sends only matching domains and paths', async () => {
  const store = memoryStore()
  let browserFinished = false
  const requests = []
  const fetchImpl = async (url, options) => {
    assert.equal(browserFinished, true)
    requests.push([String(url), options.headers.get('cookie')])
    return validSession(url)
  }
  const auth = createWeiboAuth({ dataDir: 'unused', store, fetchImpl,
    async openLogin() {
      browserFinished = true
      return { cookies: [mobile, desktop, cookie('api', 'scoped', 'm.weibo.cn', '/api'),
        cookie('expired', 'discard', 'm.weibo.cn', '/', 100), cookie('unrelated', 'discard', '.example.com')] }
    },
  })
  assert.equal(auth.startLogin().state, 'logging_in')
  assert.deepEqual(await waitForLogin(auth), { state: 'authenticated', uid: '456' })
  const saved = await store.load()
  assert.deepEqual(saved.cookies.map(item => item.name), ['SUB', 'SUB', 'api'])
  assert.equal(auth.cookieHeader('https://m.weibo.cn/api/config'), 'api=scoped; SUB=only-mobile')
  assert.equal(auth.cookieHeader('https://m.weibo.cn/api2'), 'SUB=only-mobile')
  assert.equal(auth.cookieHeader('https://weibo.com/ajax/statuses/mymblog'), 'SUB=only-desktop')
  assert.equal(auth.cookieHeader('http://m.weibo.cn/api/config'), '')
  assert.equal(auth.cookieHeader('https://www.example.com'), '')
  assert.equal(auth.cookieHeader('https://m.weibo.cn:8888/api/config'), '')
  assert.deepEqual(requests, [
    ['https://m.weibo.cn/api/config', 'api=scoped; SUB=only-mobile'],
    [desktopCheck, 'SUB=only-desktop'],
  ])

  const newProcess = createWeiboAuth({ dataDir: 'unused', store, fetchImpl })
  assert.deepEqual(await newProcess.check(), { state: 'authenticated', uid: '456' })
  assert.equal(requests.length, 4)
  await newProcess.logout()
  assert.equal(await store.load(), undefined)
  assert.equal(newProcess.cookieHeader('https://m.weibo.cn'), '')
})

test('retains saved credentials when validation is temporarily unavailable', async () => {
  const original = { uid: '456', cookies: [mobile, desktop] }
  const store = memoryStore(original)
  let fetchImpl = async () => new Response('rate limit', { status: 429 })
  const auth = createWeiboAuth({ dataDir: 'unused', store, fetchImpl: (...args) => fetchImpl(...args) })
  assert.equal((await auth.check()).state, 'unavailable')
  assert.deepEqual(await store.load(), original)

  fetchImpl = async () => Response.json({ ok: 1, data: { login: false } })
  assert.equal((await auth.check()).state, 'login_required')
  fetchImpl = validSession
  assert.equal((await auth.check()).state, 'authenticated')
})

test('桌面校验明确要求登录时优先于空列表和缺失字段', async () => {
  for (const body of [
    { ok: 1, data: { login: false, list: [] } },
    { ok: 1, data: { login: 0, list: [] } },
    { ok: 0, msg: '请重新登录' },
    { ok: 0, message: '登录已失效' },
  ]) {
    const auth = createWeiboAuth({ dataDir: 'unused', store: memoryStore({ uid: '456', cookies: [mobile, desktop] }),
      fetchImpl: async url => url.hostname === 'weibo.com' ? Response.json(body) : validSession(url),
    })
    assert.equal((await auth.check()).state, 'login_required')
    await auth.dispose()
  }
})

test('正常登录结果中的 login success 不触发登录失效', async () => {
  const auth = createWeiboAuth({ dataDir: 'unused', store: memoryStore({ uid: '456', cookies: [mobile, desktop] }),
    fetchImpl: async url => Response.json({ ok: 1, msg: 'login success', data: url.hostname === 'weibo.com'
      ? { list: [] } : { login: true, uid: '456' } }),
  })
  assert.equal((await auth.check()).state, 'authenticated')
  await auth.dispose()
})

test('auth diagnostics preserve failed payloads while ordinary signed-out checks stay quiet', async () => {
  const store = memoryStore()
  const errors = []
  let mobileBody = 'invalid JSON'
  const desktopBody = JSON.stringify({ ok: 0, msg: 'list unavailable' })
  const auth = createWeiboAuth({ dataDir: 'unused', store, onError: error => errors.push(error),
    fetchImpl: async url => new Response(url.hostname === 'weibo.com' ? desktopBody : mobileBody),
  })
  assert.equal((await auth.check()).state, 'login_required')
  assert.equal((await auth.check()).state, 'login_required')
  assert.equal(errors.length, 0)
  await store.save({ uid: '456', cookies: [mobile, desktop] })
  assert.equal((await auth.check()).state, 'unavailable')
  assert.equal(errors[0].endpoint, '/api/config')
  assert.equal(errors[0].reason, 'invalid_json')
  assert.equal(errors[0].rawBody, mobileBody)
  assert.equal(errors[0].cause.name, 'SyntaxError')
  mobileBody = JSON.stringify({ data: { login: true, uid: '456' } })
  assert.equal((await auth.check()).state, 'unavailable')
  assert.equal(errors[1].endpoint, '/ajax/statuses/mymblog')
  assert.equal(errors[1].field, 'data.list')
  assert.equal(errors[1].reason, 'schema')
  assert.equal(errors[1].rawBody, desktopBody)
  mobileBody = JSON.stringify({ data: { login: false } })
  assert.equal((await auth.check()).state, 'login_required')
  assert.equal((await auth.check()).state, 'login_required')
  assert.equal(errors[2].rawBody, mobileBody)
  assert.equal(errors.length, 3)
})

test('interactive login reports the original failure only to the callback', async () => {
  const errors = []
  const failure = new Error('browser launch failed')
  const auth = createWeiboAuth({ dataDir: 'unused', store: memoryStore(),
    onError: error => errors.push(error),
    async openLogin() { throw failure },
  })
  auth.startLogin()
  const result = await waitForLogin(auth)
  assert.equal(result.state, 'login_required')
  assert.doesNotMatch(result.message, /browser launch failed/)
  assert.equal(errors[0], failure)
})

test('登录检查要求能访问桌面接口，只有移动端登录时提示重新登录', async () => {
  const store = memoryStore({ uid: '456', cookies: [mobile] })
  const auth = createWeiboAuth({ dataDir: 'unused', store, fetchImpl: validSession })
  assert.equal((await auth.check()).state, 'login_required')
  await store.save({ uid: '456', cookies: [mobile, desktop] })
  assert.equal((await auth.check()).state, 'authenticated')
  auth.requireLogin('456')
  assert.equal(auth.status().state, 'login_required')
})

test('按日期抓取时仅向匹配的微博路径发送 Cookie 和解码后的校验头', async () => {
  const store = memoryStore({ uid: '456', cookies: [
    mobile, desktop, cookie('XSRF-TOKEN', 'test%2Btoken%3D', 'weibo.com', '/ajax/statuses/searchProfile'),
  ] })
  const calls = []
  const auth = createWeiboAuth({ dataDir: 'unused', store, fetchImpl: async (url, { headers }) => {
    calls.push([url.pathname, headers.get('cookie'), headers.get('x-xsrf-token')])
    return validSession(url)
  } })
  await auth.check()
  await auth.request('https://weibo.com/ajax/statuses/searchProfile?uid=456')
  assert.deepEqual(calls, [
    ['/api/config', 'SUB=only-mobile', null],
    ['/ajax/statuses/mymblog', 'SUB=only-desktop', null],
    ['/ajax/statuses/searchProfile', 'XSRF-TOKEN=test%2Btoken%3D; SUB=only-desktop', 'test+token='],
  ])
})

test('recomputes cookies after redirects and blocks unrelated redirect targets', async () => {
  const paths = []
  const auth = createWeiboAuth({ dataDir: 'unused', store: memoryStore({ uid: '456', cookies: [mobile, desktop] }),
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, 'manual')
      paths.push([String(url), options.headers.get('cookie')])
      if (url.pathname === '/api/desktop') return Response.redirect('https://weibo.com/ajax/statuses/mymblog')
      if (url.pathname === '/api/unrelated') return Response.redirect('https://example.org/')
      if (url.pathname === '/api/expired') return Response.redirect('https://passport.weibo.cn/signin/login')
      return validSession(url)
    },
  })
  await auth.check()
  await auth.request('https://m.weibo.cn/api/desktop', { headers: { cookie: 'checked=discarded' } })
  await assert.rejects(auth.request('https://m.weibo.cn/api/unrelated'), { code: 'WEIBO_UNAVAILABLE' })
  await assert.rejects(auth.request('https://m.weibo.cn/api/expired'), { code: 'LOGIN_REQUIRED' })
  assert.equal(auth.status().state, 'login_required')
  assert.deepEqual(paths, [
    ['https://m.weibo.cn/api/config', 'SUB=only-mobile'],
    [desktopCheck, 'SUB=only-desktop'],
    ['https://m.weibo.cn/api/desktop', 'SUB=only-mobile'],
    ['https://weibo.com/ajax/statuses/mymblog', 'SUB=only-desktop'],
    ['https://m.weibo.cn/api/unrelated', 'SUB=only-mobile'],
    ['https://m.weibo.cn/api/expired', 'SUB=only-mobile'],
  ])
})

test('reports the original API path, response status and response text for HTTP failures', async () => {
  const endpoint = '/ajax/statuses/searchProfile'
  const request = 'https://weibo.com' + endpoint + '?page=2'
  const cases = [
    [401, 'LOGIN_REQUIRED', 'login'],
    [403, 'WEIBO_UNAVAILABLE', 'http'],
    [418, 'WEIBO_RATE_LIMITED', 'rate_limit'],
    [429, 'WEIBO_RATE_LIMITED', 'rate_limit'],
    [503, 'WEIBO_UNAVAILABLE', 'http'],
  ]
  for (const [httpStatus, code, reason] of cases) {
    const rawBody = JSON.stringify({ error: 'HTTP ' + httpStatus })
    const auth = createWeiboAuth({ dataDir: 'unused', store: memoryStore({ uid: '456', cookies: [mobile, desktop] }),
      fetchImpl: async url => url.pathname === endpoint ? new Response(rawBody, { status: httpStatus }) : validSession(url),
    })
    await auth.check()
    await assert.rejects(auth.request(request), { code, endpoint, httpStatus, reason, rawBody })
  }
})

test('request diagnostics distinguish blocked redirects, timeouts and caller cancellation', async () => {
  const endpoint = '/ajax/statuses/longtext'
  const request = 'https://weibo.com' + endpoint + '?id=EtFixture01'
  const timeout = new DOMException('request timed out', 'TimeoutError')
  let redirect = true
  const auth = createWeiboAuth({ dataDir: 'unused', store: memoryStore({ uid: '456', cookies: [mobile, desktop] }),
    fetchImpl: async url => {
      if (url.pathname !== endpoint) return validSession(url)
      if (redirect) return Response.redirect('https://example.invalid/blocked', 307)
      throw timeout
    },
  })
  await auth.check()
  await assert.rejects(auth.request(request), { endpoint, httpStatus: 307, reason: 'redirect', code: 'WEIBO_UNAVAILABLE' })
  redirect = false
  await assert.rejects(auth.request(request), error => {
    assert.equal(error.reason, 'timeout')
    assert.equal(error.endpoint, endpoint)
    assert.equal(error.cause, timeout)
    return true
  })
  const signal = AbortSignal.abort(new Error('pause requested'))
  await assert.rejects(auth.request(request, { signal }), error => error === signal.reason)
})

test('rejects a different account before replacing stored credentials', async () => {
  const original = { uid: '222', cookies: [mobile] }
  const store = memoryStore(original)
  const auth = createWeiboAuth({ dataDir: 'unused', store, fetchImpl: async () => validSession(),
    openLogin: async () => ({ cookies: [mobile] }),
  })
  auth.startLogin({ uid: '222' })
  const state = await waitForLogin(auth)
  assert.equal(state.state, 'login_required')
  assert.match(state.message, /任务时使用/)
  assert.deepEqual(await store.load(), original)
})

test('stores and reloads a synthetic Windows credential through DPAPI', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(join(process.cwd(), '.stablog-dpapi-'))
  const store = createCredentialStore(directory)
  try {
    assert.equal(await store.load(), undefined)
    const record = { uid: '456', cookies: [mobile, desktop] }
    await store.save(record)
    const protectedBytes = await readFile(join(directory, 'weibo.cookies.dpapi'))
    assert.equal(protectedBytes.includes(Buffer.from(mobile.value)), false)
    assert.deepEqual(await store.load(), record)
    await store.save({ ...record, uid: '567' })
    assert.equal((await store.load()).uid, '567')
    await store.clear()
    assert.equal(await store.load(), undefined)
  } finally {
    await rm(join(directory, 'weibo.cookies.dpapi'), { force: true })
    await rmdir(directory)
  }
})
