import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import fetchModule from '../../dist/command/fetch/customer.js'

const FetchCustomer = fetchModule.default
const uid = '1000000001'
const page = {
  startAt: Date.parse('2017-02-01T00:00:00+08:00') / 1000,
  endAt: Date.parse('2017-02-01T23:59:59+08:00') / 1000,
  page: 1,
}
const options = {
  signal: new AbortController().signal,
  async beforeRequest() {},
  assertAccount() {},
}

function fixture(name) {
  return JSON.parse(readFileSync(new URL(`../fixtures/weibo/${name}.redacted.json`, import.meta.url), 'utf8'))
}

test('desktop requests use the chosen interval and normalize profiles, IDs, pictures and nested content', async () => {
  const calls = []
  const responses = ['profile-info', 'search-profile', 'longtext-markdown', 'article-current']
  const client = new FetchCustomer(async (url, init) => {
    assert.equal(init.signal, options.signal)
    assert.equal(init.headers['x-requested-with'], 'XMLHttpRequest')
    if (url.hostname === 'weibo.com') assert.equal(init.headers.referer, `https://weibo.com/u/${uid}`)
    calls.push(url)
    return Response.json(fixture(responses.shift()))
  })
  const { user } = await client.fetchWorkbenchUser(uid, options)
  assert.equal(user.author_uid, uid)
  assert.equal(JSON.parse(user.raw_json).profile_url, `https://weibo.com/u/${uid}`)
  assert.equal(calls[0].href, `https://weibo.com/ajax/profile/info?uid=${uid}&scene=profile`)

  const { total, posts } = await client.fetchWorkbenchPage(uid, page, options)
  assert.equal(calls[1].pathname, '/ajax/statuses/searchProfile')
  assert.deepEqual(Object.fromEntries(calls[1].searchParams), {
    uid, starttime: String(page.startAt), endtime: String(page.endAt), page: '1',
    hasori: '1', hasret: '1', hastext: '1', haspic: '1', hasvideo: '1', hasmusic: '1',
  })
  assert.equal(total, 1)
  assert.equal(posts[0].id, '4080266096000001')
  assert.equal(posts[0].created_timestamp_at, Date.parse('2017-02-01T12:34:56+08:00') / 1000)
  assert.equal(posts[0].pics[0].large.url, 'https://example.invalid/original.jpg')
  assert.equal(posts[0].user.avatar_hd, 'https://example.invalid/avatar.jpg')
  assert.equal(posts[0].retweeted_status.page_info.page_pic.url, 'https://example.invalid/article-card.jpg')

  const row = await client.fetchDetail(uid, posts[0], options)
  assert.equal(row.complete, true)
  assert.equal(row.is_retweet, 1)
  assert.equal(row.is_article, 0)
  assert.equal(row.author_uid, uid)
  assert.equal(row.post_publish_at, posts[0].created_timestamp_at)
  const nested = JSON.parse(row.raw_json).retweeted_status
  assert.match(nested.text, /<h1>Fixture title<\/h1>/)
  assert.equal(nested.article.title, 'Fixture article')
  assert.equal(calls[2].href, 'https://weibo.com/ajax/statuses/longtext?id=EtFixture00')
  assert.equal(calls[3].origin + calls[3].pathname, 'https://card.weibo.com/article/m/aj/detail')
  assert.equal(calls[3].searchParams.get('id'), '2309404080000000000001')
})

test('invalid or inconsistent search results cannot become an empty date', async () => {
  const search = fixture('search-profile')
  const invalid = [
    { ok: 0, data: { list: [], total: 0 } },
    { ok: 1, data: { list: [], total: 1 } },
    { ok: 1, data: { list: [], total: '9007199254740992' } },
    { ok: 1, data: { ...search.data, total: 0 } },
    { ok: 1, data: { list: [{ ...search.data.list[0], created_at: 'Fri Feb 31 12:34:56 +0800 2017' }], total: 1 } },
  ]
  for (const body of invalid) {
    const client = new FetchCustomer(async () => Response.json(body))
    await assert.rejects(client.fetchWorkbenchPage(uid, page, options), { code: 'WEIBO_UNAVAILABLE' })
  }
  const empty = new FetchCustomer(async () => Response.json({ ok: 1, data: { list: [], total: '0' } }))
  assert.deepEqual(await empty.fetchWorkbenchPage(uid, page, options), { total: 0, posts: [] })
  const changed = new FetchCustomer(async () => Response.json({ ok: 1, data: { list: [], total: '49' } }))
  assert.deepEqual(await changed.fetchWorkbenchPage(uid, { ...page, page: 2 }, options), { total: 49, posts: [] })
  const mismatch = new FetchCustomer(async () => Response.json(fixture('profile-info')))
  await assert.rejects(mismatch.fetchWorkbenchUser('321', options), { code: 'WEIBO_UNAVAILABLE' })
})

test('search failures identify the endpoint, original response and complete schema path', async () => {
  const endpoint = '/ajax/statuses/searchProfile'
  const search = fixture('search-profile')
  search.data.list[0].pic_infos['fixture-picture'].largest.url = 123
  const rawBody = JSON.stringify(search, null, 2)
  const client = new FetchCustomer(async () => new Response(rawBody))
  await assert.rejects(client.fetchWorkbenchPage(uid, page, options), error => {
    assert.equal(error.code, 'WEIBO_UNAVAILABLE')
    assert.equal(error.endpoint, endpoint)
    assert.equal(error.httpStatus, 200)
    assert.equal(error.reason, 'schema')
    assert.equal(error.field, 'data.list.0.pic_infos.fixture-picture.largest.url')
    assert.equal(error.rawBody, rawBody)
    assert.equal(error.cause.name, 'ZodError')
    assert.match(error.cause.stack, /ZodError/)
    return true
  })
  const invalid = new FetchCustomer(async () => new Response('<html>Bad Gateway</html>'))
  await assert.rejects(invalid.fetchWorkbenchPage(uid, page, options), {
    code: 'WEIBO_UNAVAILABLE', endpoint, httpStatus: 200, reason: 'invalid_json',
    rawBody: '<html>Bad Gateway</html>',
  })
  const failed = new FetchCustomer(async () => new Response('Service down', { status: 502 }))
  await assert.rejects(failed.fetchWorkbenchPage(uid, page, options), {
    code: 'WEIBO_UNAVAILABLE', endpoint, httpStatus: 502, reason: 'http', rawBody: 'Service down',
  })
})

test('business errors and transport failures preserve diagnostic context and abort reasons', async () => {
  const endpoint = '/ajax/profile/info'
  const rawBody = JSON.stringify({ ok: 0, msg: '访问频繁' })
  const limited = new FetchCustomer(async () => new Response(rawBody))
  await assert.rejects(limited.fetchWorkbenchUser(uid, options), {
    code: 'WEIBO_RATE_LIMITED', endpoint, httpStatus: 200, reason: 'rate_limit', rawBody,
  })
  const cause = new TypeError('connection failed')
  const unavailable = new FetchCustomer(async () => { throw cause })
  await assert.rejects(unavailable.fetchWorkbenchUser(uid, options), error => {
    assert.equal(error.endpoint, endpoint)
    assert.equal(error.reason, 'network')
    assert.equal(error.cause, cause)
    return true
  })
  const signal = AbortSignal.abort(new Error('paused'))
  await assert.rejects(unavailable.fetchWorkbenchUser(uid, { ...options, signal }), error => error === signal.reason)
})

test('rechecking the same date fetches fresh results and tolerates deleted nested posts', async () => {
  const search = fixture('search-profile')
  const original = search.data.list[0]
  original.retweeted_status = { text: '原微博已删除', state: 7, user: null }
  const client = new FetchCustomer(async () => Response.json(search))
  const first = await client.fetchWorkbenchPage(uid, page, options)
  assert.equal(first.posts[0].retweeted_status.text, '原微博已删除')
  original.idstr = '9012345678901234567'
  original.mid = Number(original.idstr)
  const second = await client.fetchWorkbenchPage(uid, page, options)
  assert.equal(second.posts[0].id, original.idstr)
  assert.equal(second.posts[0].mid, original.idstr)
  assert.notEqual(second.posts[0].id, first.posts[0].id)
})

test('partial detail retries retain completed long text and only refetch the missing legacy article', async () => {
  const calls = []
  const client = new FetchCustomer(async url => {
    calls.push(url)
    if (calls.length === 1) return Response.json(fixture('longtext-plain'))
    if (calls.length === 2) return Response.json({ ok: 0 })
    return Response.json(fixture('article-legacy'))
  })
  const post = {
    id: '4080266096000001', bid: 'EtFixture01', user: { id: uid }, isLongText: true, text: 'summary',
    page_info: { type: 'article', page_url: 'https://weibo.com/p/1001604080000000000001' },
  }
  const partial = await client.fetchDetail(uid, post, options)
  assert.equal(partial.complete, false)
  const saved = JSON.parse(partial.raw_json)
  assert.equal(saved.text, '<p>fixture long text</p>')
  assert.equal(saved.article, undefined)
  const repaired = await client.fetchDetail(uid, saved, options)
  assert.equal(repaired.complete, true)
  assert.equal(repaired.is_article, 1)
  assert.equal(JSON.parse(repaired.raw_json).article.content, '<p>Legacy article body</p>')
  assert.equal(calls.length, 3)
  assert.equal(calls[2].pathname, '/article/aj/articleshow')
  assert.equal(calls[2].searchParams.get('cid'), '1001604080000000000001')
})

test('login expiry, rate limits and cancellation interrupt detail requests', async () => {
  const post = { id: '123', bid: 'EtFixture01', user: { id: uid }, isLongText: true }
  for (const [msg, code] of [['请重新登录', 'LOGIN_REQUIRED'], ['访问频繁', 'WEIBO_RATE_LIMITED']]) {
    const client = new FetchCustomer(async () => Response.json({ ok: 0, msg }))
    await assert.rejects(client.fetchDetail(uid, post, options), { code })
  }
  const controller = new AbortController()
  const client = new FetchCustomer(async () => {
    controller.abort()
    return Response.json(fixture('longtext-plain'))
  })
  await assert.rejects(client.fetchDetail(uid, post, { ...options, signal: controller.signal }),
    { name: 'AbortError' })
})
