import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import { startWorkbench } from '../../dist/workbench/server.js'

function fixture(name) {
  return JSON.parse(readFileSync(new URL(`../fixtures/weibo/${name}.redacted.json`, import.meta.url), 'utf8'))
}

test('daily workbench backups reconcile changed IDs, preview saved posts and retain offline HTML books', async t => {
  const temp = resolve('tmp')
  await mkdir(temp, { recursive: true })
  const dataDir = await mkdtemp(join(temp, 'stablog-date-backup-'))
  const token = 'c'.repeat(64)
  const date = '2017-02-01'
  const profile = fixture('profile-info')
  const uid = profile.data.user.idstr
  const search = fixture('search-profile')
  const emptyPage = () => ({ ...search, data: { ...search.data, list: [] } })
  const original = search.data.list[0]
  const quoted = original.retweeted_status
  const expand = ' ...<span class="expand">展开</span>'
  original.isLongText = true
  original.text = '转发摘要' + expand
  quoted.isLongText = true
  quoted.text = '原文摘要' + expand
  const fullTexts = new Map([
    [original.mblogid, '<p>转发者的完整评论</p>'],
    [quoted.mblogid, '<p>被转发微博的完整正文</p>'],
  ])
  const requestedTexts = []
  let pendingHtml
  let articleAttempts = 0
  const queries = []
  let failPageTwo = false
  const badBody = '{"ok":1,"data":{"total":51,"list":"非数组，原始响应 9000000001"}}'
  const identity = { state: 'authenticated', uid: '9000000001' }
  let loginChecks = 0
  const authFactory = () => ({
    status: () => identity,
    async check() {
      loginChecks++
      return identity
    },
    async dispose() {},
    async request(url) {
      switch (url.pathname) {
        case '/ajax/profile/info': return Response.json(profile)
        case '/ajax/statuses/searchProfile': {
          queries.push(url.searchParams)
          const page = Number(url.searchParams.get('page'))
          if (failPageTwo && page === 2) return new Response(badBody)
          return Response.json(page > Math.ceil(search.data.total / 50) ? emptyPage() : search)
        }
        case '/ajax/statuses/show': {
          // Capture the actual preview while both summaries are committed and
          // the first long-text response is still in flight.
          if (!requestedTexts.length) pendingHtml = (await (await api(`/api/archives/${uid}/preview`)).json()).html
          const bid = url.searchParams.get('id')
          requestedTexts.push(bid)
          assert.deepEqual(Object.fromEntries(url.searchParams), { id: original.mblogid, locale: 'zh-CN', isGetLongText: 'true' })
          return Response.json({
            ok: 1, idstr: original.idstr, mblogid: bid, text: fullTexts.get(bid), text_raw: '转发者的完整评论',
            retweeted_status: {
              idstr: quoted.idstr, mblogid: quoted.mblogid, text: fullTexts.get(quoted.mblogid), text_raw: '被转发微博的完整正文',
            },
          })
        }
        case '/article/m/aj/detail':
          if (++articleAttempts === 1) return Response.json({ ok: 0, msg: '访问频繁' })
          return Response.json(fixture('article-current'))
        default: assert.fail(`Unexpected API request to ${url.pathname}`)
      }
    },
  })
  const previousDataDir = process.env.STABLOG_DSH_DATA_DIR
  let service
  let database
  t.after(async () => {
    database?.close()
    await service?.close()
    if (previousDataDir === undefined) delete process.env.STABLOG_DSH_DATA_DIR
    else process.env.STABLOG_DSH_DATA_DIR = previousDataDir
    await rm(dataDir, { recursive: true, force: true })
  })
  const localFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', () => assert.fail('Only the local workbench should be contacted'))
  const waitingId = randomUUID()
  const jobConfig = JSON.stringify({ configList: [{ uid }], fetchStartDate: date, fetchEndDate: date, imageQuilty: 'none', exportPdf: false, exportHtml: true })
  const seed = new Database(join(dataDir, 'stablog.sqlite'))
  try {
    seed.exec(readFileSync(new URL('../../dist/command/init.sql', import.meta.url), 'utf8'))
    seed.prepare(`INSERT INTO backup_job (id, status, phase, config, login_uid, account_uid, created_at, updated_at)
      VALUES (?, 'waiting_login', 'fetch', ?, ?, ?, 1, 1)`).run(waitingId, jobConfig, identity.uid, uid)
    seed.prepare(`INSERT INTO backup_target (job_id, account_uid, sequence, stage)
      VALUES (?, ?, 0, 'pending')`).run(waitingId, uid)
  } finally {
    seed.close()
  }
  service = await startWorkbench(dataDir, token, authFactory, 0)
  database = new Database(join(dataDir, 'stablog.sqlite'), { readonly: true })
  const api = (path, init = {}) => localFetch(`http://127.0.0.1:${service.port}${path}`, {
    ...init, headers: { 'x-stablog-session': token, 'content-type': 'application/json' },
  })

  await t.test('startup, status polling and successful login checks leave waiting jobs idle', async () => {
    async function assertWaiting() {
      const { auth, jobs } = await (await api('/api/state')).json()
      assert.deepEqual(auth, identity)
      assert.equal(jobs.find(job => job.id === waitingId)?.status, 'waiting_login')
    }
    await assertWaiting()
    assert.equal(loginChecks, 1)
    assert.deepEqual(await (await api('/api/login/check', { method: 'POST' })).json(), identity)
    await assertWaiting()
    assert.equal(loginChecks, 2)
    assert.deepEqual(queries, [])
  })

  async function backupDay(retryUrl) {
    const result = await api(retryUrl ?? '/api/jobs', {
      method: 'POST',
      body: retryUrl ? undefined : jobConfig,
    })
    assert.equal(result.status, 201)
    const { id } = await result.json()
    for (let attempt = 0; attempt < 200; attempt++) {
      const { jobs } = await (await api('/api/state')).json()
      const job = jobs.find(candidate => candidate.id === id)
      if (job.status === 'waiting_network' && articleAttempts === 1) {
        assert.deepEqual(job.targets[0].longText, { total: 2, completed: 2, failed: 0 })
        assert.deepEqual(job.targets[0].article, { total: 1, completed: 0, failed: 0 })
        const preview = (await (await api('/api/archives/' + uid + '/preview')).json()).html
        assert.match(preview, /被转发微博的完整正文/)
        assert.doesNotMatch(preview, /全文待补全/)
        await api('/api/jobs/' + id + '/resume', { method: 'POST' })
        continue
      }
      if (job.status === 'queued' || job.status === 'running') {
        await delay(50)
        continue
      }
      assert.equal(job.status, 'complete', job.error)
      assert.equal(job.targets[0].verifiedPosts, 1)
      assert.equal(job.pendingErrors, 0)
      return job
    }
    assert.fail('Backup did not finish')
  }

  const first = await backupDay()
  assert.equal(first.targets[0].addedPosts, 1)
  assert.deepEqual(requestedTexts, [original.mblogid])
  assert.equal(articleAttempts, 2)
  assert.deepEqual(first.targets[0].longText, { total: 2, completed: 2, failed: 0 })
  assert.deepEqual(first.targets[0].article, { total: 1, completed: 1, failed: 0 })
  assert.match(pendingHtml, /转发摘要/)
  assert.match(pendingHtml, /原文摘要/)
  assert.equal(pendingHtml.match(/全文待补全/g)?.length, 2)
  assert.doesNotMatch(pendingHtml, /<span\b[^>]*class="expand"/)
  const stored = database.prepare('SELECT * FROM total_mblog WHERE id = ?').get(original.idstr)
  assert.equal(stored.account_uid, uid)
  assert.equal(stored.post_publish_at, Date.parse('2017-02-01T12:34:56+08:00') / 1000)
  const post = JSON.parse(stored.raw_json)
  assert.equal(post.text, fullTexts.get(original.mblogid))
  assert.equal(post.raw_text, '转发者的完整评论')
  assert.equal(post.retweeted_status.text_raw, '被转发微博的完整正文')
  assert.equal(post.retweeted_status.text, fullTexts.get(quoted.mblogid))
  assert.equal(post.retweeted_status.article.title, 'Fixture article')
  assert.equal(database.prepare('SELECT count(*) FROM pending_detail').pluck().get(), 0)
  const preview = '/api/archives/' + uid + '/preview?ids=' + original.idstr
  assert.match((await (await api(preview)).json()).html, /被转发微博的完整正文/)
  assert.equal((await (await api(preview.replace(uid, '42'))).json()).html, '')
  assert.equal((await api(preview + ',oops')).status, 400)
  assert.equal((await api(preview + (',' + original.idstr).repeat(20))).status, 400)

  const rangePath = jobId => `/api/jobs/${jobId}/ranges/${uid}`
  const tree = async jobId => (await (await api(rangePath(jobId))).json()).ranges
  const [range] = await tree(first.id)
  assert.deepEqual([range.parentId, range.startDate, range.endDate, range.state], [null, date, date, 'verified'])
  assert.equal((await api(`/api/jobs/${first.id}/ranges/42`)).status, 404)
  const retryUrl = `${rangePath(first.id)}/${range.id}/retry`
  assert.equal((await api(retryUrl)).status, 404)
  assert.equal((await api(retryUrl.replace(uid, '42'), { method: 'POST' })).status, 404)
  function bookFolder(job) {
    const [artifact] = job.artifacts
    const folder = database.prepare('SELECT archive_path FROM backup_artifact WHERE job_id = ? AND id = ?')
      .pluck().get(job.id, artifact.id)
    assert.ok(isAbsolute(folder))
    assert.equal(basename(folder), artifact.filename)
    return folder
  }
  const firstFolder = bookFolder(first)
  const firstBook = () => ['index.html', `html/${date}.html`].map(name => readFileSync(join(firstFolder, name)))
  const beforeRetry = firstBook()

  // Same total, different visible ID. A third run must also be idempotent.
  const id = '9012345678901234567'
  search.data.list = [{
    ...original, id, idstr: id, mid: id, mblogid: 'EtFixture02', text: '新增的微博', isLongText: false, retweeted_status: null,
  }]
  const retry = await backupDay(retryUrl)
  assert.notEqual(retry.id, first.id)
  assert.equal(retry.targets[0].addedPosts, 1)
  assert.deepEqual(await tree(first.id), [{ ...range, retryJobId: retry.id }])
  assert.notEqual(bookFolder(retry), firstFolder)
  assert.deepEqual(firstBook(), beforeRetry)
  const last = await backupDay()
  assert.equal(last.targets[0].addedPosts, 0)
  const daily = (id, month) => api(`/api/jobs/${id}/daily/${uid}?month=${month}`)
  const reportDay = await (await daily(last.id, '2017-02')).json()
  assert.deepEqual(reportDay.days, [{ date, expected: 1, observed: 1, localCount: 2, status: 'verified' }])
  assert.equal(reportDay.ranges[0].pages, 0)
  assert.equal(reportDay.ranges[0].reused, true)
  assert.equal(reportDay.ranges[0].observed, 1)
  assert.equal((await daily(last.id, '2017-13')).status, 400)
  assert.deepEqual(queries.map(p => p.get('page')), ['1', '2', '1', '2'])
  for (const params of queries) {
    assert.equal(params.get('uid'), uid)
    assert.equal(Number(params.get('starttime')), Date.parse('2017-02-01T00:00:00+08:00') / 1000)
    assert.equal(Number(params.get('endtime')), Date.parse('2017-02-01T23:59:59+08:00') / 1000)
  }
  assert.deepEqual(database.prepare('SELECT id FROM total_mblog ORDER BY id').pluck().all(), [original.idstr, id])
  const { total, html } = await (await api(`/api/archives/${uid}/preview`)).json()
  assert.equal(total, 2)
  assert.match(html, /Fixture article body/)
  assert.match(html, /新增的微博/)

  assert.equal(last.artifacts.length, 1)
  const [archive] = last.artifacts
  assert.ok(archive.filename.endsWith(`(${date}~${date})`))
  const download = await api(`/api/artifacts/${last.id}/${archive.id}`)
  assert.equal(download.status, 409)
  assert.equal(download.headers.get('content-disposition'), null)
  assert.equal((await api(`/api/artifacts/${last.id}/all`)).status, 409)
  const folder = bookFolder(last)
  const exported = readFileSync(join(folder, 'html', date + '.html'), 'utf8')
  for (const page of [html, exported]) {
    assert.match(page, /转发者的完整评论/)
    assert.match(page, /被转发微博的完整正文/)
    assert.doesNotMatch(page, /全文待补全|转发摘要|原文摘要|<span\b[^>]*class="expand"/)
  }
  assert.ok(readFileSync(join(folder, 'index.html'), 'utf8').includes(`href="./html/${date}.html"`))
  assert.throws(() => readFileSync(join(folder, 'html', 'index.html')), { code: 'ENOENT' })

  // Interrupt a second page before developer mode is enabled. Troubleshooting
  // must still work without reissuing the failing request.
  failPageTwo = true
  search.data.total = 51
  const simple = search.data.list[0]
  search.data.list = Array.from({ length: 50 }, (_, index) => {
    const mid = String(8000000000000 + index)
    return { ...simple, id: mid, mid, idstr: mid }
  })
  const created = await api('/api/jobs', {
    method: 'POST',
    body: JSON.stringify({ ...JSON.parse(jobConfig), verifyDaily: true }),
  })
  const interrupted = (await created.json()).id
  const waitFor = async status => {
    for (let i = 0; i < 150; i++) {
      const state = await (await api('/api/state')).json()
      if (state.jobs.find(job => job.id === interrupted)?.status === status) return
      await delay(50)
    }
    assert.fail('Expected ' + status)
  }
  await waitFor('waiting_network')
  const [pending] = await tree(interrupted)
  assert.equal(pending.state, 'pending')
  assert.equal((await api(`${rangePath(interrupted)}/${pending.id}/retry`, { method: 'POST' })).status, 409)
  const logs = async () => (await api('/api/log?jobId=' + interrupted)).json()
  const log = await logs()
  assert.equal(log.developer, false)
  const entries = log.text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(entries.filter(row => row.event === 'page_committed').map(row => row.page), [1])
  assert.ok(entries.some(row => row.event === 'request' && row.url.includes('page=2') && row.url.includes('uid=' + uid)))
  assert.ok(entries.filter(row => row.event === 'response').every(row => !row.responseFile))
  const failure = entries.find(row => row.event === 'job_failed')
  assert.equal(failure.error.reason, 'schema')
  assert.equal(failure.error.field, 'data.list')
  assert.equal(failure.error.fieldValue, '非数组，原始响应 9000000001')
  const request = entries.find(row => row.event === 'request' && row.query.page === '2')
  const response = entries.find(row => row.event === 'response' && row.requestId === request.requestId)
  assert.equal(failure.requestId, request.requestId)
  assert.deepEqual(failure.query, Object.fromEntries(new URL(request.url).searchParams))
  assert.deepEqual(failure.query, response.query)
  assert.deepEqual(failure.headers, request.headers)
  assert.equal(failure.method, 'GET')
  assert.deepEqual(failure.result, { format: 'json', bytes: Buffer.byteLength(badBody), ok: 1, total: 51 })
  assert.deepEqual(failure.result, response.result)
  assert.equal(entries.find(row => row.event === 'response' && row.query.page === '1').result.listCount, 50)
  assert.equal(failure.error.httpStatus, 200)
  assert.match(failure.error.stack, /WeiboApi/)
  assert.ok(failure.error.cause.message)
  assert.equal(readFileSync(join(log.folder, failure.responseFile), 'utf8'), badBody)
  const replay = JSON.parse(readFileSync(join(log.folder, 'failures.jsonl'), 'utf8'))
  assert.deepEqual(replay, { ...failure, rawBody: badBody })
  const rawPath = `/api/diagnostics/${interrupted}/responses/`
  const raw = await api(rawPath + failure.responseFile)
  assert.equal(raw.status, 200)
  assert.equal(raw.headers.get('content-type'), 'text/plain; charset=utf-8')
  assert.equal(raw.headers.get('cache-control'), 'no-store')
  assert.equal(await raw.text(), badBody)
  assert.equal((await localFetch(raw.url)).status, 403)
  assert.equal((await api(rawPath.replace(interrupted, 'service') + failure.responseFile)).status, 404)
  for (const name of ['report.json', 'events.jsonl', 'failures.jsonl', 'analysis.txt', '123.txt', '..%2Freport.json']) {
    assert.equal((await api(rawPath + name)).status, 404)
  }
  const changeMode = enabled => api('/api/developer', { method: 'POST', body: JSON.stringify({ enabled }) })
  await changeMode(true)
  const report = await (await api(`/api/diagnostics/${interrupted}/report`, { method: 'POST' })).json()
  const { job } = JSON.parse(readFileSync(report.file, 'utf8'))
  assert.match(job.error, /数据格式异常.*data\.list/)
  assert.equal(job.targets[0].nextPage, 2)
  assert.equal(job.unresolved[0].next_page, 2)
  assert.ok(report.prompt.includes(failure.responseFile))
  assert.ok(report.prompt.includes('data.list'))
  assert.ok(report.prompt.includes(badBody))
  assert.equal((await api(`/api/diagnostics/${interrupted}/analyze`, { method: 'POST' })).status, 503)

  failPageTwo = false
  search.data.list = [simple]
  await api(`/api/jobs/${interrupted}/resume`, { method: 'POST' })
  await waitFor('complete')
  assert.deepEqual(queries.slice(4).map(p => p.get('page')), ['1', '2', '2', '3'])
  const resumed = (await logs()).text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(resumed.filter(row => row.event === 'page_committed').map(row => row.page), [1, 2])
  for (const [page, body] of [['2', search], ['3', emptyPage()]]) {
    const response = resumed.findLast(row => row.event === 'response' && row.query.page === page)
    assert.equal(readFileSync(join(log.folder, response.responseFile), 'utf8'), JSON.stringify(body))
    assert.equal(await (await api(rawPath + response.responseFile)).text(), JSON.stringify(body))
  }
  assert.deepEqual((await (await daily(interrupted, '2017-02')).json()).days, [
    { date, expected: 51, observed: 51, localCount: 52, status: 'verified' },
  ])
  await changeMode(false)
  assert.equal((await logs()).developer, false)
})
