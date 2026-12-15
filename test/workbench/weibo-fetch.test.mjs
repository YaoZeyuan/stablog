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
  assert.equal(user.account_uid, uid)
  assert.equal(JSON.parse(user.raw_json).profile_url, `https://weibo.com/u/${uid}`)
  assert.equal(calls[0].href, `https://weibo.com/ajax/profile/info?uid=${uid}&scene=profile`)

  const { total, posts } = await client.fetchWorkbenchPage(uid, page, options)
  assert.equal(calls[1].pathname, '/ajax/statuses/searchProfile')
  assert.deepEqual(Object.fromEntries(calls[1].searchParams), {
    uid, starttime: String(page.startAt), endtime: String(page.endAt), page: '1', count: '50',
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
  assert.equal(row.account_uid, uid)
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
  assert.deepEqual(await changed.fetchWorkbenchPage(uid, page, options), { total: 49, posts: [] })
  assert.deepEqual(await changed.fetchWorkbenchPage(uid, { ...page, page: 2 }, options), { total: 49, posts: [] })
  const mismatch = new FetchCustomer(async () => Response.json(fixture('profile-info')))
  await assert.rejects(mismatch.fetchWorkbenchUser('321', options), { code: 'WEIBO_UNAVAILABLE' })
})

test('工作台逐条隔离异常，一页只生成一次可复现的错误，权限占位独立统计', async () => {
  const base = {
    idstr: '101', mid: '101', mblogid: 'valid', created_at: 'Wed Feb 01 12:34:56 +0800 2017',
    user: { idstr: uid, screen_name: '示例', profile_image_url: '', profile_url: '/u/' + uid }, text: '正文',
  }
  const list = [
    base,
    { ...base, idstr: '102', user: undefined, text: '抱歉，由于作者设置，你暂时没有这条微博的查看权限哦。' },
    { ...base, idstr: '103', user: undefined },
    { ...base, idstr: '104', created_at: 'Fri Feb 31 12:34:56 +0800 2017' },
    { ...base, idstr: '105', user: { ...base.user, profile_url: 'http://[' } },
    { ...base, idstr: '106', mid: '-2', text: null },
    null,
    { ...base, idstr: '108' },
  ]
  const raw = JSON.stringify({ ok: 1, data: { total: '420', list } })
  const traces = []
  const client = new FetchCustomer(async () => new Response(raw), () => ({
    response(status, value) { traces.push([status, value]) },
    failure(error) { traces.push(error) },
  }))
  const result = await client.fetchWorkbenchPage(uid, page, { ...options, allowPartialPage: true })
  assert.equal(result.total, 420)
  assert.deepEqual(result.posts.map(post => post.id), ['101', '108'])
  assert.deepEqual(result.skippedPostIds, ['102'])
  assert.deepEqual(result.failedItems.map(({ index, postId, field }) => [index, postId, field]), [
    [2, '103', 'data.list.2.user'], [3, '104', 'data.list.3.created_at'],
    [4, '105', 'data.list.4.user.profile_url'], [5, '106', 'data.list.5.mid'], [6, undefined, 'data.list.6'],
  ])
  assert.ok(result.failedItems.every(item => item.issue))
  const error = result.pageError
  assert.ok(error instanceof Error)
  assert.deepEqual(traces, [[200, raw], error])
  assert.equal(error.rawBody, raw)
  assert.equal(error.recordId, '103')
  assert.equal(error.issueCount, 6)
  assert.equal(error.otherIssues[0].fieldValue, list[3].created_at)
  assert.equal(error.otherIssues[1].fieldValue, 'http://[')
  await assert.rejects(client.fetchWorkbenchPage(uid, page, options),
    { reason: 'schema', field: 'data.list.2.user', rawBody: raw })
})

test('工作台把跨账号或时间越界的微博记入原请求，保留时间边界与转发原文', async () => {
  const base = {
    mid: '1', mblogid: 'test', created_at: 'Wed Feb 01 00:00:00 +0800 2017', text: '正文',
    user: { idstr: uid, screen_name: '示例', profile_image_url: '', profile_url: '/u/' + uid },
  }
  const other = { ...base, idstr: '2', user: { ...base.user, idstr: '999' } }
  const earlier = { ...base, idstr: '3', created_at: 'Tue Jan 31 23:59:59 +0800 2017' }
  const list = [
    { ...base, idstr: '1', retweeted_status: other }, other, earlier,
    { ...base, idstr: '4', created_at: 'Thu Feb 02 00:00:00 +0800 2017' },
    { ...base, idstr: '5', created_at: 'Wed Feb 01 23:59:59 +0800 2017', retweeted_status: earlier },
  ]
  const raw = JSON.stringify({ ok: 1, data: { total: 5, list } })
  const failures = []
  const client = new FetchCustomer(async () => new Response(raw), () => ({
    response() {}, failure(error) { failures.push(error) },
  }))
  assert.equal((await client.fetchWorkbenchPage(uid, page, options)).posts.length, 5)
  const { posts, total, failedItems, pageError } = await client.fetchWorkbenchPage(uid, page, { ...options, allowPartialPage: true })
  assert.equal(total, 5)
  assert.deepEqual(posts.map(post => [post.id, post.retweeted_status.id]), [['1', '2'], ['5', '3']])
  assert.deepEqual(failedItems.map(({ index, postId, field }) => [index, postId, field]), [
    [1, '2', 'data.list.1.user.idstr'], [2, '3', 'data.list.2.created_at'], [3, '4', 'data.list.3.created_at'],
  ])
  assert.deepEqual(failures, [pageError])
  assert.equal(pageError.rawBody, raw)
  assert.equal(pageError.fieldValue, '999')
  assert.equal(pageError.recordId, '2')
  assert.equal(pageError.otherIssues[0].fieldValue, earlier.created_at)
})

test('逐条隔离允许整页占位或单条异常，仍拒绝无效整页、登录失效和限流', async () => {
  const hidden = {
    idstr: '42', mblogid: 'example', mid: '42', created_at: 'Wed Feb 01 12:34:56 +0800 2017',
    text: '抱歉，由于作者设置，你暂时没有这条微博的查看权限哦。',
  }
  const read = body => new FetchCustomer(async () => Response.json(body))
    .fetchWorkbenchPage(uid, page, { ...options, allowPartialPage: true })
  const data = { total: 99, list: [hidden] }
  assert.deepEqual(await read({ ok: 1, data }), { total: 99, posts: [], skippedPostIds: ['42'] })
  const invalid = await read({ ok: 1, data: { ...data, list: [{ ...hidden, text: '缺少作者的正文' }] } })
  assert.deepEqual(invalid.posts, [])
  assert.equal(invalid.failedItems.length, 1)
  assert.equal(invalid.pageError.field, 'data.list.0.user')
  for (const body of [
    { ok: 0, data }, { ok: 1, data: { total: 99 } }, { ok: 1, data: { ...data, total: '未知' } },
    { ok: 1, data: { ...data, total: 0 } }, { ok: 1, data: { ...data, list: Array(51).fill(hidden) } },
  ]) await assert.rejects(read(body), { reason: 'schema' })
  await assert.rejects(read({ ok: 1, data: { ...data, login: false } }), { code: 'LOGIN_REQUIRED' })
  await assert.rejects(read({ ok: 1, data: { login: 0, total: 0, list: [] } }), { code: 'LOGIN_REQUIRED' })
  await assert.rejects(read({ ok: 1, data, msg: '访问频繁' }), { code: 'WEIBO_RATE_LIMITED' })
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

test('转发和原博指向同一文章时每轮只请求一次，失败可重试，成功后两层都已补全', async () => {
  const id = '2309404080000000000001'
  const post = {
    id: '1', user: { id: uid }, text: '转发正文',
    page_info: { type: 'article', object_id: '1022:' + id },
    retweeted_status: {
      id: '2', user: { id: '3' }, text: '原微博正文',
      page_info: { type: 'article', page_url: 'https://weibo.com/ttarticle/p/show?id=' + id },
    },
  }
  const events = [], calls = []
  const client = new FetchCustomer(async url => {
    calls.push(url.searchParams.get('id'))
    return Response.json(calls.length === 1 ? { ok: 0 } : fixture('article-current'))
  })
  let waits = 0
  const run = input => client.fetchDetail(uid, input, {
    ...options, async beforeRequest() { waits++ }, onEvent: event => events.push(event),
  })
  const failed = await run(post)
  assert.equal(failed.complete, false)
  assert.deepEqual(calls, [id])
  assert.deepEqual(events.map(event => [event.event, event.resourceId]), [['detail_failed', id]])

  const repaired = await run(JSON.parse(failed.raw_json))
  const saved = JSON.parse(repaired.raw_json)
  assert.equal(repaired.complete, true)
  assert.equal(repaired.is_article, 1)
  assert.equal(saved.text, '转发正文')
  assert.equal(saved.retweeted_status.text, '原微博正文')
  assert.equal(saved.article.title, 'Fixture article')
  assert.deepEqual(saved.retweeted_status.article, saved.article)
  assert.equal((await run(saved)).complete, true)
  assert.deepEqual(calls, [id, id])
  assert.equal(waits, 2)
})

test('转发与原文指向同一篇已删除的文章，只请求一次并保留两层列表正文', async () => {
  const id = '1001603714536686389900'
  const page_info = { type: 'article', object_id: '1022:' + id }
  const post = { id: '3714903971781919', user: { id: uid }, text: '转发正文', page_info,
    retweeted_status: { id: '3714858203617936', user: { id: '2' }, text: '分享正文', page_info } }
  const events = [], calls = []
  const client = new FetchCustomer(async url => {
    calls.push(url.searchParams.get('cid'))
    return Response.json({ code: '100010', msg: '原文章已被删除!', data: {} })
  })
  const run = input => client.fetchDetail(uid, input, { ...options, onEvent: event => events.push(event) })
  const row = await run(post)
  const saved = JSON.parse(row.raw_json)
  assert.equal(row.complete, true)
  assert.equal(row.is_article, 0)
  assert.equal(saved.text, '转发正文')
  assert.equal(saved.retweeted_status.text, '分享正文')
  for (const part of [saved, saved.retweeted_status]) {
    assert.equal(part.articleDeleted, true)
    assert.equal(part.article, undefined)
    assert.deepEqual(part.page_info, page_info)
  }
  assert.equal((await run(saved)).complete, true)
  assert.deepEqual(calls, [id])
  assert.deepEqual(events.map(item => [item.event, item.resourceId]), [['article_deleted', id]])
})

test('无权限和作者限制仅标记文章不可见，同一篇文章只请求一次，保留转发及原文', async () => {
  const id = '2309404503157240627764'
  const page_info = { type: 'article', page_url: 'https://card.weibo.com/article/m/show/id/' + id }
  for (const body of [
    { code: '110133', msg: '抱歉，你没有这篇文章的查看权限', data: [] },
    { code: 120001, msg: '博主设置仅展示半年内的微博', data: { article_version: 2 } },
    { code: 120002, msg: '因作者设置，无法查看该文章', data: { article_version: 2, visible_detail: { isVisible: false, visibleType: 13 } } },
    { code: 120003, msg: '抱歉，因管理员设置，您没有这篇文章的查看权限', data: { article_version: 2, visible_detail: { isVisible: false, visibleType: 11 }, query: {} } },
    { code: 120004, msg: '博主设置仅展示一年内的微博', data: { article_version: 2 } },
    { code: '120004', msg: '博主设置仅展示一年内的微博。', data: { article_version: 1 } },
    { code: '120005', msg: '博主设置仅展示三年内的微博', data: { article_version: 2 } },
    { code: 120006, msg: '博主设置仅展示2024以后的微博', data: { article_version: 2 } },
    { code: '120006', msg: '博主设置仅展示2018以后的微博', data: { article_version: 2 } },
  ]) {
    const calls = [], events = []
    const client = new FetchCustomer(async url => {
      calls.push(url.searchParams.get('id'))
      return Response.json(body)
    }, () => ({ response() {}, failure: assert.fail }))
    const run = input => client.fetchDetail(uid, input, { ...options, onEvent: event => events.push(event) })
    const row = await run({ id: '1', user: { id: uid }, text: '转发正文', page_info,
      retweeted_status: { id: '2', user: { id: '3' }, text: '分享正文', page_info } })
    const saved = JSON.parse(row.raw_json)
    assert.equal(row.complete, true)
    assert.equal(row.is_article, 0)
    assert.equal(saved.text, '转发正文')
    assert.equal(saved.retweeted_status.text, '分享正文')
    for (const part of [saved, saved.retweeted_status]) {
      assert.equal(part.articleUnavailable, true)
      assert.equal(part.articleDeleted, undefined)
      assert.equal(part.article, undefined)
      assert.deepEqual(part.page_info, page_info)
    }
    assert.equal((await run(saved)).complete, true)
    assert.deepEqual(calls, [id])
    assert.deepEqual(events, [{ event: 'article_unavailable', uid, postId: '1', detailPostId: '1',
      resourceId: id, code: body.code, message: body.msg }])
  }
})

test('仅客户端可见的文章保留卡片标题与提示，转发和原文共用一次请求，HTML 和 Markdown 只展示一次', async () => {
  const { default: View } = (await import('../../dist/view/weibo.js')).default
  const { renderMarkdownPost } = await import('../../dist/library/weibo-markdown-export.js')
  const id = '2309404080000000000001'
  const msg = '该内容请至客户端查看'
  for (const quoted of [false, true]) {
    const code = quoted ? 500011 : '500011'
    const calls = [], events = []
    const client = new FetchCustomer(async url => {
      calls.push(url.searchParams.get('id'))
      return Response.json({ code, msg, data: { visible_detail: { isVisible: false }, query: { device: '不应入库' } } })
    }, () => ({ response() {}, failure: assert.fail }))
    const page_info = { type: 'article', object_id: '1022:' + id, page_title: quoted ? '示例文章标题' : ' ' }
    const post = { id: '1', user: { id: uid, screen_name: '甲' }, text: '分享正文', created_timestamp_at: 1, page_info }
    if (quoted) post.retweeted_status = { id: '2', user: { id: '3', screen_name: '乙' }, text: '原博正文', page_info }
    const row = await client.fetchDetail(uid, post, { ...options, onEvent: event => events.push(event) })
    assert.equal(row.complete, true)
    assert.doesNotMatch(row.raw_json, /不应入库/)
    const saved = JSON.parse(row.raw_json)
    const title = quoted ? '示例文章标题' : '微博文章'
    for (const part of [saved, saved.retweeted_status].filter(Boolean)) {
      assert.equal(part.articleUnavailable, true)
      assert.deepEqual(part.article, { object_id: id, title, content: msg, clientOnly: true })
    }
    assert.equal((await client.fetchDetail(uid, saved, options)).complete, true)
    assert.deepEqual(calls, [id])
    assert.deepEqual(events, [{ event: 'article_unavailable', uid, postId: '1', detailPostId: '1',
      resourceId: id, code, message: msg }])
    for (const output of [View.render([saved]), renderMarkdownPost(saved)]) {
      assert.match(output, /分享正文/)
      if (quoted) assert.match(output, /原博正文/)
      assert.equal(output.split(title).length, 2)
      assert.equal(output.split(msg).length, 2)
    }
  }
})

test('旧版文章返回成功但正文区只有 120002 权限提示时，保留分享且不记失败', async () => {
  const id = '1001603853762379791477'
  const post = () => ({ id: '1', user: { id: uid }, text: '推荐阅读', page_info: { type: 'article', object_id: '1022:' + id } })
  const notice = '因作者设置，无法查看该文章(120002)'
  const html = '<div class="header">作者</div><div class="WBA_content clearfix">\n\t' + notice + '</div><div class="link"></div>'
  const body = { code: '100000', msg: 'ok', data: { title: null, article: html, config: {} } }
  const events = []
  const run = () => new fetchModule.default(async () => Response.json(body)).fetchDetail(uid, post(), {
    ...options, onEvent: event => events.push(event),
  })
  const row = await run()
  assert.equal(row.complete, true)
  assert.deepEqual(JSON.parse(row.raw_json), { ...post(), articleUnavailable: true })
  assert.deepEqual(events, [{ event: 'article_unavailable', uid, postId: '1', detailPostId: '1',
    resourceId: id, code: '120002', message: '因作者设置，无法查看该文章' }])
  for (const article of [html.replace('WBA_content', 'footer'), html.replace(notice, '引用' + notice),
    html.replace('120002', '120003'), '<div>正常正文</div>']) {
    body.data.article = article
    assert.equal((await run()).complete, false)
    assert.equal(events.at(-1).event, 'detail_failed')
  }
  body.data.title = '常见错误码'
  body.data.article = html
  assert.equal(JSON.parse((await run()).raw_json).article.content, html)
})

test('文章权限限制不掩盖登录失效、限流、异常结构和其他文章错误', async () => {
  const post = () => ({ id: '1', user: { id: uid }, text: '分享',
    page_info: { type: 'article', object_id: '1022:2309404080000000000001' } })
  for (const [msg, code] of [['请重新登录', 'LOGIN_REQUIRED'], ['访问频繁', 'WEIBO_RATE_LIMITED']]) {
    const client = new FetchCustomer(async () => Response.json({ code: 110133, msg, data: [] }))
    await assert.rejects(client.fetchDetail(uid, post(), options), { code })
  }
  for (const invalid of [
    { code: '110133', msg: '服务暂不可用', data: [] },
    { code: '100000', msg: '抱歉，你没有这篇文章的查看权限', data: [] },
    { code: '120002', msg: '因作者设置，无法查看该文章', data: { visible_detail: { isVisible: true } } },
    { code: 120001, msg: '服务暂不可用', data: { article_version: 2 } },
    { code: 120003, msg: '抱歉，因管理员设置，您没有这篇文章的查看权限', data: { visible_detail: { isVisible: true } } },
    { code: 120004, msg: '博主设置仅展示三年内的微博', data: { article_version: 2 } },
    { code: 120004, msg: '博主设置仅展示一年内的微博', data: { article_version: 2, content: '意外的正文' } },
    { code: 120005, msg: '博主设置仅展示三年内的微博', data: { article_version: 2, content: '意外的正文' } },
    { code: 120006, msg: '博主设置仅展示24以后的微博', data: { article_version: 2 } },
    { code: 120006, msg: '博主设置仅展示2024以后的微博', data: {} },
    { code: 500011, msg: '服务暂不可用', data: { visible_detail: { isVisible: false } } },
    { code: 500011, msg: '该内容请至客户端查看', data: { visible_detail: { isVisible: true } } },
    { code: '500011', msg: '该内容请至客户端查看', data: {} },
    { code: 500012, msg: '该内容请至客户端查看', data: { visible_detail: { isVisible: false } } },
  ]) {
    const events = []
    const client = new FetchCustomer(async url => Response.json(url.searchParams.has('cid') ?
      { code: 110133, msg: '抱歉，你没有这篇文章的查看权限', data: [] } : invalid))
    const outer = { ...post(), page_info: { type: 'article', object_id: '1022:1001603714536686389900' },
      retweeted_status: { ...post(), id: '2' } }
    const row = await client.fetchDetail(uid, outer, { ...options, onEvent: event => events.push(event) })
    assert.equal(row.complete, false)
    assert.equal(outer.articleUnavailable, true)
    assert.equal(outer.retweeted_status.articleUnavailable, undefined)
    assert.deepEqual(events.map(item => item.event), ['article_unavailable', 'detail_failed'])
    assert.equal(events[1].error.reason, 'schema')
  }
})

test('删除标记只作用于对应的文章，其他错误继续报告具体异常字段', async () => {
  for (const invalid of [
    { code: '100002', msg: '不是有效的文章对象Id', data: {} },
    { code: '100010', msg: '服务暂不可用', data: {} },
    { code: '100000', msg: '原文章已被删除!', data: {} },
  ]) {
    const events = [], calls = []
    const post = { id: '1', user: { id: uid }, text: '转发',
      page_info: { type: 'article', object_id: '1022:2309404080000000000001' },
      retweeted_status: { id: '2', user: { id: '3' }, text: '分享',
        page_info: { type: 'article', object_id: '1022:1001603714536686389900' } } }
    const client = new FetchCustomer(async url => {
      calls.push(url.pathname)
      return Response.json(url.searchParams.has('cid') ? invalid : { code: 100010, msg: '原文章已被删除！', data: {} })
    })
    const result = await client.fetchDetail(uid, post, { ...options, onEvent: item => events.push(item) })
    assert.equal(result.complete, false)
    assert.equal(post.articleDeleted, true)
    assert.equal(post.retweeted_status.articleDeleted, undefined)
    assert.deepEqual(events.map(item => item.event), ['article_deleted', 'detail_failed'])
    assert.equal(events[1].error.field, 'data.title')
    await client.fetchDetail(uid, JSON.parse(result.raw_json), options)
    assert.deepEqual(calls, ['/article/m/aj/detail', '/article/aj/articleshow', '/article/aj/articleshow'])
  }
})

test('a failed long text does not block either article or the other side of a repost', async () => {
  for (const failedBid of ['outer', 'inner']) {
    const calls = []
    const failures = []
    let retrying = false
    const client = new FetchCustomer(async url => {
      const id = url.searchParams.get('id')
      if (url.pathname.endsWith('/show')) {
        calls.push('show')
        const detail = (bid, idstr) => ({
          mblogid: bid, idstr,
          text: bid === failedBid ? '摘要 ...<span class="expand">展开</span>' : '<p>fixture long text</p>',
        })
        return Response.json({ ok: 1, ...detail('outer', '123'), retweeted_status: detail('inner', '456') })
      }
      calls.push(id)
      if (id === failedBid && !retrying) return Response.json({ ok: 0 })
      return Response.json(fixture(url.pathname.endsWith('/longtext') ? 'longtext-plain' : 'article-current'))
    })
    const post = {
      id: '123', bid: 'outer', user: { id: uid }, isLongText: true, text: '转发摘要',
      page_info: { type: 'article', object_id: '1022:2309404080000000000001' },
      retweeted_status: {
        id: '456', bid: 'inner', user: { id: '4567' }, isLongText: true, text: '原文摘要',
        page_info: { type: 'article', object_id: '1022:2309404080000000000002' },
      },
    }
    const first = await client.fetchDetail(uid, post, { ...options, onEvent: event => failures.push(event) })
    assert.equal(first.complete, false)
    const saved = JSON.parse(first.raw_json)
    assert.equal(saved.article.title, 'Fixture article')
    assert.equal(saved.retweeted_status.article.title, 'Fixture article')
    assert.equal(saved.text, failedBid === 'outer' ? '转发摘要' : '<p>fixture long text</p>')
    assert.equal(saved.retweeted_status.text, failedBid === 'inner' ? '原文摘要' : '<p>fixture long text</p>')
    assert.equal(failures.length, 1)
    assert.equal(failures[0].event, 'detail_failed')
    assert.equal(failures[0].postId, post.id)
    assert.equal(failures[0].detailPostId, failedBid === 'outer' ? '123' : '456')
    assert.equal(failures[0].detailType, 'longtext')
    assert.equal(failures[0].resourceId, failedBid)
    assert.equal(failures[0].error.code, 'WEIBO_UNAVAILABLE')
    assert.deepEqual(calls, ['show', ...(failedBid === 'outer' ? ['outer'] : []), '2309404080000000000001',
      ...(failedBid === 'inner' ? ['inner'] : []), '2309404080000000000002'])
    calls.length = 0
    retrying = true
    const repaired = await client.fetchDetail(uid, saved, options)
    assert.equal(repaired.complete, true)
    assert.deepEqual(calls, [failedBid])
  }
})

test('新浪博客、36 氪及带数字 id 的站外卡片保留原文，不占用请求间隔或记为失败', async () => {
  const external = (prefix, url) => ({
    type: 'article', object_type: 'article', object_id: prefix + ':0123456789abcdef0123456789abcdef',
    page_url: 'sinaweibo://browser?url=' + encodeURIComponent(url) + '&share_menu=1',
  })
  const blog = external('1017', 'http://blog.sina.com.cn/s/blog_example.html?ref=weibocard')
  const news = external('1005001', 'http://www.36kr.com/p/123456.html')
  const direct = { type: 'article', page_url: 'https://example.invalid/story?id=2309404080000000000001' }
  const post = { id: '123', user: { id: uid }, text: '博文分享 http://t.cn/example' }
  const client = new FetchCustomer(async () => assert.fail('站外文章不应触发请求'))
  for (const entry of [
    { ...post, page_info: blog },
    { ...post, page_info: news, retweeted_status: { id: '456', user: { id: '2' }, text: '原博', page_info: news } },
    { ...post, page_info: direct },
  ]) {
    const original = structuredClone(entry)
    const events = []
    assert.equal(fetchModule.isComplete(entry), true)
    const row = await client.fetchDetail(uid, entry, {
      ...options, beforeRequest: async () => assert.fail('站外文章不应占用请求间隔'), onEvent: event => events.push(event),
    })
    assert.equal(row.complete, true)
    assert.equal(row.is_article, 0)
    assert.deepEqual(JSON.parse(row.raw_json), original)
    assert.ok(!events.some(event => event.event === 'detail_failed'))
  }
})

test('分享卡、普通微博页和冒充微博域名的链接不会触发文章请求', async () => {
  const id = '2309773944913816403174'
  const object_id = '1022:' + id
  const canvas = 'sinaweibo://wbcanvas?object_id=' + object_id
  const share = {
    id: '1', user: { id: uid }, text: '分享 http://t.cn/example',
    url_struct: [{ ori_url: canvas, long_url: 'http://www.guokr.com/article/437086/' }],
  }
  const client = new FetchCustomer(async () => assert.fail('不应调用文章接口'))
  for (const page_url of [
    canvas, undefined, 'https://t.cn/example', 'https://weibo.com/p/' + id,
    'https://weibo.com/u/' + id, 'https://weibo.com/other?id=' + id,
    'https://weibo.com.example.org/ttarticle/p/show?id=' + id,
    'https://card.weibo.com@other.example/article/m/show/id/' + id,
    'https://other.weibo.com/ttarticle/p/show?id=' + id,
    'sinaweibo://articlebrowser?object_id=' + object_id + '&url=' + encodeURIComponent('https://other.example/?id=' + id),
  ]) {
    const post = { ...share, page_info: { type: 'article', object_id, page_url, media_info: { url: 'http://weibo.com/p/' + id } } }
    assert.ok(fetchModule.isComplete(post), page_url)
    const row = await client.fetchDetail(uid, post, {
      ...options, beforeRequest: async () => assert.fail('不应占用请求间隔'), onEvent: () => assert.fail('不应记为失败'),
    })
    assert.equal(row.is_article, 0)
    assert.equal(row.raw_json, JSON.stringify(post))
  }
})

test('只解析微博文章入口的 ID，支持原生深链、旧版链接和带站外来源的微博副本', async () => {
  const id = '2309634901660635038339'
  const article = 'https://weibo.com/ttarticle/x/m/show#/id=' + id + '&_wb_client_=1'
  const scheme = 'sinaweibo://articlebrowser?object_id=1022%3A' + id + '&url=' + encodeURIComponent(article)
  const calls = []
  const client = new FetchCustomer(async url => {
    calls.push([url.hostname, url.searchParams.get('id')])
    return Response.json(fixture('article-current'))
  })
  for (const page_url of [
    scheme, 'https://m.weibo.cn/feature/applink?scheme=' + encodeURIComponent(scheme),
    'sinaweibo://articlebrowser?object_id=1022%3A' + id,
    'https://www.weibo.com/ttarticle/p/show?id=' + id,
    '//weibo.com/ttarticle/x/m/show/id/' + id,
    'https://card.weibo.com/article/m/show/id/' + id,
    'https://card.weibo.com/article/h5/s#cid=' + id,
    'https://media.weibo.cn/article?object_id=1022%3A' + id,
  ]) {
    const post = { id: '1', user: { id: uid }, text: '转发',
      url_struct: [{ page_id: id, long_url: 'https://mp.weixin.qq.com/s/example' }],
      retweeted_status: { id: '2', user: { id: '2' }, text: '分享', page_info: { type: 'article', page_id: id, page_url } } }
    const row = await client.fetchDetail(uid, post, options)
    assert.equal(row.complete, true)
    assert.deepEqual(calls.splice(0), [['card.weibo.com', id]], page_url)
    assert.equal(post.retweeted_status.article.title, 'Fixture article')
  }
})

test('转发时仅从外层链接中选择与原博卡片匹配的长地址', async () => {
  const id = '2309404080000000000001'
  const object_id = '1022:' + id
  const page_url = 'sinaweibo://wbcanvas?object_id=' + object_id
  const calls = []
  const client = new FetchCustomer(async url => {
    calls.push(url.searchParams.get('id'))
    return Response.json(fixture('article-current'))
  })
  for (const match of [{ actionlog: { oid: object_id } }, { ori_url: page_url }, { page_id: id }]) {
    const post = { id: '1', user: { id: uid }, text: '转发',
      url_struct: [
        { page_id: '9999', long_url: 'https://example.org/story' },
        { ...match, long_url: 'https://weibo.com/ttarticle/p/show?id=' + id },
      ],
      retweeted_status: { id: '2', user: { id: '2' }, text: '分享',
        page_info: { type: 'article', page_id: id, object_id, page_url } } }
    await client.fetchDetail(uid, post, options)
    assert.deepEqual(calls.splice(0), [id])
    assert.equal(post.retweeted_status.article.title, 'Fixture article')
  }
})

test('转发层有外链时仍补全微博长文和原博中的微博文章', async () => {
  const calls = []
  const client = new FetchCustomer(async url => {
    calls.push(url.searchParams.get('id'))
    return Response.json(fixture(url.pathname.endsWith('/longtext') ? 'longtext-plain' : 'article-current'))
  })
  const post = {
    id: '123', bid: 'outer', user: { id: uid }, text: '摘要', isLongText: true,
    page_info: { type: 'article', page_url: 'https://example.invalid/share' },
    retweeted_status: {
      id: '456', user: { id: '2' }, text: '微博文章',
      page_info: { type: 'article', object_id: '1022:2309404080000000000001' },
    },
  }
  assert.equal(fetchModule.isComplete(post), false)
  const row = await client.fetchDetail(uid, post, options)
  const saved = JSON.parse(row.raw_json)
  assert.deepEqual(calls, ['outer', '2309404080000000000001'])
  assert.equal(saved.text, '<p>fixture long text</p>')
  assert.equal(saved.retweeted_status.article.title, 'Fixture article')
  assert.equal(fetchModule.isComplete(saved), true)
  assert.equal(row.complete, true)
})

test('无法解析 ID 的微博文章按层保留失败记录，不因 ID 都为空而合并', async () => {
  const post = {
    id: '123', user: { id: uid }, text: '微博文章',
    page_info: { type: 'article', object_id: '1022:unknown', page_url: 'https://card.weibo.com/article/m/show/id/unknown' },
    retweeted_status: { id: '456', user: { id: '2' }, text: '原博文章',
      page_info: { type: 'article', page_url: 'https://weibo.com/ttarticle/p/show?id=invalid' } },
  }
  const client = new FetchCustomer(async () => assert.fail('缺少有效文章 ID 时不应发送请求'))
  const events = []
  assert.equal(fetchModule.isComplete(post), false)
  const row = await client.fetchDetail(uid, post, { ...options, onEvent: event => events.push(event) })
  assert.equal(row.complete, false)
  assert.deepEqual(events.map(event => event.detailPostId), ['123', '456'])
  assert.equal(events[0].event, 'detail_failed')
  assert.equal(events[0].detailType, 'article')
  assert.equal(events[0].error.reason, 'invalid_input')
})

test('article responses accept string success codes but reject other codes', async () => {
  for (const code of ['100000', '100001']) {
    const client = new FetchCustomer(async () => Response.json({ ...fixture('article-current'), code }))
    const post = { id: '1', user: { id: uid }, text: '文章', page_info: { type: 'article', object_id: '1022:2309404080000000000001' } }
    const row = await client.fetchDetail(uid, post, options)
    assert.equal(row.complete, code === '100000')
    assert.equal(row.is_article, Number(code === '100000'))
  }
})

test('after an article failure a nested rate limit still interrupts the backup', async () => {
  const calls = []
  const events = []
  const client = new FetchCustomer(async url => {
    calls.push(url.pathname)
    return Response.json(calls.length === 1 ? { ok: 0 } : { ok: 0, msg: '访问频繁' })
  })
  const post = {
    id: '123', user: { id: uid }, text: '分享文章',
    page_info: { type: 'article', object_id: '1022:2309404080000000000001' },
    retweeted_status: { id: '456', bid: 'original', user: { id: '4567' }, isLongText: true, text: '原文摘要' },
  }
  await assert.rejects(client.fetchDetail(uid, post, { ...options, onEvent: event => events.push(event) }),
    { code: 'WEIBO_RATE_LIMITED' })
  assert.deepEqual(calls, ['/article/m/aj/detail', '/ajax/statuses/longtext'])
  assert.equal(events.length, 1)
  assert.equal(events[0].detailType, 'article')
  assert.equal(events[0].resourceId, '2309404080000000000001')
})

test('空全文或明确的 HTTP 400 权限提示保留列表摘要，原博和转发都不再补抓或显示展开按钮', async () => {
  const { default: View } = (await import('../../dist/view/weibo.js')).default
  const { archiveSearchText } = await import('../../dist/library/archive-search-text.js')
  for (const [status, body] of [
    [200, { ok: 1, data: {} }],
    [400, { ok: 0, message: '暂无查看权限' }],
    [400, { ok: '0', message: '暂无查看权限。' }],
  ]) for (const quoted of [false, true]) {
    const events = []
    let requests = 0
    const client = new FetchCustomer(async () => {
      requests++
      return Response.json(body, { status })
    })
    const target = { id: '123', bid: 'ABC', user: { id: uid, screen_name: '甲' }, isLongText: true,
      isMarkdown: true, text: '可见的摘要 ...<span class="expand">展开</span>', created_timestamp_at: 1 }
    const post = quoted ? { ...target, id: '456', bid: 'DEF', text: '转发', isMarkdown: false,
      isLongText: false, retweeted_status: target } : target
    const first = await client.fetchDetail(uid, post, { ...options, onEvent: event => events.push(event) })
    assert.equal(first.complete, true)
    assert.deepEqual(events, [{ event: 'longtext_unavailable', uid, postId: post.id, detailPostId: target.id, resourceId: 'ABC' }])
    const saved = JSON.parse(first.raw_json)
    assert.equal((saved.retweeted_status ?? saved).longTextUnavailable, true)
    assert.equal((saved.retweeted_status ?? saved).longTextLoaded, false)
    assert.equal((await client.fetchDetail(uid, saved, options)).complete, true)
    assert.equal(requests, 1)
    const html = View.render([saved])
    assert.match(html, /可见的摘要/)
    assert.doesNotMatch(html, /展开|全文待补全/)
    assert.equal(archiveSearchText(saved)[quoted ? 'quote' : 'body'], '可见的摘要 ...')
  }
})

test('仅长文接口的明确 HTTP 400 权限提示可跳过，其余错误保留失败和原始响应', async () => {
  const denied = { ok: 0, message: '暂无查看权限' }
  for (const [status, body] of [
    [200, denied], [403, denied], [500, denied], [400, { ...denied, ok: 1 }],
    [400, { ...denied, message: '服务不可用' }], [400, { ...denied, data: { login: false } }],
    [400, '<html>拒绝访问</html>'],
  ]) {
    const rawBody = typeof body === 'string' ? body : JSON.stringify(body)
    const client = new FetchCustomer(async () => new Response(rawBody, { status }))
    const post = { id: '1', bid: 'ABC', user: { id: uid }, isLongText: true, text: '摘要' }
    const events = []
    const result = await client.fetchDetail(uid, post, { ...options, onEvent: event => events.push(event) })
    assert.equal(result.complete, false)
    assert.equal(post.longTextUnavailable, undefined)
    assert.deepEqual(events.map(event => event.event), ['detail_failed'])
    assert.equal(events[0].error.reason, status === 200 ? 'schema' : 'http')
    assert.equal(events[0].error.httpStatus, status)
    assert.equal(events[0].error.rawBody, rawBody)
  }
  const client = new FetchCustomer(async () => Response.json(denied, { status: 400 }))
  await assert.rejects(client.fetchWorkbenchPage(uid, page, options), { reason: 'http', httpStatus: 400 })
})

test('其他异常全文响应仍可重试', async () => {
  for (const body of [{ ok: 0, data: {} }, { ok: 1 }, { ok: 1, data: null }, { ok: 1, data: [] },
    { ok: 1, data: { unknown: true } }, { ok: 1, data: { longTextContent: '' } }]) {
    const client = new FetchCustomer(async () => Response.json(body))
    const post = { id: '123', bid: 'ABC', user: { id: uid }, isLongText: true, text: '摘要' }
    const events = []
    const result = await client.fetchDetail(uid, post, { ...options, onEvent: event => events.push(event) })
    assert.equal(result.complete, false)
    assert.equal(events[0].event, 'detail_failed')
  }
})

test('only the structured expand control requests a missing long text, including incorrect flags', async () => {
  const text = '内容 ...<span class="expand">展开</span>'
  const post = { id: '1', bid: 'One', user: { id: uid }, text, isLongText: false, longTextLoaded: true }
  const calls = []
  const client = new FetchCustomer(async url => {
    calls.push(url.searchParams.get('id'))
    return Response.json({ ok: 1, data: { longTextContent: calls.length === 1 ? text : '正文中写着展开' } })
  })
  assert.equal((await client.fetchDetail(uid, post, options)).complete, false)
  assert.equal((await client.fetchDetail(uid, post, options)).complete, true)
  assert.equal(post.text, '正文中写着展开')
  await client.fetchDetail(uid, { ...post, text: '接下来展开', longTextLoaded: false }, options)
  assert.deepEqual(calls, ['One', 'One'])
})

test('unrelated quoted ID in show falls back to the exact missing long text only', async () => {
  const post = {
    id: '100', bid: 'Outer', user: { id: uid }, text: '摘要', isLongText: true,
    retweeted_status: { id: '101', bid: 'Inner', user: { id: '2' }, text: '原文摘要', isLongText: true },
  }
  const calls = []
  const client = new FetchCustomer(async url => {
    calls.push(url.pathname + ':' + url.searchParams.get('id'))
    if (calls.length === 1) return Response.json({
      ok: 1, idstr: post.id, mblogid: post.bid, text: '转发全文',
      retweeted_status: { idstr: '102', mblogid: 'Inner', text: '别的微博' },
    })
    return Response.json(fixture('longtext-plain'))
  })
  const result = await client.fetchDetail(uid, post, options)
  assert.equal(result.complete, true)
  assert.equal(post.text, '转发全文')
  assert.equal(post.retweeted_status.text, '<p>fixture long text</p>')
  assert.deepEqual(calls, ['/ajax/statuses/show:Outer', '/ajax/statuses/longtext:Inner'])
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
