import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import apiModule from '../../dist/api/weibo.js'
import fetchModule from '../../dist/command/fetch/customer.js'
import { createDiagnostics } from '../../dist/workbench/diagnostics.js'

const signal = new AbortController().signal
const page = { startAt: 1293811200, endAt: 1325347199, page: 1 }

async function setup(t) {
  const directory = await mkdtemp(join(process.cwd(), '.stablog-request-log-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const id = randomUUID()
  const diagnostics = createDiagnostics(directory)
  const folder = join(directory, 'diagnostics', id)
  return {
    diagnostics, id, folder,
    client: request => new apiModule.default(request, diagnostics.traceRequest(id)),
    async entries(name) {
      return (await readFile(join(folder, name), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    },
    async failure(client) {
      await assert.rejects(client.searchProfile('123', page, signal), error => {
        diagnostics.record(id, { event: 'job_failed', phase: 'fetch', error })
        return true
      })
    },
  }
}

test('a single failure log line reproduces a large response without losing IDs or requiring a retry', async t => {
  const { diagnostics, id, folder, client, entries, failure } = await setup(t)
  const fixture = JSON.parse(await readFile(new URL('../fixtures/weibo/search-profile.redacted.json', import.meta.url), 'utf8'))
  const list = Array.from({ length: 50 }, (_, i) => ({
    ...fixture.data.list[0], retweeted_status: undefined, text: '长文'.repeat(800),
    idstr: String(9007199254740993n + BigInt(i)), mid: [2, 32].includes(i) ? '-2' : '123',
  }))
  const rawBody = JSON.stringify({ ok: 1, data: { total: 420, list } }, null, 2)
  let calls = 0
  await failure(client(async () => {
    calls++
    return new Response(rawBody)
  }))
  assert.equal(calls, 1)
  const [replay] = await entries('failures.jsonl')
  assert.equal(replay.rawBody, rawBody)
  assert.equal(replay.query.uid, '123')
  assert.equal(replay.query.page, '1')
  assert.equal(replay.query.count, '50')
  assert.equal(replay.headers.referer, 'https://weibo.com/u/123')
  assert.equal(replay.environment.node, process.version)
  assert.equal(replay.error.field, 'data.list.2.mid')
  assert.equal(replay.error.fieldValue, '-2')
  assert.equal(replay.error.recordId, list[2].idstr)
  assert.equal(replay.error.issueCount, 2)
  assert.equal(replay.error.otherIssues[0].recordId, list[32].idstr)
  assert.equal(replay.error.otherIssues[0].field, 'data.list.32.mid')
  assert.deepEqual(replay.result, { format: 'json', bytes: Buffer.byteLength(rawBody), ok: 1, total: 420, listCount: 50 })
  assert.equal(replay.responseFile, replay.requestId + '.txt')
  assert.equal(await readFile(join(folder, replay.responseFile), 'utf8'), rawBody)
  const log = await diagnostics.logs(id)
  assert.ok(Buffer.byteLength(log.text) < 65536)
  assert.deepEqual(log.text.trim().split('\n').map(line => JSON.parse(line).event), ['request', 'response', 'job_failed'])
  const offline = new apiModule.default(async url => {
    assert.equal(url.href, replay.url)
    return new Response(replay.rawBody, { status: replay.httpStatus })
  })
  await assert.rejects(offline.searchProfile(replay.query.uid, page, signal), { field: replay.error.field, fieldValue: '-2' })
})

test('developer mode shares a single raw file between response and schema failure', async t => {
  const { diagnostics, folder, client, entries, failure } = await setup(t)
  diagnostics.setDeveloper(true)
  await failure(client(async () => Response.json({ ok: 1, data: { total: 4 } })))
  const [, response, failed] = await entries('events.jsonl')
  assert.equal(response.responseFile, failed.responseFile)
  assert.equal(failed.error.field, 'data.list')
  assert.equal(failed.error.fieldValue, '（缺少此字段）')
  assert.deepEqual((await readdir(folder)).filter(file => file.endsWith('.txt')), [response.responseFile])
})

test('older logs recover field values for both the UI and DSH without rewriting any events', async t => {
  const { diagnostics, folder, id } = await setup(t)
  const responseFile = randomUUID() + '.txt'
  const post = { idstr: '9007199254740993', mid: '-1', text: '文'.repeat(4000) }
  const raw = JSON.stringify({ ok: 1, data: { total: 420, list: [post, post] } })
  const event = { jobId: id, event: 'job_failed', error: { field: 'data.list.0.mid' }, responseFile }
  const text = JSON.stringify(event) + '\n'
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'events.jsonl'), text)
  await writeFile(join(folder, responseFile), raw)
  const logs = await diagnostics.logs(id)
  const saved = logs.evidence[id + '/' + responseFile]
  assert.deepEqual(saved.error, { fieldValue: '-1', recordId: post.idstr })
  assert.equal(saved.result.listCount, 2)
  assert.equal(saved.result.total, 420)
  assert.equal(logs.text, text)
  assert.match((await diagnostics.report(id, {}, {})).prompt, /"fieldValue":"-1"/)
  assert.equal(await readFile(join(folder, 'events.jsonl'), 'utf8'), text)
})

test('stopping a backup while waiting for the response does not create a failure log', async t => {
  const { client, folder, entries } = await setup(t)
  const controller = new AbortController()
  const api = client(async () => {
    controller.abort(new Error('paused'))
    throw controller.signal.reason
  })
  await assert.rejects(api.searchProfile('123', page, controller.signal), /paused/)
  assert.deepEqual((await entries('events.jsonl')).map(row => row.event), ['request'])
  assert.deepEqual(await readdir(folder), ['events.jsonl'])
})

test('长文无权限和仅客户端可见的文章保留请求结果，不写失败日志，其他 HTTP 400 仍可复盘', async t => {
  const { diagnostics, id, folder, entries } = await setup(t)
  const articleId = '2309404080000000000001'
  const post = { id: '1', bid: 'ABC', user: { id: '123' }, isLongText: true, text: '可见摘要',
    page_info: { type: 'article', object_id: '1022:' + articleId } }
  const options = { signal, async beforeRequest() {}, onEvent: event => diagnostics.record(id, event) }
  const client = new fetchModule.default(async url => {
    if (url.pathname === '/article/m/aj/detail') {
      return Response.json({ code: 500011, msg: '该内容请至客户端查看', data: { visible_detail: { isVisible: false } } })
    }
    return Response.json({ ok: 0, message: url.searchParams.get('id') === 'ABC' ? '暂无查看权限' : '错误参数' }, { status: 400 })
  }, diagnostics.traceRequest(id))
  assert.equal((await client.fetchDetail('123', post, options)).complete, true)
  const log = await entries('events.jsonl')
  assert.deepEqual(log.map(row => row.event), [
    'request', 'response', 'longtext_unavailable', 'request', 'response', 'article_unavailable',
  ])
  assert.partialDeepStrictEqual(log[1], { requestId: log[0].requestId, httpStatus: 400, outcome: 'unavailable',
    result: { ok: 0, message: '暂无查看权限' } })
  assert.partialDeepStrictEqual(log[4], { requestId: log[3].requestId, httpStatus: 200,
    result: { code: 500011, message: '该内容请至客户端查看' } })
  assert.deepEqual(await readdir(folder), ['events.jsonl'])

  const other = { id: '2', bid: 'DEF', user: { id: '123' }, isLongText: true, text: '另一条摘要' }
  assert.equal((await client.fetchDetail('123', other, options)).complete, false)
  const failures = await entries('failures.jsonl')
  assert.equal(failures.length, 1)
  assert.partialDeepStrictEqual(failures[0], { event: 'request_failed', query: { id: 'DEF' }, httpStatus: 400,
    error: { reason: 'http' } })
  assert.deepEqual(JSON.parse(failures[0].rawBody), { ok: 0, message: '错误参数' })
  assert.partialDeepStrictEqual((await entries('events.jsonl')).at(-1), {
    event: 'detail_failed', requestId: failures[0].requestId, postId: '2',
  })
})

test('HTTP, malformed JSON and transport errors retain one failure per request with accurate bodies', async t => {
  const { client, entries, failure } = await setup(t)
  const html = '<html>Service unavailable</html>'
  const limited = '{"ok":0, "msg":"访问频繁"}'
  await failure(client(async () => new Response(html)))
  await failure(client(async () => {
    throw Object.assign(new Error('访问频繁'), { code: 'WEIBO_RATE_LIMITED', httpStatus: 429, rawBody: limited })
  }))
  await failure(client(async () => { throw new Error('connection reset') }))
  const records = await entries('failures.jsonl')
  assert.deepEqual(records.map(record => record.rawBody), [html, limited, null])
  assert.equal(records[0].result.format, 'text')
  assert.equal(records[0].error.reason, 'invalid_json')
  assert.equal(records[1].httpStatus, 429)
  assert.equal(records[1].result.message, '访问频繁')
  assert.equal(records[2].error.reason, 'network')
  assert.equal(records[2].error.cause.message, 'connection reset')
  assert.equal(records[2].responseFile, undefined)
  const failed = (await entries('events.jsonl')).filter(row => row.event === 'job_failed')
  assert.deepEqual(failed.map(row => row.requestId), records.map(row => row.requestId))
  assert.equal(new Set(failed.map(row => row.requestId)).size, 3)
})
