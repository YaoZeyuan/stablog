import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createCredentialStore, createWeiboAuth } from '../../dist/workbench/auth.js'

const validSession = () => Response.json({ ok: 1, data: { login: true, uid: '456', st: 'test-csrf' } })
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
    return validSession()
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
  assert.equal(auth.csrfToken(), 'test-csrf')
  const saved = await store.load()
  assert.deepEqual(saved.cookies.map(item => item.name), ['SUB', 'SUB', 'api'])
  assert.equal(auth.cookieHeader('https://m.weibo.cn/api/config'), 'api=scoped; SUB=only-mobile')
  assert.equal(auth.cookieHeader('https://m.weibo.cn/api2'), 'SUB=only-mobile')
  assert.equal(auth.cookieHeader('https://weibo.com/ajax/statuses/mymblog'), 'SUB=only-desktop')
  assert.equal(auth.cookieHeader('http://m.weibo.cn/api/config'), '')
  assert.equal(auth.cookieHeader('https://www.example.com'), '')
  assert.equal(auth.cookieHeader('https://m.weibo.cn:8888/api/config'), '')
  assert.deepEqual(requests, [['https://m.weibo.cn/api/config', 'api=scoped; SUB=only-mobile']])

  const newProcess = createWeiboAuth({ dataDir: 'unused', store, fetchImpl })
  assert.deepEqual(await newProcess.check(), { state: 'authenticated', uid: '456' })
  assert.equal(newProcess.csrfToken(), 'test-csrf')
  await newProcess.logout()
  assert.equal(await store.load(), undefined)
  assert.equal(newProcess.cookieHeader('https://m.weibo.cn'), '')
})

test('retains saved credentials when validation is temporarily unavailable', async () => {
  const original = { uid: '456', cookies: [mobile] }
  const store = memoryStore(original)
  let fetchImpl = async () => new Response('rate limit', { status: 429 })
  const auth = createWeiboAuth({ dataDir: 'unused', store, fetchImpl: (...args) => fetchImpl(...args) })
  assert.equal((await auth.check()).state, 'unavailable')
  assert.deepEqual(await store.load(), original)

  fetchImpl = async () => Response.json({ ok: 1, data: { login: false } })
  assert.equal((await auth.check()).state, 'login_required')
  fetchImpl = async () => validSession()
  assert.equal((await auth.check()).state, 'authenticated')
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
      return validSession()
    },
  })
  await auth.check()
  await auth.request('https://m.weibo.cn/api/desktop', { headers: { cookie: 'checked=discarded' } })
  await assert.rejects(auth.request('https://m.weibo.cn/api/unrelated'), { code: 'WEIBO_UNAVAILABLE' })
  await assert.rejects(auth.request('https://m.weibo.cn/api/expired'), { code: 'LOGIN_REQUIRED' })
  assert.equal(auth.status().state, 'login_required')
  assert.deepEqual(paths, [
    ['https://m.weibo.cn/api/config', 'SUB=only-mobile'],
    ['https://m.weibo.cn/api/desktop', 'SUB=only-mobile'],
    ['https://weibo.com/ajax/statuses/mymblog', 'SUB=only-desktop'],
    ['https://m.weibo.cn/api/unrelated', 'SUB=only-mobile'],
    ['https://m.weibo.cn/api/expired', 'SUB=only-mobile'],
  ])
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
