import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import fetchModule from '../../dist/command/fetch/customer.js'
import databaseModule from '../../dist/library/knex.js'
import { createWeiboAuth } from '../../dist/workbench/auth.js'
import { createJobs } from '../../dist/workbench/jobs.js'
import { createDiagnostics } from '../../dist/workbench/diagnostics.js'
import { PdfBrowserError } from '../../dist/workbench/system-browser.js'
import { dailyReport, rangeReport } from '../../dist/workbench/range-scan.js'

const { createDatabase } = databaseModule
const schemaSql = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
const config = { configList: [{ uid: '123' }], fetchStartDate: '2024-02-29', fetchEndDate: '2024-02-29' }

const midnight = Date.parse('2024-02-29T00:00:00+08:00') / 1000
function post(id, at = midnight) {
  return { id, mid: id, user: { id: '123' }, created_timestamp_at: at }
}

function response(posts, total = posts.length) {
  return { posts, total }
}

function singlePage(posts) {
  return ({ page }) => response(page === 1 ? posts : [], posts.length)
}

const firstPage = Array.from({ length: 50 }, (_, index) => post(String(index + 1)))

function row(record) {
  return { id: record.id, account_uid: record.user.id, post_publish_at: record.created_timestamp_at, raw_json: JSON.stringify(record), complete: true }
}

function problem(code) {
  return Object.assign(new Error('微博请求不可用'), { code })
}

function pageFailure(httpStatus) {
  return Object.assign(problem('WEIBO_UNAVAILABLE'), {
    endpoint: '/ajax/statuses/searchProfile', reason: httpStatus ? 'http' : 'timeout', httpStatus,
  })
}

// 由测试明确放行每个阶段，超时仅用于在调度异常时结束等待。
function gate(label) {
  const started = Promise.withResolvers()
  const released = Promise.withResolvers()
  async function wait(promise, signal) {
    const timer = new AbortController()
    const timeout = delay(5000, undefined, {
      signal: signal ? AbortSignal.any([timer.signal, signal]) : timer.signal,
    }).then(() => assert.fail('等待超时 ' + label))
    try { return await Promise.race([promise, timeout]) }
    finally { timer.abort() }
  }
  return {
    entered: () => wait(started.promise),
    async block(signal, value = signal) {
      started.resolve(value)
      await wait(released.promise, signal)
    },
    release: released.resolve,
  }
}

function imageProgress(downloaded) {
  return {
    stage: 'images', total: 30, downloaded, cached: 0, failed: 0,
    volumes: 1, completedVolumes: 0, reusedVolumes: 0, pages: 7,
  }
}

async function state(jobs, expected, id, pageRetry) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = (await jobs.list()).find(job => !id || job.id === id)
    if (result?.status === expected && (!pageRetry ||
      (result.pageRetry?.page === pageRetry.page && result.pageRetry.retry === pageRetry.retry))) return result
    await delay(10)
  }
  const latest = (await jobs.list()).find(job => !id || job.id === id)
  assert.equal(latest?.status, expected, latest?.error)
  if (pageRetry) assert.partialDeepStrictEqual(latest.pageRetry, pageRetry)
  return latest
}

async function fixture(t, auth) {
  const dir = await mkdtemp(join(tmpdir(), 'stablog-jobs-'))
  const path = join(dir, 'backup.sqlite')
  let db
  let jobs
  let identity = { state: 'authenticated', uid: '888' }
  let fetchPage = async () => response([])
  let fetchDetail = async post => row(post)
  let beforeHtml

  const close = async () => {
    await jobs?.shutdown()
    await db?.destroy()
    jobs = undefined
    db = undefined
  }
  t.after(async () => {
    await close()
    await rm(path, { force: true })
    await rmdir(dir)
  })
  return {
    async open(onEvent, beforeStart) {
      await close()
      db = createDatabase(path)
      jobs = await createJobs({
        knex: db, schemaSql, requestIntervalMs: 0, onEvent, beforeStart,
        auth: auth ?? { status: () => identity, check: async () => identity, requireLogin: () => { identity = { state: 'login_required' } } },
        createFetcher: () => ({
          fetchWorkbenchUser: async uid => ({ user: { account_uid: uid, raw_json: '{}' } }),
          fetchWorkbenchPage: async (uid, query, options) => fetchPage(query, options, uid),
          fetchDetail: async (_uid, post, options) => fetchDetail(post, options),
        }),
        renderHtml: async options => {
          const published = await beforeHtml?.(options.signal, options.onProgress, options)
          if (published) return published
          const artifact = { id: '123-1', filename: '微博归档.zip', archivePath: join(dir, 'for-test.zip') }
          await options.onVolumePublished(artifact)
          return [artifact]
        },
      })
      return jobs
    },
    pages(fn) { fetchPage = fn },
    details(fn) { fetchDetail = fn },
    html(fn) { beforeHtml = fn },
    identity(next) { identity = next },
    db() { return db },
  }
}

test('第一卷完成前中断，改名和重启后仍继续使用原任务的电子书目录', async t => {
  const f = await fixture(t)
  const root = await mkdtemp(join(tmpdir(), 'stablog-books-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let jobs = await f.open()
  await f.db()('total_user').insert({ account_uid: '123', raw_json: JSON.stringify({ screen_name: '山/海' }) })
  const folders = []
  f.html(async (_signal, _report, { resolveOutputFolder }) => {
    folders.push(await resolveOutputFolder(root))
    if (folders.length === 1) throw new Error('第一卷中断')
    return []
  })
  const task = { ...config, isSkipFetch: true }
  const { id } = await jobs.create(task)
  assert.deepEqual((await state(jobs, 'failed', id)).artifacts, [])
  assert.match(folders[0], /^山／海\(123\)-生成于-\d{4}-\d{2}-\d{2}$/)
  await f.db()('total_user').where({ account_uid: '123' }).update({ raw_json: JSON.stringify({ screen_name: '山川' }) })
  jobs = await f.open()
  await jobs.resume(id)
  await state(jobs, 'complete', id)
  assert.equal(folders[1], folders[0])
  await state(jobs, 'complete', (await jobs.create(task)).id)
  await state(jobs, 'complete', (await jobs.create(task)).id)
  assert.match(folders[2], /^山川\(123\)-生成于-/)
  assert.equal(folders[3], folders[2] + '-v1')
})

test('启动任务只检查一次日志，抓取交接导出不重复检查，清理失败仍能独立导出', async t => {
  const f = await fixture(t)
  const steps = []
  let checks = 0
  const jobs = await f.open((_id, event) => {
    if (event.event === 'job_started') steps.push(event.phase)
    if (event.event === 'log_cleanup_failed') steps.push('warning')
  }, async () => {
    steps.push('check')
    if (++checks === 2) throw new Error('无法清理日志')
  })
  const task = await jobs.create(config)
  await state(jobs, 'complete', task.id)
  assert.deepEqual(steps, ['check', 'fetch', 'html'])
  const local = await jobs.create({ ...config, isSkipFetch: true })
  await state(jobs, 'complete', local.id)
  assert.deepEqual(steps, ['check', 'fetch', 'html', 'check', 'warning', 'html'])
})

test('按北京时间查询，补入两条旧记录间的遗漏项并保留完整长文', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const original = { ...post('9007199254740992'), text: '完整长文' }
  const end = post('3', midnight + 86399)
  const missing = post('9007199254740993')
  const calls = []
  f.pages(query => {
    calls.push(query)
    if (query.page > 1) return response([], 3)
    return response([post(original.id), missing, end])
  })
  await f.db()('total_mblog').insert([original, end].map(record => {
    const { complete, ...saved } = row(record)
    return saved
  }))
  for (const added of [1, 0]) {
    const { id } = await jobs.create(config)
    const result = await state(jobs, 'complete', id)
    assert.equal(result.targets[0].addedPosts, added)
    assert.equal(result.targets[0].verifiedPosts, 3)
    assert.equal(result.artifacts[0].filename, '微博归档.zip')
  }
  assert.deepEqual(calls, [1, 2].map(page => ({ page, startAt: midnight, endAt: midnight + 86399 })))
  const posts = await f.db()('total_mblog').orderBy('id')
  assert.deepEqual(posts.map(p => p.id), ['3', original.id, missing.id])
  assert.equal(JSON.parse(posts[1].raw_json).text, '完整长文')
  assert.deepEqual(await f.db()('backup_seen'), [])
})

test('数量相同仍核对每个 ID，保留未返回的本地微博', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  for (const ids of [['1', '3'], ['1', '2']]) {
    f.pages(singlePage(ids.map(id => post(id))))
    const { id } = await jobs.create({ ...config, verifyDaily: true })
    const result = await state(jobs, 'complete', id)
    assert.equal(result.targets[0].verifiedPosts, 2)
  }
  assert.deepEqual(await f.db()('total_mblog').orderBy('id').pluck('id'), ['1', '2', '3'])
})

test('跨页重复时只重扫异常日期，保留跨年正常段和已生成的归档', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const boundary = Date.parse('2024-01-01T00:00:00+08:00') / 1000
  const calls = []
  f.pages(query => {
    calls.push(query)
    if (query.endAt < boundary) return response(query.page === 1 ? [post('prev', boundary - 1)] : [], 1)
    return response(query.page <= 2 ? [post('1', boundary)] : [], 51)
  })
  const { id } = await jobs.create({ ...config, fetchStartDate: '2023-12-31', fetchEndDate: '2024-01-01', verifyDaily: true })
  const result = await state(jobs, 'needs_rescan')
  assert.match(result.error, /重复/)
  assert.equal(result.targets[0].pendingRanges, 1)
  assert.equal(result.targets[0].verifiedPosts, 1)
  assert.equal(result.targets[0].rangeStart, '2024-01-01')
  assert.equal(calls.length, 5)
  f.pages(() => { throw problem('WEIBO_UNAVAILABLE') })
  await jobs.resume(id)
  assert.equal(result.artifacts.length, 1)
  assert.deepEqual((await state(jobs, 'waiting_network')).artifacts, result.artifacts)
  f.pages(query => {
    calls.push(query)
    if (query.page > 1) return response([], 2)
    return response([post('1', boundary), post('2', boundary)])
  })
  await jobs.resume(id)
  const finished = await state(jobs, 'complete')
  assert.equal(finished.targets[0].verifiedPosts, 3)
  assert.equal(finished.targets[0].pendingRanges, 0)
  assert.deepEqual(calls.slice(5), [1, 2].map(page => ({ startAt: boundary, endAt: boundary + 86399, page })))
})

test('同页多条记录单独失败，正常微博、后续页、导出和排队任务都能继续，重抓成功后清零', async t => {
  const f = await fixture(t)
  const dir = await mkdtemp(join(tmpdir(), 'stablog-partial-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const log = createDiagnostics(dir)
  const jobs = await f.open(log.record)
  const pages = []
  const normal = id => ({
    idstr: id, mid: id, mblogid: 'B' + id, created_at: 'Thu Feb 29 12:00:00 +0800 2024', text: '可见微博',
    user: { idstr: '123', screen_name: '测试', profile_image_url: '', profile_url: '/u/123' },
  })
  const invalid = { ...normal('2'), user: undefined }
  const restricted = { ...normal('3'), user: undefined, text: '抱歉，由于作者设置，你暂时没有这条微博的查看权限哦。' }
  const raw = JSON.stringify({ ok: 1, data: { total: 51, list: [normal('1'), invalid, restricted, { ...normal('4'), text: null }] } })
  let jobId
  const first = gate('等待确认第二项已经入队')
  f.pages(async (query, options, uid) => {
    if (uid === '456') return response(query.page === 1 ? [{ ...post('6'), user: { id: '456' } }] : [], 1)
    pages.push(query.page)
    if (query.page === 1) await first.block(options.signal)
    const client = new fetchModule.default(async () => query.page === 1
      ? new Response(raw) : Response.json({ ok: 1, data: { total: 51, list: query.page === 2 ? [normal('5')] : [] } }), log.traceRequest(jobId))
    return client.fetchWorkbenchPage(uid, query, options)
  })
  jobId = (await jobs.create(config)).id
  await first.entered()
  const next = await jobs.create({ ...config, configList: [{ uid: '456' }] })
  first.release()
  const result = await state(jobs, 'needs_rescan', jobId)
  await state(jobs, 'complete', next.id)
  assert.deepEqual(pages, [1, 2, 3])
  assert.partialDeepStrictEqual(result.targets[0], { failedListItems: 2, receivedPosts: 2, pendingRanges: 1 })
  assert.match(result.error, /2 条微博抓取失败/)
  assert.equal(result.artifacts.length, 1)
  assert.deepEqual(await f.db()('total_mblog').orderBy('id').pluck('id'), ['1', '5', '6'])
  const replay = JSON.parse(await readFile(join(dir, 'diagnostics', jobId, 'failures.jsonl'), 'utf8'))
  assert.equal(replay.event, 'list_item_failed')
  assert.equal(replay.rawBody, raw)
  assert.equal(replay.query.page, '1')
  assert.deepEqual(replay.failedItems.map(item => [item.index, item.postId, item.field]),
    [[1, '2', 'data.list.1.user'], [3, '4', 'data.list.3.text']])
  const events = (await log.logs(jobId)).text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(events.find(e => e.event === 'page_committed').skippedPostIds, ['3'])
  assert.ok(!events.some(e => e.event === 'job_failed'))
  f.pages(singlePage([post('1'), post('2'), post('4'), post('5')]))
  await jobs.resume(jobId)
  const done = await state(jobs, 'complete', jobId)
  assert.equal(done.targets[0].failedListItems, 0)
  assert.equal(done.targets[0].pendingRanges, 0)
})

test('跨页重复、总数变化、越界微博和其他账号都不能误报已核对', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  for (const last of [
    response([post('50')], 51),
    response([], 49),
    response([post('early', midnight - 1)], 51),
    response([{ ...post('other'), user: { id: '999' } }], 51),
  ]) {
    f.pages(({ page }) => page === 1 ? response(firstPage, 51) : page === 2 ? last : response([], last.total))
    const { id } = await jobs.create(config)
    const result = await state(jobs, 'needs_rescan', id)
    assert.equal(result.targets[0].verifiedPosts, 0)
    assert.equal(result.targets[0].pendingRanges, 1)
  }
  assert.equal((await f.db()('total_mblog')).length, 50)
})

test('半年总数从 544 降到 537，读完 11 页后按周补查，保留原始页数且不重计微博', async t => {
  const f = await fixture(t)
  const committed = []
  const jobs = await f.open((_id, event) => {
    if (event.event === 'page_committed') committed.push(event)
  })
  const at = Date.parse('2016-02-29T23:59:59+08:00') / 1000
  const posts = Array.from({ length: 537 }, (_, i) => post(String(i + 1), at))
  f.pages(({ page, startAt, endAt }) => {
    if (startAt > at || endAt < at) return response([])
    const first = endAt - startAt > 7 * 86400 && page === 1
    return response(posts.slice((page - 1) * 50, page * 50), first ? 544 : 537)
  })
  const { id } = await jobs.create({ ...config, fetchStartDate: '2016-01-01', fetchEndDate: '2016-06-30' })
  const result = await state(jobs, 'complete', id)
  assert.deepEqual(committed.slice(0, 11).map(e => e.page), Array.from({ length: 11 }, (_, i) => i + 1))
  assert.ok(committed.slice(0, 10).every(e => !e.issue && !e.recovery && e.pageCount === 11))
  assert.partialDeepStrictEqual(committed[10], { plannedRanges: 30, recovery: { unit: 'week', count: 30 } })
  assert.match(committed[10].recovery.reason, /第 2 页.*544.*537.*去重后 537/)
  assert.partialDeepStrictEqual(result.targets[0], {
    reportedPosts: 537, receivedPosts: 537, addedPosts: 537, verifiedPosts: 537, pendingRanges: 0, pagesCommitted: 51,
  })
  const { days, ranges } = await dailyReport(f.db(), id, '123', '2016-02')
  assert.partialDeepStrictEqual(days.at(-1), { status: 'verified', observed: 537, expected: 537, localCount: 537 })
  assert.partialDeepStrictEqual(ranges[0], { state: 'merged', pages: 11, totalPages: 11, expected: 537, observed: 537 })
  assert.deepEqual(await f.db()('backup_seen'), [])
})

test('半年总数在第 3 页从 545 增至 561，同页和跨页去重后第 12 页补齐', async t => {
  const f = await fixture(t)
  const committed = []
  const jobs = await f.open((_id, event) => {
    if (event.event === 'page_committed') committed.push(event)
  })
  const at = Date.parse('2015-12-31T23:59:59+08:00') / 1000
  const posts = Array.from({ length: 561 }, (_, i) => post(String(i + 1), at))
  posts.splice(100, 0, posts[99], posts[100])
  f.pages(({ page }) => response(posts.slice((page - 1) * 50, page * 50), page === 3 ? 561 : 545))
  const { id } = await jobs.create({ ...config, fetchStartDate: '2015-07-01', fetchEndDate: '2015-12-31' })
  const result = await state(jobs, 'complete', id)
  assert.partialDeepStrictEqual(result.targets[0], {
    reportedPosts: 561, receivedPosts: 561, addedPosts: 561, verifiedPosts: 561, pagesCommitted: 12,
  })
  assert.ok(committed.every(e => !e.issue))
  assert.partialDeepStrictEqual(committed[2], { initialExpected: 545, total: 561, expected: 561, observed: 148,
    duplicates: 2, page: 3, pageCount: 12 })
  assert.partialDeepStrictEqual(committed.at(-1), { total: 545, expected: 561, observed: 561, page: 12, pageCount: 12 })
  const { days, ranges } = await dailyReport(f.db(), id, '123', '2015-12')
  assert.partialDeepStrictEqual(days.at(-1), { status: 'grouped', observed: 561, localCount: 561 })
  assert.partialDeepStrictEqual(ranges[0], { state: 'verified', pages: 12, totalPages: 12, expected: 561, observed: 561 })
  assert.deepEqual(await f.db()('backup_seen'), [])
})

test('整页重复后仍读取余页，重启后保留重复证据，不把缺口当作可见范围限制', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  f.pages(({ page }) => {
    if (page === 3) throw problem('WEIBO_RATE_LIMITED')
    return response(firstPage, 101)
  })
  const { id } = await jobs.create(config)
  const held = await state(jobs, 'waiting_network')
  assert.partialDeepStrictEqual(held.targets[0], { nextPage: 3, endPage: 3, receivedPosts: 50 })
  jobs = await f.open()
  const resumedPages = []
  f.pages(({ page }) => {
    resumedPages.push(page)
    return response(page === 3 ? [post('101')] : [], 101)
  })
  await jobs.resume(id)
  const result = await state(jobs, 'needs_rescan', id)
  assert.deepEqual(resumedPages, [3, 4])
  assert.match(result.error, /第 2 页.*重复.*去重后 51/)
  assert.partialDeepStrictEqual(result.targets[0], { pagesCommitted: 3, receivedPosts: 51, addedPosts: 51 })
})

test('总数持续增长时跨任务续抓也只扩展 12 页，重扫单日按新首页制定计划', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  const fourth = gate('第 4 页')
  let resumed = false
  f.pages(async ({ page }, { signal }) => {
    if (page === 4 && !resumed) await fourth.block(signal)
    assert.ok(page <= 14)
    return response([post(String(page))], page * 50 + 1)
  })
  const paused = await jobs.create(config)
  await fourth.entered()
  await jobs.pause(paused.id)
  const held = await state(jobs, 'paused', paused.id)
  assert.partialDeepStrictEqual(held.targets[0], { nextPage: 4, endPage: 4, reportedPosts: 151, receivedPosts: 3 })
  jobs = await f.open()
  resumed = true
  const { id } = await jobs.create(config)
  const result = await state(jobs, 'needs_rescan', id)
  assert.match(result.error, /上限 14 页/)
  assert.partialDeepStrictEqual(result.targets[0], { endPage: 14, reportedPosts: 701, receivedPosts: 14, addedPosts: 11 })
  const { days, ranges } = await dailyReport(f.db(), id, '123', '2024-02')
  assert.partialDeepStrictEqual(days[0], { expected: 701, observed: 14, status: 'mismatch' })
  assert.partialDeepStrictEqual(ranges[0], { pages: 14, totalPages: 14, expected: 701, observed: 14 })
  const rescanned = []
  f.pages(({ page }) => {
    rescanned.push(page)
    return response(page <= 15 ? [post(String(page))] : [], 701)
  })
  await jobs.resume(id)
  const done = await state(jobs, 'complete', id)
  assert.deepEqual(rescanned, Array.from({ length: 16 }, (_, index) => index + 1))
  assert.partialDeepStrictEqual(done.targets[0], { receivedPosts: 15, verifiedPosts: 15 })
  assert.partialDeepStrictEqual((await rangeReport(f.db(), id, '123')).ranges[0], {
    state: 'limited', pages: 15, totalPages: 15, expected: 701, observed: 15,
  })
})

test('单段补查只查选定账号和日期，沿用登录账号及输出配置，保留原任务与其他时段', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  f.pages(({ startAt, page }, _options, uid) => {
    if (uid !== '123') return response([])
    if (page > 1) return response([], 2)
    if (startAt === midnight) return response([post('1')], 2)
    return response([post('2', startAt), post('2', startAt)])
  })
  const { id } = await jobs.create({
    ...config, configList: [{ uid: '123', comment: '甲' }, { uid: '456' }],
    fetchEndDate: '2024-03-01', verifyDaily: true, imageQuilty: 'none', postAtOrderBy: 'asc', exportPdf: true,
    outputStartAtMs: (midnight - 86400) * 1000, outputEndAtMs: (midnight + 86400 * 3) * 1000,
  })
  const original = await state(jobs, 'needs_rescan', id)
  const { ranges } = await rangeReport(f.db(), id, '123')
  assert.deepEqual(ranges.map(row => [row.startDate, row.state]), [['2024-02-29', 'limited'], ['2024-03-01', 'mismatch']])
  const [feb, mar] = ranges
  await assert.rejects(jobs.retryRange(id, '456', feb.id), { status: 404 })
  await assert.rejects(jobs.retryRange(id, '123', mar.id + 10000), { status: 404 })
  const calls = []
  f.pages((query, _options, uid) => {
    calls.push({ uid, ...query })
    if (query.page > 1) return response([], 2)
    return response([post('1'), post('3')])
  })
  f.identity({ state: 'authenticated', uid: '999' })
  const [one, duplicate] = await Promise.allSettled([jobs.retryRange(id, '123', feb.id), jobs.retryRange(id, '123', feb.id)])
  assert.equal(one.status, 'fulfilled')
  assert.equal(duplicate.reason?.code, 'RANGE_RETRY_ACTIVE')
  const retry = one.value
  assert.notEqual(retry.id, id)
  assert.equal(retry.loginUid, original.loginUid)
  assert.equal(original.accountUid, null)
  assert.equal(retry.accountUid, '123')
  assert.deepEqual(retry.config, { ...original.config, configList: [original.config.configList[0]], fetchEndDate: feb.endDate })
  await state(jobs, 'waiting_login', retry.id)
  assert.deepEqual(calls, [])
  jobs = await f.open()
  f.identity({ state: 'authenticated', uid: '888' })
  assert.equal((await jobs.list()).find(job => job.id === retry.id).status, 'waiting_login')
  await jobs.resume(retry.id)
  const result = await state(jobs, 'complete', retry.id)
  assert.equal(result.targets[0].addedPosts, 1)
  assert.deepEqual(calls, [1, 2].map(page => ({ uid: '123', page, startAt: midnight, endAt: midnight + 86399 })))
  assert.deepEqual((await rangeReport(f.db(), id, '123')).ranges, [{ ...feb, retryJobId: retry.id }, mar])
  assert.deepEqual((await jobs.list()).find(job => job.id === id), original)
  f.pages(singlePage([post('2', midnight + 86400)]))
  const second = await jobs.retryRange(id, '123', mar.id)
  assert.equal((await state(jobs, 'complete', second.id)).targets[0].verifiedPosts, 1)
  assert.deepEqual((await jobs.list()).find(job => job.id === id), original)
  assert.deepEqual((await rangeReport(f.db(), id, '123')).ranges.map(row => row.retryJobId), [retry.id, second.id])
})

test('跨月 63 条只需两页，首屏不足 50 条也要查下一页并保留数量差异', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const calls = []
  f.pages(query => {
    calls.push(query)
    return response(query.page === 1 ? firstPage.slice(0, 49) :
      Array.from({ length: 13 }, (_, i) => post(String(i + 51))), 63)
  })
  const { id } = await jobs.create({ ...config, fetchStartDate: '2024-02-01', fetchEndDate: '2024-03-01' })
  const result = await state(jobs, 'complete')
  assert.deepEqual(calls, [{ ...calls[0], page: 1 }, { ...calls[0], page: 2 }])
  assert.partialDeepStrictEqual(result.targets[0], {
    reportedPosts: 63, receivedPosts: 62, verifiedPosts: 62, addedPosts: 62, pendingRanges: 0,
  })
  const { days, ranges } = await dailyReport(f.db(), id, '123', '2024-02')
  assert.partialDeepStrictEqual(days.at(-1), { status: 'grouped_limited', expected: null, observed: 62 })
  assert.equal(ranges.length, 1)
  assert.partialDeepStrictEqual(ranges[0], {
    startDate: '2024-02-01', endDate: '2024-03-01', state: 'limited', expected: 63, observed: 62, pages: 2, totalPages: 2,
  })
})

test('分段未覆盖上级查询的 ID，自动定位到异常日，手动重查只读该日', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const startAt = Date.parse('2024-02-01T00:00:00+08:00') / 1000
  const early = Array.from({ length: 650 }, (_, i) => post(String(i + 1), startAt))
  const calls = []
  const matching = query => {
    calls.push(query)
    if (query.startAt === startAt && query.endAt >= midnight) return response(early.slice(0, 50), 651)
    if (query.startAt === startAt) return response(early.slice((query.page - 1) * 50, query.page * 50), 650)
    if (query.startAt === midnight) return response(query.page === 1 ? [post('651')] : [], 1)
    return response([])
  }
  f.pages(matching)
  const dates = { ...config, fetchStartDate: '2024-02-01', fetchEndDate: '2024-03-01' }
  await jobs.create(dates)
  const result = await state(jobs, 'complete')
  assert.equal(calls.length, 21)
  assert.equal(result.targets[0].verifiedPosts, 651)
  assert.equal(result.targets[0].addedPosts, 651)
  assert.equal((await f.db()('backup_seen')).length, 0)

  // 另一个登录账号的可见范围可能不同，必须独立抓取和核对。
  f.identity({ state: 'authenticated', uid: '999' })
  f.pages(query => query.startAt === startAt && query.endAt >= midnight ? response(early.slice(0, 50), 651) : response([]))
  const { id } = await jobs.create(dates)
  const held = await state(jobs, 'needs_rescan', id)
  assert.match(held.error, /上级时段已返回的微博 ID/)
  assert.equal(held.targets[0].rangeEnd, '2024-02-01')
  const { ranges } = await rangeReport(f.db(), id, '123')
  const feb = ranges.find(row => row.endDate === '2024-02-29' && row.state === 'split')
  const failed = ranges.find(row => row.state === 'mismatch')
  assert.partialDeepStrictEqual(failed, { startDate: '2024-02-01', endDate: '2024-02-01', kind: 'day' })
  assert.equal(ranges.filter(row => row.parentId === feb.id).length, 5)
  assert.equal(held.targets[0].pendingRanges, 1)
  assert.equal(held.targets[0].plannedRanges, 12)
  await assert.rejects(jobs.retryRange(id, '123', feb.id), { code: 'RANGE_NOT_RETRYABLE' })
  await assert.rejects(jobs.retryRange(id, '123', feb.parentId), { code: 'RANGE_NOT_RETRYABLE' })
  calls.length = 0
  f.pages(matching)
  await jobs.resume(id)
  assert.equal((await state(jobs, 'complete', id)).targets[0].verifiedPosts, 650)
  assert.deepEqual(calls.map(q => q.page), Array.from({ length: 14 }, (_, index) => index + 1))
  assert.ok(calls.every(q => q.startAt === startAt && q.endAt === startAt + 86399))
  const restored = (await rangeReport(f.db(), id, '123')).ranges
  assert.equal(restored.find(row => row.id === feb.id).state, 'merged')
  assert.equal(restored.filter(row => row.parentId === feb.id).length, 5)
  assert.deepEqual(await f.db()('backup_seen'), [])
})

test('拆分后各段报告总数相符，个别日期实收较少仍能完成且不重复计算父段', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const february = Array.from({ length: 599 }, (_, i) => post(String(i + 1)))
  f.pages(({ page, startAt, endAt }) => {
    if (startAt > midnight) return response(page === 1 ? [post('next', startAt)] : [], 1)
    if (endAt >= midnight + 86400) return response(firstPage, 601)
    return response(february.slice((page - 1) * 50, page * 50), 600)
  })
  const { id } = await jobs.create({ ...config, fetchEndDate: '2024-03-01' })
  const result = await state(jobs, 'complete')
  assert.partialDeepStrictEqual(result.targets[0], { reportedPosts: 601, receivedPosts: 600, verifiedPosts: 600 })
  const { days, ranges } = await dailyReport(f.db(), id, '123', '2024-02')
  assert.partialDeepStrictEqual(days[0], { status: 'limited', expected: 600, observed: 599 })
  const parent = ranges.find(range => range.state === 'merged')
  assert.ok(parent)
  assert.partialDeepStrictEqual(ranges.find(range => range.parentId === parent.id), {
    state: 'limited', expected: 600, observed: 599, pages: 12,
  })
})

test('先查各多年时段再翻页，规划中断后直接复用已保存的首页', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  const queries = []
  const boundary = Date.parse('2015-01-01T00:00:00+08:00') / 1000
  f.pages(({ startAt, page }) => {
    queries.push([startAt, page])
    if (startAt < boundary) throw problem('WEIBO_RATE_LIMITED')
    return response(firstPage, 51)
  })
  const { id } = await jobs.create({ ...config, fetchStartDate: '2014-12-31' })
  const held = await state(jobs, 'waiting_network')
  assert.partialDeepStrictEqual(held.targets[0], {
    rangeStart: '2014-12-31', planning: true, plannedRanges: 2, receivedPosts: 50, reportedPosts: 51,
  })
  jobs = await f.open()
  f.pages(({ startAt, page }) => {
    queries.push([startAt, page])
    return startAt < boundary ? response([]) : response([post('51')], 51)
  })
  await jobs.resume(id)
  const result = await state(jobs, 'complete')
  assert.deepEqual(queries, [[boundary, 1], [boundary - 86400, 1], [boundary - 86400, 1], [boundary, 2]])
  assert.partialDeepStrictEqual(result.targets[0], { planning: false, verifiedRanges: 2, verifiedPosts: 51, pagesCommitted: 3 })
})

test('列表页失败后等满 10 秒再重试，期间抓取其他时段和新任务，下一页独立计数', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const calls = []
  const secondPage = firstPage.map((_, index) => post(String(index + 51)))
  f.pages(({ startAt, page }, _options, uid) => {
    calls.push([uid, startAt, page])
    if (uid !== '123' || startAt !== midnight) return response([])
    if (page === 1) return response(firstPage, 101)
    if (page > 3) return response([], 101)
    if (calls.filter(call => call[2] === page).length === 1) throw pageFailure(500)
    return response(page === 2 ? secondPage : [post('101')], 101)
  })
  const { id } = await jobs.create({ ...config, verifyDaily: true, fetchStartDate: '2024-02-28' })
  const waiting = await state(jobs, 'queued', id, { page: 2, retry: 1 })
  assert.partialDeepStrictEqual(waiting.pageRetry, {
    uid: '123', startDate: config.fetchStartDate, endDate: config.fetchEndDate,
    page: 2, retry: 1, maxRetries: 3, retryAt: now + 10_000,
  })
  assert.partialDeepStrictEqual(waiting.targets[0], { pagesCommitted: 2, receivedPosts: 50, verifiedRanges: 1 })
  assert.equal(waiting.artifacts.length, 0)
  t.mock.timers.tick(9999)
  const other = await jobs.create({ ...config, configList: [{ uid: '456' }] })
  await state(jobs, 'complete', other.id)
  assert.deepEqual(calls, [
    ['123', midnight, 1], ['123', midnight, 2], ['123', midnight - 86400, 1], ['456', midnight, 1],
  ])
  t.mock.timers.tick(1)
  const next = await state(jobs, 'queued', id, { page: 3, retry: 1 })
  assert.partialDeepStrictEqual(next.pageRetry, { page: 3, retryAt: now + 20_000 })
  t.mock.timers.tick(10_000)
  const done = await state(jobs, 'complete', id)
  assert.equal(done.pageRetry, undefined)
  assert.partialDeepStrictEqual(done.targets[0], { pagesCommitted: 4, verifiedPosts: 101, addedPosts: 101 })
  assert.deepEqual(calls.slice(4), [['123', midnight, 2], ['123', midnight, 3], ['123', midnight, 3], ['123', midnight, 4]])
})

test('单日末页确认超时后只重试确认页，成功后清除重试并保持已读页数', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const calls = []
  f.pages(({ page }) => {
    calls.push(page)
    if (page === 1) return response([post('1')])
    if (calls.length === 2) throw pageFailure(500)
    return response([])
  })
  const { id } = await jobs.create(config)
  const waiting = await state(jobs, 'queued', id, { page: 2, retry: 1 })
  assert.partialDeepStrictEqual(waiting.targets[0], { pagesCommitted: 1, receivedPosts: 1, verifiedRanges: 0 })
  t.mock.timers.tick(10_000)
  const done = await state(jobs, 'complete', id)
  assert.deepEqual(calls, [1, 2, 2])
  assert.equal(done.pageRetry, undefined)
  assert.partialDeepStrictEqual(done.targets[0], { pagesCommitted: 1, verifiedPosts: 1, verifiedRanges: 1 })
  assert.partialDeepStrictEqual((await rangeReport(f.db(), id, '123')).ranges[0], {
    state: 'verified', pages: 1, totalPages: 1, expected: 1, observed: 1,
  })
})

test('多个账号的连接超时各自计时，到期的重试优先于其他账号的后续页，普通断网则暂停', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const calls = []
  f.pages(({ page }, _options, uid) => {
    calls.push([uid, page])
    if (calls.length <= 2 || uid === '789') {
      if (uid === '456') t.mock.timers.tick(1000)
      const code = uid === '789' ? 'ENETUNREACH' : 'UND_ERR_CONNECT_TIMEOUT'
      throw Object.assign(problem('WEIBO_UNAVAILABLE'), { reason: 'network', cause: { cause: { code } } })
    }
    if (uid === '456') return response([])
    if (page === 1) t.mock.timers.tick(1000)
    if (page > 2) return response([], 51)
    return response(page === 1 ? firstPage : [post('51')], 51)
  })
  const { id } = await jobs.create({ ...config, configList: [{ uid: '123' }, { uid: '456' }] })
  await state(jobs, 'queued', id, { page: 1, retry: 1 })
  assert.deepEqual(calls, [['123', 1], ['456', 1]])
  t.mock.timers.tick(9000)
  await state(jobs, 'complete', id)
  assert.deepEqual(calls.slice(2), [['123', 1], ['456', 1], ['123', 2], ['123', 3]])
  const other = await jobs.create({ ...config, configList: [{ uid: '789' }] })
  await state(jobs, 'waiting_network', other.id)
  assert.equal(calls.length, 7)
})

test('重启后恢复原任务仍保留本页的重试次数和最早重试时间', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  let attempts = 0
  f.pages(() => {
    if (++attempts <= 2) throw pageFailure(503)
    return response([])
  })
  const { id } = await jobs.create(config)
  await state(jobs, 'queued', id, { page: 1, retry: 1 })
  jobs = await f.open()
  assert.equal((await jobs.inspect(id)).status, 'paused')
  t.mock.timers.tick(5000)
  await jobs.resume(id)
  const restored = await state(jobs, 'queued', id, { page: 1, retry: 1 })
  assert.equal(restored.pageRetry.retryAt, now + 10_000)
  assert.equal(attempts, 1)
  t.mock.timers.tick(5000)
  await state(jobs, 'queued', id, { page: 1, retry: 2 })
  t.mock.timers.tick(10_000)
  await state(jobs, 'complete', id)
  assert.equal(attempts, 3)
})

test('另一个任务补详情期间重试到期，处理完当前微博后让出队列，继续时不重复请求失败的详情', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const calls = []
  f.pages(({ page }, _options, uid) => {
    calls.push(uid)
    if (calls.length === 1) throw pageFailure(504)
    if (uid === '123') return response([])
    if (page > 1) return response([], 2)
    return response(['1', '2'].map(id => ({ ...post(id), user: { id: uid }, isLongText: true })))
  })
  f.details(p => {
    calls.push('详情' + p.id)
    if (p.id === '1') {
      t.mock.timers.tick(10_000)
      return { ...row(p), complete: false }
    }
    return row({ ...p, longTextLoaded: true, text: '完整长文' })
  })
  const a = await jobs.create(config)
  await state(jobs, 'queued', a.id, { page: 1, retry: 1 })
  const b = await jobs.create({ ...config, configList: [{ uid: '456' }] })
  await state(jobs, 'complete', a.id)
  assert.equal((await state(jobs, 'complete', b.id)).pendingErrors, 1)
  assert.deepEqual(calls, ['123', '456', '456', '详情1', '123', '详情2'])
})

test('三次重试仍失败只标记该时段，保留已读页和导出，手动重抓从故障页继续', async t => {
  const f = await fixture(t)
  const events = []
  const jobs = await f.open((_id, event) => events.push(event))
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const calls = []
  const failures = [pageFailure(502), pageFailure(), pageFailure(503), pageFailure(504)]
  f.pages(({ page }) => {
    calls.push(page)
    if (page === 1) return response(firstPage, 51)
    if (failures.length) throw failures.shift()
    return response(page === 2 ? [post('51')] : [], 51)
  })
  const { id } = await jobs.create(config)
  for (let retry = 1; retry <= 3; retry++) {
    const waiting = await state(jobs, 'queued', id, { page: 2, retry })
    assert.equal(waiting.pageRetry.retryAt, now + retry * 10_000)
    assert.equal(waiting.targets[0].pagesCommitted, 1)
    t.mock.timers.tick(10_000)
  }
  const result = await state(jobs, 'needs_rescan', id)
  assert.deepEqual(calls, [1, 2, 2, 2, 2])
  assert.match(result.error, /第 2 页.*HTTP 504.*已重试 3 次/)
  assert.deepEqual(events.filter(e => e.event === 'page_retry_scheduled').map(e => e.retry), [1, 2, 3])
  assert.equal(events.filter(e => e.event === 'page_retry_exhausted').length, 1)
  assert.ok(!events.some(e => e.event === 'job_failed'))
  assert.equal(result.artifacts.length, 1)
  assert.equal(result.pageRetry, undefined)
  assert.partialDeepStrictEqual(result.targets[0], { pagesCommitted: 1, receivedPosts: 50, pendingRanges: 1, nextPage: 2 })
  assert.partialDeepStrictEqual((await rangeReport(f.db(), id, '123')).ranges[0], { state: 'mismatch', pages: 1, observed: 50 })
  assert.equal((await f.db()('backup_seen')).length, 50)
  await jobs.resume(id)
  const done = await state(jobs, 'complete', id)
  assert.deepEqual(calls, [1, 2, 2, 2, 2, 2, 3])
  assert.partialDeepStrictEqual(done.targets[0], { pagesCommitted: 2, verifiedPosts: 51, pendingRanges: 0 })
  assert.equal((await dailyReport(f.db(), id, '123', '2024-02')).days[0].observed, 51)
  assert.deepEqual(await f.db()('backup_seen'), [])
})

test('等待重试时暂停或删除均停止自动请求，暂停后可手动恢复', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const calls = []
  f.pages((_query, _options, uid) => {
    calls.push(uid)
    if (calls.length <= 2) throw pageFailure()
    return response([])
  })
  const a = await jobs.create(config)
  await state(jobs, 'queued', a.id, { page: 1, retry: 1 })
  const b = await jobs.create({ ...config, configList: [{ uid: '456' }] })
  await state(jobs, 'queued', b.id, { page: 1, retry: 1 })
  await jobs.pause(a.id)
  await jobs.remove(b.id)
  t.mock.timers.tick(30_000)
  assert.equal((await jobs.inspect(a.id)).status, 'paused')
  assert.equal(await jobs.hasActiveJobs(), false)
  assert.deepEqual(calls, ['123', '456'])
  await jobs.resume(a.id)
  await state(jobs, 'complete', a.id)
  assert.deepEqual(calls, ['123', '456', '123'])
})

test('限流后从第 2 页恢复，沿用上次已提交的唯一 ID', async t => {
  const f = await fixture(t)
  f.pages(({ page }) => {
    if (page === 1) return response(firstPage, 51)
    throw problem('WEIBO_RATE_LIMITED')
  })
  let jobs = await f.open()
  const { id } = await jobs.create(config)
  const stopped = await state(jobs, 'waiting_network')
  assert.match(stopped.error, /频率/)
  assert.equal(stopped.targets[0].nextPage, 2)
  assert.equal((await f.db()('backup_seen')).length, 50)
  assert.deepEqual((await dailyReport(f.db(), id, '123', '2024-02')).days, [
    { date: '2024-02-29', status: 'pending', observed: 50, expected: 51, localCount: 50 },
  ])
  jobs = await f.open()
  const resumedPages = []
  f.pages(({ page }) => {
    resumedPages.push(page)
    return response(page === 2 ? [post('51')] : [], 51)
  })
  await jobs.resume(id)
  const finished = await state(jobs, 'complete')
  assert.deepEqual(resumedPages, [2, 3])
  assert.equal(finished.targets[0].verifiedPosts, 51)
  assert.equal((await f.db()('total_mblog')).length, 51)
  assert.deepEqual((await dailyReport(f.db(), id, '123', '2024-02')).days, [
    { date: '2024-02-29', status: 'verified', observed: 51, expected: 51, localCount: 51 },
  ])
})

test('快速核对按天展示本次唯一数量，不把区间总数或旧档案当成单日接口总数', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const prior = post('old', midnight - 1)
  const { complete, ...saved } = row(prior)
  await f.db()('total_mblog').insert(saved)
  const queries = []
  f.pages(query => {
    queries.push(query)
    return response([post('1'), post('2', midnight + 86399), post('3', midnight + 86400)])
  })
  const { id } = await jobs.create({ ...config, fetchStartDate: '2024-02-28', fetchEndDate: '2024-03-01' })
  await state(jobs, 'complete')
  assert.equal(queries.length, 1)
  assert.deepEqual((await dailyReport(f.db(), id, '123', '2024-02')).days, [
    { date: '2024-02-28', status: 'grouped', expected: null, observed: 0, localCount: 1 },
    { date: '2024-02-29', status: 'grouped', expected: null, observed: 2, localCount: 2 },
  ])
  assert.deepEqual((await dailyReport(f.db(), id, '123', '2024-03')).days, [
    { date: '2024-03-01', status: 'grouped', expected: null, observed: 1, localCount: 1 },
  ])
  assert.deepEqual(await dailyReport(f.db(), id, '123', '2024-04'), { days: [], ranges: [] })
  await assert.rejects(dailyReport(f.db(), id, '123', '2024-13'), { status: 400 })
  await assert.rejects(dailyReport(f.db(), id, '456', '2024-02'), { status: 404 })
})

test('逐日核对跨月去重，重扫只重置异常天，本地历史和正常天保留', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const calls = []
  f.pages(({ page, startAt, endAt }) => {
    assert.equal(endAt - startAt, 86399)
    calls.push([startAt, page])
    if (startAt < midnight) return response([])
    if (startAt > midnight) return response(page === 1 ? [post('next', startAt)] : [], 1)
    if (page > 2) return response([], 51)
    return response(page === 1 ? firstPage : [post('50')], 51)
  })
  const { id } = await jobs.create({
    ...config, fetchStartDate: '2024-02-28', fetchEndDate: '2024-03-01', verifyDaily: true,
  })
  await state(jobs, 'needs_rescan')
  assert.deepEqual(calls, [
    [midnight + 86400, 1], [midnight + 86400, 2], [midnight, 1], [midnight, 2], [midnight, 3], [midnight - 86400, 1],
  ])
  const report = await dailyReport(f.db(), id, '123', '2024-02')
  const [empty, failed] = report.days
  assert.deepEqual(empty, { date: '2024-02-28', status: 'verified', expected: 0, observed: 0, localCount: 0 })
  assert.equal(failed.status, 'mismatch')
  assert.equal(failed.observed, 50)
  assert.equal(failed.expected, 51)
  assert.match(failed.issue, /重复/)
  f.pages(({ page, startAt }) => {
    calls.push([startAt, page])
    return response(page === 1 ? [post('1')] : [], 1)
  })
  await jobs.resume(id)
  await state(jobs, 'complete')
  assert.deepEqual(calls.slice(6), [[midnight, 1], [midnight, 2]])
  assert.deepEqual((await dailyReport(f.db(), id, '123', '2024-02')).days, [
    empty,
    { date: '2024-02-29', status: 'verified', expected: 1, observed: 1, localCount: 50 },
  ])
  assert.deepEqual((await dailyReport(f.db(), id, '123', '2024-03')).days, [
    { date: '2024-03-01', status: 'verified', expected: 1, observed: 1, localCount: 1 },
  ])
})

test('逐日核对略过已确认空的年和月，父区间汇总后仍能按月查到逐日结果', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const requests = new Set()
  f.pages(({ startAt, endAt, page }) => {
    const key = `${startAt}-${endAt}-${page}`
    assert.ok(!requests.has(key))
    requests.add(key)
    if (page > 1) {
      assert.deepEqual([startAt, endAt, page], [midnight, midnight + 86399, 2])
      return response([], 1)
    }
    return response(startAt <= midnight && midnight <= endAt ? [post('1')] : [])
  })
  const { id } = await jobs.create({
    ...config, fetchStartDate: '2023-01-01', fetchEndDate: '2024-12-31', verifyDaily: true,
  })
  const result = await state(jobs, 'complete')
  assert.equal(result.targets[0].verifiedPosts, 1)
  assert.equal(requests.size, 2 + 12 + 29 + 1)
  assert.equal((await f.db()('backup_range')).length, 2 + 12 + 29)
  assert.equal((await f.db()('backup_seen')).length, 0)
  for (const month of ['2023-12', '2024-01']) {
    const { days } = await dailyReport(f.db(), id, '123', month)
    assert.equal(days.length, 31)
    assert.ok(days.every(day => day.status === 'verified' && day.expected === 0 && day.observed === 0))
  }
  const { days } = await dailyReport(f.db(), id, '123', '2024-02')
  assert.equal(days.length, 29)
  assert.deepEqual(days[28], { date: '2024-02-29', status: 'verified', expected: 1, observed: 1, localCount: 1 })
  assert.ok(days.slice(0, 28).every(day => day.status === 'verified' && day.expected === 0))
})

test('中间页为空仍抓到计划末页，末页为空也不触发重扫', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const pages = []
  const results = [firstPage, [], [post('101')], []]
  f.pages(({ page }) => {
    pages.push(page)
    return response(results[page - 1], 151)
  })
  const { id } = await jobs.create(config)
  const result = await state(jobs, 'complete')
  assert.deepEqual(pages, [1, 2, 3, 4])
  assert.partialDeepStrictEqual(result.targets[0], { reportedPosts: 151, receivedPosts: 51, verifiedPosts: 51 })
  const { days } = await dailyReport(f.db(), id, '123', '2024-02')
  assert.partialDeepStrictEqual(days[0], { status: 'limited', expected: 151, observed: 51, localCount: 51 })
})

test('长文请求中断后重启，跳过列表和已经补全的详情', async t => {
  const f = await fixture(t)
  f.pages(singlePage(['1', '2'].map(id => ({ ...post(id), isLongText: true }))))
  f.details(p => {
    if (p.id === '2') throw problem('WEIBO_RATE_LIMITED')
    return row({ ...p, text: '第一篇长文', longTextLoaded: true })
  })
  let jobs = await f.open()
  const { id } = await jobs.create(config)
  const held = await state(jobs, 'waiting_network')
  assert.equal(held.targets[0].stage, 'details')
  assert.equal(held.targets[0].verifiedPosts, 2)
  assert.equal(held.targets[0].detailsCompleted, 1)
  assert.equal(held.pendingErrors, 1)

  jobs = await f.open()
  f.pages(() => assert.fail('已核对的列表不应重复请求'))
  f.details(p => {
    assert.equal(p.id, '2')
    return row({ ...p, text: '第二篇长文', longTextLoaded: true })
  })
  await jobs.resume(id)
  const done = await state(jobs, 'complete')
  assert.equal(done.pendingErrors, 0)
  assert.equal(done.targets[0].detailsCompleted, 2)
  const archived = await f.db()('total_mblog').orderBy('id').pluck('raw_json')
  assert.deepEqual(archived.map(json => JSON.parse(json).text), ['第一篇长文', '第二篇长文'])
})

test('跨任务复用转发中已补全的原文，摘要变更后重新读取', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  const original = { ...post('1234'), bid: 'Quote', isLongText: true, text: '第一版摘要', raw_text: '第一版 ...' }
  const calls = []
  f.details(p => {
    const quoted = p.retweeted_status
    if (!quoted.longTextLoaded) {
      calls.push(quoted.id)
      quoted.longTextLoaded = true
      quoted.text = quoted.raw_text = quoted.raw_text.slice(0, 3) + '全文'
    }
    return { ...row(p), is_article: 0 }
  })
  for (const id of ['51', '52', '53']) {
    if (id === '52') jobs = await f.open()
    if (id === '53') original.raw_text = '第二版 ...'
    f.pages(singlePage([{ ...post(id), retweeted_status: original }]))
    const created = await jobs.create({ ...config, verifyDaily: true })
    assert.equal((await state(jobs, 'complete', created.id)).pendingErrors, 0)
  }
  assert.deepEqual(calls, ['1234', '1234'])
  const rows = await f.db()('total_mblog').orderBy('id').pluck('raw_json')
  assert.deepEqual(rows.map(json => JSON.parse(json).retweeted_status.text), ['第一版全文', '第一版全文', '第二版全文'])
})

test('同一博主的转发、原微博和重启后的新任务按文章 ID 共用正文，保留各自的微博内容', async t => {
  const f = await fixture(t)
  const id = '2309404736166309265587'
  const page = { type: 'article', object_id: '1022:' + id }
  const article = { object_id: '1022:' + id, title: '北京真大', content: '<p>完整正文</p>' }
  const calls = []
  const reused = []
  const fetcher = new fetchModule.default(async url => {
    calls.push(url.searchParams.get('id'))
    return Response.json({ code: '100000', data: article })
  })
  f.details((p, options) => fetcher.fetchDetail('123', p, options))
  let jobs = await f.open((_jobId, event) => {
    if (event.event === 'article_reused') reused.push([event.postId, event.detailPostId, event.resourceId])
  })
  f.pages(singlePage([
    { ...post('11'), text: '转发评论', retweeted_status: { ...post('33'), page_info: page } },
    { ...post('22'), text: '分享', page_info: { type: 'article', page_url: 'https://weibo.com/ttarticle/p/show?id=' + id } },
  ]))
  const job = await jobs.create(config)
  const done = await state(jobs, 'complete', job.id)
  assert.deepEqual(done.targets[0].article, { total: 2, completed: 2, failed: 0 })
  assert.deepEqual(reused, [['22', '22', id]])
  jobs = await f.open()
  f.pages(singlePage([{ ...post('33'), text: '原博', page_info: page }]))
  const next = await jobs.create({ ...config, verifyDaily: true })
  assert.equal((await state(jobs, 'complete', next.id)).pendingErrors, 0)
  assert.deepEqual(calls, [id])
  const rows = (await f.db()('total_mblog').orderBy('id').pluck('raw_json')).map(json => JSON.parse(json))
  assert.deepEqual(rows.map(p => p.text), ['转发评论', '分享', '原博'])
  assert.equal(rows[0].article, undefined)
  assert.deepEqual(rows.map(p => p.article ?? p.retweeted_status.article), [article, article, article])
})

test('文章缓存识别旧版链接，隔离不同博主，跳过空正文、无权限和删除记录', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const id = '1001603870474080811584'
  const link = { type: 'article', page_url: 'https://weibo.com/p/' + id }
  const other = { type: 'article', object_id: '1022:2309404080000000000001' }
  const article = { title: '同标题', content: '旧版正文' }
  for (const [uid, entry] of [
    ['123', { ...post('01'), page_info: link, article }],
    ['456', { ...post('02'), page_info: other, article }],
    ['123', { ...post('03'), page_info: other, article: { ...article, content: '  ' } }],
    ['123', { ...post('04'), page_info: other, articleUnavailable: true }],
    ['123', { ...post('05'), page_info: other, articleDeleted: true }],
  ]) {
    const { complete, ...data } = fetchModule.archiveRow(uid, entry)
    await f.db()('total_mblog').insert(data)
  }
  const calls = []
  const fetcher = new fetchModule.default(async url => {
    calls.push(url.searchParams.get('id'))
    return Response.json({ code: '100000', data: { title: '同标题', content: '另一篇正文' } })
  })
  f.details((p, options) => fetcher.fetchDetail('123', p, options))
  f.pages(singlePage([{
    ...post('11'), page_info: other, retweeted_status: { ...post('12'), page_info: link },
  }]))
  const job = await jobs.create(config)
  assert.equal((await state(jobs, 'complete', job.id)).pendingErrors, 0)
  assert.deepEqual(calls, ['2309404080000000000001'])
  const saved = JSON.parse((await f.db()('total_mblog').where('id', '11').first()).raw_json)
  assert.deepEqual(saved.retweeted_status.article, article)
  assert.equal(saved.article.content, '另一篇正文')
})

test('写入详情补抓记录失败时同时回滚微博和断点', async t => {
  const f = await fixture(t)
  f.pages(singlePage([{ ...post('10'), isLongText: true }]))
  f.details(p => ({ ...row(p), complete: false }))
  const jobs = await f.open()
  await f.db().raw("CREATE TRIGGER fail_insert BEFORE INSERT ON pending_detail BEGIN SELECT RAISE(ABORT, 'fixture'); END")
  const { id } = await jobs.create(config)
  const failed = await state(jobs, 'failed')
  assert.equal(failed.targets[0].nextPage, 1)
  assert.equal(failed.targets[0].pagesCommitted, 0)
  assert.deepEqual(await f.db()('total_mblog'), [])
  await f.db().raw('DROP TRIGGER fail_insert')
  await jobs.resume(id)
  assert.equal((await state(jobs, 'complete')).pendingErrors, 1)
})

test('补抓明细仅处理选定日期范围内的失败项，不重复抓列表', async t => {
  const f = await fixture(t)
  f.pages(() => response([post('1'), post('2', midnight - 86400)].map(p => ({ ...p, isLongText: true }))))
  f.details(p => ({ ...row(p), complete: false }))
  const jobs = await f.open()
  await jobs.create({ ...config, fetchStartDate: '2024-02-28' })
  assert.equal((await state(jobs, 'complete')).pendingErrors, 2)
  f.pages(() => assert.fail('不应再次抓取列表'))
  f.details(p => {
    assert.equal(p.id, '1')
    return row(p)
  })
  const { id } = await jobs.create({ ...config, onlyRetry: true })
  assert.equal((await state(jobs, 'complete', id)).pendingErrors, 0)
  assert.deepEqual(await f.db()('pending_detail').pluck('post_id'), ['2'])
})

test('任务卡补抓只处理原任务仍缺失的微博，补齐后保留原任务的失败记录和待核对时段', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const long = id => ({ ...post(id), isLongText: true })
  f.pages(singlePage([long('1'), long('2'), long('2')]))
  f.details(p => ({ ...row(p), complete: false }))
  const { id } = await jobs.create({ ...config, verifyDaily: true, retryDetailOf: '伪造来源', imageQuilty: 'none', exportPdf: true,
    postAtOrderBy: 'asc', outputStartAtMs: midnight * 1000, outputEndAtMs: (midnight + 86399) * 1000 })
  const original = await state(jobs, 'needs_rescan', id)
  assert.equal(original.config.retryDetailOf, undefined)
  assert.equal(original.pendingErrors, 2)
  assert.equal(original.targets[0].longText.failed, 2)
  assert.equal(original.targets[0].pendingRanges, 1)
  // 同账号、同一天，之后由其他任务写入的待补项不能被这张卡片的按钮带上。
  const { complete, ...unrelated } = row(long('3'))
  await f.db()('total_mblog').insert(unrelated)
  await f.db()('pending_detail').insert({ account_uid: '123', post_id: '3' })
  f.pages(() => assert.fail('仅补详情不需要重新抓取列表'))
  const calls = []
  f.details(p => {
    calls.push(p.id)
    if (calls.length === 2) return { ...row(p), complete: false }
    return row({ ...p, text: '已补全', longTextLoaded: true })
  })
  const first = await jobs.retryDetails(id)
  assert.deepEqual(first.config, {
    ...original.config, onlyRetry: true, verifyDaily: false, isSkipFetch: false, retryDetailOf: id,
  })
  assert.equal((await state(jobs, 'complete', first.id)).pendingErrors, 1)
  assert.deepEqual((await jobs.page(1, 'issue')).jobPage.ids, [first.id, id])
  assert.deepEqual((await jobs.page(1, 'complete')).jobPage.ids, [])
  assert.deepEqual(calls, ['1', '2'])
  assert.deepEqual(await state(jobs, 'needs_rescan', id), { ...original, pendingErrors: 1 })
  const second = await jobs.retryDetails(first.id)
  assert.equal(second.config.retryDetailOf, first.id)
  assert.equal((await state(jobs, 'complete', second.id)).pendingErrors, 0)
  assert.deepEqual((await jobs.page(1, 'issue')).jobPage.ids, [id])
  assert.deepEqual((await jobs.page(1, 'complete')).jobPage.ids, [second.id, first.id])
  assert.deepEqual(calls, ['1', '2', '2'])
  assert.deepEqual(await state(jobs, 'needs_rescan', id), { ...original, pendingErrors: 0 })
  assert.deepEqual(await f.db()('pending_detail').pluck('post_id'), ['3'])
  await assert.rejects(jobs.retryDetails(id), { code: 'NO_PENDING_DETAILS' })
  await assert.rejects(jobs.retryDetails('missing'), { status: 404 })
})

test('生成 HTML 时可同时补抓，沿用原登录账号，同源任务不能重复排队或同时恢复', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const rendering = gate('原任务生成 HTML')
  f.html(signal => rendering.block(signal))
  f.pages(singlePage([{ ...post('1'), isLongText: true }]))
  f.details(() => { throw problem('WEIBO_UNAVAILABLE') })
  const { id } = await jobs.create(config)
  assert.equal((await state(jobs, 'waiting_network', id)).pendingErrors, 1)
  await assert.rejects(jobs.retryDetails(id), { code: 'FETCH_NOT_FINISHED' })
  f.details(p => ({ ...row(p), complete: false }))
  await jobs.resume(id)
  const exportSignal = await rendering.entered()
  f.html(undefined)
  f.identity({ state: 'authenticated', uid: '999' })
  const retry = await jobs.retryDetails(id)
  assert.equal(retry.loginUid, '888')
  assert.equal((await state(jobs, 'waiting_login', retry.id)).targets[0].stage, 'details')
  f.identity({ state: 'authenticated', uid: '888' })
  const fetching = gate('补抓长文')
  f.details(async (p, { signal }) => {
    await fetching.block(signal)
    return row({ ...p, text: '完整长文', longTextLoaded: true })
  })
  const attempts = await Promise.allSettled([jobs.retryDetails(id), jobs.retryDetails(id)])
  const next = attempts.find(item => item.status === 'fulfilled')?.value
  assert.ok(next)
  assert.equal(attempts.find(item => item.status === 'rejected')?.reason.code, 'DETAIL_RETRY_ACTIVE')
  const fetchSignal = await fetching.entered()
  assert.equal((await state(jobs, 'running', id)).phase, 'html')
  const waiting = await jobs.create({ ...config, configList: [{ uid: '456' }] })
  await assert.rejects(jobs.retryDetails(id), { code: 'DETAIL_RETRY_ACTIVE' })
  await assert.rejects(jobs.resume(retry.id), { code: 'DETAIL_RETRY_ACTIVE' })
  await jobs.pause(id)
  assert.equal((await state(jobs, 'paused', id)).phase, 'html')
  assert.equal(exportSignal.aborted, true)
  assert.equal(fetchSignal.aborted, false)
  assert.partialDeepStrictEqual(await jobs.inspect(waiting.id), { status: 'queued', phase: 'fetch' })
  await jobs.pause(waiting.id)
  fetching.release()
  assert.equal((await state(jobs, 'complete', next.id)).pendingErrors, 0)
  assert.equal((await state(jobs, 'paused', id)).pendingErrors, 0)
  await state(jobs, 'waiting_login', retry.id)
})

test('多账号与详情共用一个抓取名额，抓取和导出可同时运行，两条队列可分别暂停和继续', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const longText = gate('A 的第一个账号补长文')
  const article = gate('A 的第二个账号补文章')
  const fetchB = gate('B 抓取')
  const fetchC = gate('C 抓取')
  const exportA = gate('A 导出')
  const exportB = gate('B 导出')
  const requests = []
  const exports = []
  f.pages(async ({ page }, { signal }, uid) => {
    requests.push(uid)
    if (page > 1) return response([], uid === '123' ? 2 : 1)
    if (uid === '123') return response([post('1'), { ...post('2'), isLongText: true }])
    if (uid === '456') return response([{ ...post('3'), user: { id: uid }, page_info: { type: 'article', object_id: '1022:2309404080000000000001' } }])
    await (uid === '777' ? fetchB : fetchC).block(signal)
    return response([])
  })
  f.details(async (p, { signal }) => {
    if (p.isLongText) {
      await longText.block(signal)
      return row({ ...p, text: '完整长文', longTextLoaded: true })
    }
    await article.block(signal)
    return { ...row({ ...p, article: { title: '标题', content: '正文' } }), is_article: 1 }
  })
  f.html(async (signal, report, { jobId, config }) => {
    exports.push(jobId)
    const uid = config.configList[0].uid
    if (uid === '999') return
    report(imageProgress(uid === '123' ? 5 : 12))
    await (uid === '123' ? exportA : exportB).block(signal, report)
  })
  const a = await jobs.create({ ...config, configList: [{ uid: '123' }, { uid: '456' }] })
  await longText.entered()
  const b = await jobs.create({ ...config, configList: [{ uid: '777' }] })
  assert.equal((await jobs.inspect(b.id)).status, 'queued')
  longText.release()
  await article.entered()
  assert.deepEqual(requests, ['123', '123', '456', '456'])
  assert.deepEqual(exports, [])
  assert.equal((await jobs.inspect(b.id)).status, 'queued')
  article.release()

  const [reportA] = await Promise.all([exportA.entered(), fetchB.entered()])
  const c = await jobs.create({ ...config, configList: [{ uid: '999' }] })
  assert.partialDeepStrictEqual(await jobs.inspect(a.id), { status: 'running', phase: 'html', exportProgress: imageProgress(5) })
  assert.partialDeepStrictEqual(await jobs.inspect(b.id), { status: 'running', phase: 'fetch' })
  assert.partialDeepStrictEqual(await jobs.inspect(c.id), { status: 'queued', phase: 'fetch' })
  assert.equal((await jobs.inspect(b.id)).exportProgress, undefined)
  await jobs.pause(c.id)
  assert.partialDeepStrictEqual(await jobs.inspect(c.id), { status: 'paused', phase: 'fetch' })
  await jobs.resume(c.id)
  assert.deepEqual(requests, ['123', '123', '456', '456', '777'])
  fetchB.release()
  await fetchC.entered()
  assert.partialDeepStrictEqual(await jobs.inspect(b.id), { status: 'queued', phase: 'html' })
  assert.deepEqual(exports, [a.id])
  await jobs.pause(b.id)
  exportA.release()
  await state(jobs, 'complete', a.id)
  assert.partialDeepStrictEqual(await jobs.inspect(b.id), { status: 'paused', phase: 'html' })
  await jobs.resume(b.id)
  await exportB.entered()
  reportA(imageProgress(29))
  assert.deepEqual((await jobs.inspect(a.id)).exportProgress, imageProgress(5))
  assert.deepEqual((await jobs.inspect(b.id)).exportProgress, imageProgress(12))
  assert.equal((await jobs.inspect(c.id)).exportProgress, undefined)
  fetchC.release()
  assert.equal((await state(jobs, 'queued', c.id)).phase, 'html')
  assert.deepEqual(exports, [a.id, b.id])
  exportB.release()
  await state(jobs, 'complete', c.id)
  assert.deepEqual(exports, [a.id, b.id, c.id])
  assert.deepEqual(requests, ['123', '123', '456', '456', '777', '999'])
})

test('任务列表在最近 100 项之外保留两条队列里仍在执行和等待的任务', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const fetching = gate('抓取未结束')
  const exporting = gate('导出未结束')
  f.pages(async (_query, { signal }) => { await fetching.block(signal); return response([]) })
  f.html(signal => exporting.block(signal))
  const online = await jobs.create(config)
  const offline = await jobs.create({ ...config, isSkipFetch: true })
  await Promise.all([fetching.entered(), exporting.entered()])
  const waiting = await jobs.create(config)
  const now = Date.now()
  await f.db()('backup_job').insert(Array.from({ length: 101 }, (_, i) => ({
    id: 'history-' + i, status: 'complete', phase: 'html', config: JSON.stringify(config),
    created_at: now + i + 1, updated_at: now + i + 1,
  })))
  const list = await jobs.list()
  assert.equal(list.length, 103)
  assert.deepEqual(list.filter(job => job.status === 'running').map(job => job.id).sort(), [online.id, offline.id].sort())
  assert.equal(list.find(job => job.status === 'queued')?.id, waiting.id)

  const page = await jobs.page(1, 'all', 'history-0')
  const ids = Array.from({ length: 10 }, (_, index) => 'history-' + (100 - index))
  assert.deepEqual(page.jobPage, { page: 1, total: 104, matched: 104, ids })
  assert.deepEqual(page.jobs.map(job => job.id), [...ids, 'history-0', waiting.id, offline.id, online.id])
  const active = await jobs.page(1, 'active', online.id)
  assert.deepEqual(active.jobPage.ids, [waiting.id, offline.id, online.id])
  assert.equal(active.jobs.length, 3)
  assert.deepEqual((await jobs.page(99, 'complete')).jobPage, {
    page: 11, total: 104, matched: 101, ids: ['history-0'],
  })
  await jobs.remove('history-0')
  const last = await jobs.page(11, 'complete', 'history-0')
  assert.deepEqual(last.jobPage, {
    page: 10, total: 103, matched: 100, ids: Array.from({ length: 10 }, (_, index) => 'history-' + (10 - index)),
  })
  assert.ok(!last.jobs.some(job => job.id === 'history-0'))
})

test('任务中心按筛选结果分页，同一时间创建的任务按写入顺序倒排', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const statuses = ['paused', 'interrupted', 'waiting_login', 'failed', 'waiting_network', 'complete', 'deleted']
  await f.db()('backup_job').insert(statuses.map(status => ({
    id: status, status, phase: 'fetch', config: JSON.stringify(config), created_at: 1, updated_at: 1,
  })))
  assert.deepEqual((await jobs.page(0, 'paused')).jobPage, {
    page: 1, total: 6, matched: 2, ids: ['interrupted', 'paused'],
  })
  assert.deepEqual((await jobs.page(1, 'issue')).jobPage.ids, ['waiting_network', 'failed', 'waiting_login'])
  assert.deepEqual((await jobs.page(2, 'active')).jobPage, { page: 1, total: 6, matched: 0, ids: [] })
})

test('删除任务会停止抓取和导出，重启后仍隐藏，保留已入库微博和已发布的分卷', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  const fetching = gate('正在抓取第二页')
  const exporting = gate('正在导出第二卷')
  const pages = []
  f.pages(async ({ page }, { signal }) => {
    pages.push(page)
    if (page === 1) return response(firstPage, 51)
    await fetching.block(signal)
    return response([post('51')], 51)
  })
  f.html(async (signal, _report, { onVolumePublished }) => {
    await onVolumePublished({ id: '123-1', filename: '第一卷.zip', archivePath: 'first.zip' })
    await exporting.block(signal)
  })
  const online = await jobs.create(config)
  const fetchSignal = await fetching.entered()
  const offline = await jobs.create({ ...config, isSkipFetch: true })
  const exportSignal = await exporting.entered()
  const waiting = await jobs.create({ ...config, configList: [{ uid: '456' }] })
  assert.deepEqual(await jobs.remove(waiting.id), { deleted: true })
  assert.deepEqual(await jobs.remove(online.id), { deleted: true })
  assert.equal(fetchSignal.aborted, true)
  assert.equal(exportSignal.aborted, false)
  assert.deepEqual((await jobs.list()).map(job => job.id), [offline.id])
  assert.deepEqual(await jobs.remove(offline.id), { deleted: true })
  assert.equal(exportSignal.aborted, true)
  assert.deepEqual(await jobs.list(), [])
  jobs = await f.open()
  assert.deepEqual(await jobs.list(), [])
  await assert.rejects(jobs.resume(online.id), { code: 'JOB_NOT_FOUND' })
  assert.deepEqual(await f.db()('backup_job').pluck('status'), ['deleted', 'deleted', 'deleted'])
  assert.deepEqual(pages, [1, 2])
  assert.equal((await f.db()('total_mblog').pluck('id')).length, firstPage.length)
  assert.deepEqual(await f.db()('backup_artifact').select('job_id', 'archive_path'),
    [{ job_id: offline.id, archive_path: 'first.zip' }])
})

test('本地导出无需等待抓取，暂停抓取不打断导出，导出失败不打断恢复后的抓取', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  let fetching = gate('首次抓取')
  const offline = gate('本地档案导出')
  f.pages(async ({ page }, { signal }) => {
    if (page > 1) return response([], 1)
    await fetching.block(signal)
    return response([post('1')])
  })
  f.html(async (signal, report, { config }) => {
    if (!config.isSkipFetch) return
    report(imageProgress(4))
    await offline.block(signal)
    throw new Error('本地导出失败')
  })
  const onlineJob = await jobs.create(config)
  const firstSignal = await fetching.entered()
  const offlineJob = await jobs.create({ ...config, isSkipFetch: true })
  const exportSignal = await offline.entered()
  await jobs.pause(onlineJob.id)
  assert.equal((await state(jobs, 'paused', onlineJob.id)).phase, 'fetch')
  assert.equal(firstSignal.aborted, true)
  assert.equal(exportSignal.aborted, false)
  assert.equal((await jobs.inspect(offlineJob.id)).status, 'running')
  fetching = gate('手动恢复抓取')
  await jobs.resume(onlineJob.id)
  const resumedSignal = await fetching.entered()
  offline.release()
  assert.deepEqual((await state(jobs, 'failed', offlineJob.id)).exportProgress, imageProgress(4))
  assert.equal(resumedSignal.aborted, false)
  assert.partialDeepStrictEqual(await jobs.inspect(onlineJob.id), { status: 'running', phase: 'fetch' })
  fetching.release()
  const completed = await state(jobs, 'complete', onlineJob.id)
  assert.equal(completed.targets[0].verifiedPosts, 1)
  assert.equal(completed.exportProgress, undefined)
})

test('新建和跳过抓取均默认仅 PDF，格式至少选一种，分卷名在列表和下载中同步更新', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  const filename = '合成账号(123)-微博整理-第001卷(共001卷)-1条-(2024-02-29~2024-02-29)_推荐使用多看阅读打开.pdf'
  f.html(async (_signal, _report, { config, onVolumePublished, onPdfNamesReady }) => {
    assert.equal(config.exportPdf, true)
    assert.equal(config.exportHtml, false)
    const file = { id: '123-1-pdf', accountUid: '123', filename: filename.replace('(共001卷)', ''), archivePath: 'fixture.pdf' }
    await onVolumePublished(file)
    const final = { ...file, filename, archivePath: join('分卷', filename) }
    await onPdfNamesReady([final])
    return [final]
  })
  for (const invalid of [{ exportHtml: false, exportPdf: false }, { exportHtml: 1 }, { exportPdf: 'true' }, { exportPdf: null }]) {
    await assert.rejects(jobs.create({ ...config, ...invalid }), { status: 400, code: 'INVALID_CONFIG' })
  }
  for (const isSkipFetch of [false, true]) {
    const { id } = await jobs.create({ ...config, isSkipFetch, volumeSplitCount: 99999 })
    const result = await state(jobs, 'complete', id)
    assert.deepEqual(result.artifacts, [{ id: '123-1-pdf', filename }])
    assert.equal(result.config.pdfVolumeSizeMb, 250)
    assert.equal(result.config.exportHtml, false)
    jobs = await f.open()
    assert.equal((await jobs.getArtifact(id, '123-1-pdf')).filename, filename)
    assert.equal((await jobs.getArtifact(id, '123-1-pdf')).archivePath, join('分卷', filename))
    assert.equal((await jobs.listArtifacts(id))[0].filename, filename)
    await assert.rejects(jobs.getArtifact(id, '123-1'), { status: 404 })
  }
})

test('图片模式默认自动，保留原图或无图的选择，旧模式回退到自动，纯文本始终无图', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const offline = { ...config, isSkipFetch: true }
  let rendered
  f.html(async (_signal, _report, { config }) => { rendered = config.imageQuilty })
  for (const [input, expected] of [
    [{}, 'auto'], [{ imageQuilty: 'auto' }, 'auto'],
    [{ imageQuilty: 'raw', exportHtml: true, exportPdf: false }, 'raw'],
    [{ imageQuilty: 'none', exportHtml: true }, 'none'],
    [{ imageQuilty: 'default' }, 'auto'], [{ imageQuilty: 'hd' }, 'auto'],
    [{ imageQuilty: 'raw', exportPdf: false, exportMarkdown: true }, 'none'],
  ]) {
    const job = await jobs.create({ ...offline, ...input })
    assert.equal(job.config.imageQuilty, expected)
    await state(jobs, 'complete', job.id)
    assert.equal(rendered, expected)
  }
  const old = await jobs.create({ ...offline, imageQuilty: 'raw' })
  await state(jobs, 'complete', old.id)
  await f.db()('backup_job').where({ id: old.id }).update({ config: JSON.stringify({ ...old.config, imageQuilty: 'hd' }) })
  assert.equal((await jobs.inspect(old.id)).config.imageQuilty, 'auto')
})

test('HTML 每卷默认 5000 条，允许更大的正整数，拒绝无效条数', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const offline = { ...config, isSkipFetch: true, exportHtml: true, exportPdf: false }
  for (const volumeSplitCount of [0, -1, 5000.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(jobs.create({ ...offline, volumeSplitCount }), { status: 400, code: 'INVALID_CONFIG' })
  }
  for (const volumeSplitCount of [undefined, 5001, 10000]) {
    const job = await jobs.create({ ...offline, volumeSplitCount })
    assert.equal(job.config.volumeSplitCount, volumeSplitCount ?? 5000)
    await state(jobs, 'complete', job.id)
  }
})

test('任务按年默认 5000 MB，指定的上限优先，超出范围时拒绝创建', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const offline = { ...config, isSkipFetch: true, volumeSplitBy: 'year' }
  for (const mb of [99, 5001, 2000.5]) {
    await assert.rejects(jobs.create({ ...offline, pdfVolumeSizeMb: mb }), { status: 400, code: 'INVALID_CONFIG' })
  }
  for (const mb of [undefined, 500, 2800, 5000]) {
    const job = await jobs.create({ ...offline, pdfVolumeSizeMb: mb })
    assert.equal(job.config.pdfVolumeSizeMb, mb ?? 5000)
    await state(jobs, 'complete', job.id)
  }
})

test('旧分卷再次保存时补全 UID 和总卷数，同名账号和不同格式各自计数，不改原始记录', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  const { id } = await jobs.create({ ...config, configList: [{ uid: '123' }, { uid: '456' }], isSkipFetch: true })
  await state(jobs, 'complete', id)
  const old = name => '示例-微博整理-' + name + '1条-(2024-02-29~2024-02-29)'
  const saved = [
    ['123-1', old('') + '.zip'], ['123-1-pdf', old('第001卷-') + '.pdf'],
    ['123-2-pdf', old('第002卷-') + '.pdf'], ['456-1-pdf', old('第001卷-') + '.pdf'],
  ]
  await f.db()('backup_artifact').insert(saved.map(([key, filename]) => ({
    job_id: id, account_uid: key.split('-')[0], id: key, filename, archive_path: 'file-' + key,
  }))).onConflict(['job_id', 'id']).merge()
  const files = await jobs.listArtifacts(id)
  const expected = [
    '示例(123)-微博整理-HTML-第001卷(共001卷)-1条-(2024-02-29~2024-02-29).zip',
    '示例(123)-微博整理-第001卷(共002卷)-1条-(2024-02-29~2024-02-29)_推荐使用多看阅读打开.pdf',
    '示例(123)-微博整理-第002卷(共002卷)-1条-(2024-02-29~2024-02-29)_推荐使用多看阅读打开.pdf',
    '示例(456)-微博整理-第001卷(共001卷)-1条-(2024-02-29~2024-02-29)_推荐使用多看阅读打开.pdf',
  ]
  assert.deepEqual(files.map(file => file.filename), expected)
  assert.deepEqual((await jobs.list())[0].artifacts.map(file => file.filename), expected)
  assert.equal((await jobs.getArtifact(id, '123-2-pdf')).filename, expected[2])
  assert.equal((await f.db()('backup_artifact').where({ job_id: id, id: '123-2-pdf' }).first()).filename, saved[2][1])
  const pdf = f.db()('backup_artifact').where({ job_id: id, id: '123-2-pdf' })
  const oldPdf = expected[2].replace('_推荐使用多看阅读打开', '').replace('共002卷', '共003卷')
  await pdf.clone().update({ filename: oldPdf })
  assert.equal((await jobs.getArtifact(id, '123-2-pdf')).filename, expected[2].replace('共002卷', '共003卷'))
  await pdf.clone().update({ filename: '长'.repeat(100) + oldPdf })
  const longName = (await jobs.getArtifact(id, '123-2-pdf')).filename
  assert.ok(Buffer.byteLength(longName) <= 255 && longName.length <= 200)
  assert.ok(longName.endsWith('(123)-微博整理-第002卷(共003卷)-1条-(2024-02-29~2024-02-29)_推荐使用多看阅读打开.pdf'))
  await pdf.clone().update({ filename: '示例-微博整理-(2024-02-29~2024-03-01).pdf' })
  assert.equal((await jobs.getArtifact(id, '123-2-pdf')).filename, '示例-微博整理-(2024-02-29~2024-03-01)_推荐使用多看阅读打开.pdf')
  const zip = f.db()('backup_artifact').where({ job_id: id, id: '123-1' })
  const named = expected[0].replace('共001卷', '共003卷')
  await zip.clone().update({ filename: named.replace('-HTML-', '-') })
  assert.equal((await jobs.getArtifact(id, '123-1')).filename, named)
  await zip.clone().update({ filename: named })
  assert.equal((await jobs.listArtifacts(id))[0].filename, named)
  await zip.clone().update({ filename: '示例-微博整理-(2024-02-29~2024-03-01).zip' })
  assert.equal((await jobs.getArtifact(id, '123-1')).filename, '示例-微博整理-HTML-(2024-02-29~2024-03-01).zip')
})

test('两种格式分别保存，PDF 导出失败后 ZIP 仍可下载，重启继续时保留两个独立文件', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  const zip = { id: '123-1', accountUid: '123', filename: '微博归档.zip', archivePath: 'fixture.zip' }
  const pdf = { id: '123-1-pdf', accountUid: '123', filename: '微博归档.pdf', archivePath: 'fixture.pdf' }
  const requested = []
  let browserAvailable = false
  f.html(async (_signal, _report, { config, onVolumePublished }) => {
    requested.push([config.exportPdf, config.exportHtml])
    await onVolumePublished(zip)
    if (!config.exportPdf) return [zip]
    if (!browserAvailable) throw new PdfBrowserError('找不到 Edge 或 Chrome')
    await onVolumePublished(pdf)
    return [zip, pdf]
  })
  const offline = { ...config, isSkipFetch: true, exportHtml: true }
  const job = await jobs.create({ ...offline, exportPdf: false, pdfVolumeSizeMb: 1 })
  assert.equal(job.config.exportPdf, false)
  assert.equal((await state(jobs, 'complete', job.id)).artifacts.length, 1)
  const { id } = await jobs.create({ ...offline, exportPdf: true })
  const failed = await state(jobs, 'failed', id)
  assert.equal(failed.phase, 'html')
  assert.equal(failed.config.exportPdf, true)
  assert.match(failed.error, /找不到 Edge 或 Chrome/)
  assert.equal((await jobs.getArtifact(id, zip.id)).archivePath, zip.archivePath)
  await assert.rejects(jobs.getArtifact(id, pdf.id), { status: 404 })
  jobs = await f.open()
  browserAvailable = true
  await jobs.resume(id)
  const done = await state(jobs, 'complete', id)
  assert.deepEqual(done.artifacts, [zip, pdf].map(({ id, filename }) => ({ id, filename })))
  assert.equal((await jobs.getArtifact(id, pdf.id)).archivePath, pdf.archivePath)
  assert.deepEqual(requested, [[false, true], [true, true], [true, true]])
})

test('生成 HTML 时实时显示图片进度，合并写入，暂停与重启后保留最后进度', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const f = await fixture(t)
  let jobs = await f.open()
  const rendering = gate('图片进度')
  f.html((signal, report) => rendering.block(signal, report))
  const { id } = await jobs.create({ ...config, isSkipFetch: true })
  const report = await rendering.entered()
  const stored = async () => (await f.db()('backup_job').where({ id }).first('export_progress')).export_progress
  const progress = {
    stage: 'images', total: 300, downloaded: 0, cached: 12, failed: 1,
    volumes: 3, completedVolumes: 1, reusedVolumes: 1, pages: 26,
  }
  for (let n = 1; n <= 200; n++) {
    progress.downloaded = n
    report(progress)
  }
  const live = (await jobs.list())[0].exportProgress
  assert.deepEqual(live, progress)
  assert.equal(await stored(), null)
  t.mock.timers.tick(1000)
  assert.deepEqual(JSON.parse(await stored()), live)
  progress.downloaded++
  report(progress)
  assert.equal(live.downloaded, 200)
  assert.deepEqual((await jobs.inspect(id)).exportProgress, progress)
  assert.deepEqual(JSON.parse(await stored()), live)
  await jobs.pause(id)
  assert.deepEqual((await state(jobs, 'paused', id)).exportProgress, progress)
  assert.deepEqual(JSON.parse(await stored()), progress)
  report({ ...progress, downloaded: 299 })
  t.mock.timers.tick(2000)
  jobs = await f.open()
  assert.deepEqual((await state(jobs, 'paused', id)).exportProgress, progress)
})

test('旧任务升级后仍可导出，失败时保存进度，重新导出从空进度开始并保留最终结果', async t => {
  const f = await fixture(t)
  let jobs = await f.open()
  const { id } = await jobs.create({ ...config, isSkipFetch: true })
  await state(jobs, 'complete', id)
  await f.db().raw('ALTER TABLE backup_job DROP COLUMN export_progress')
  await f.db()('backup_job').where({ id }).update({ status: 'paused' })
  jobs = await f.open()
  assert.equal((await jobs.inspect(id)).exportProgress, undefined)
  const packing = {
    stage: 'packing', total: 23, downloaded: 18, cached: 4, failed: 1,
    volumes: 2, completedVolumes: 1, reusedVolumes: 0, pages: 12,
  }
  f.html((_signal, report) => {
    report(packing)
    throw new Error('打包失败')
  })
  await jobs.resume(id)
  assert.deepEqual((await state(jobs, 'failed', id)).exportProgress, packing)
  jobs = await f.open()
  assert.deepEqual((await jobs.inspect(id)).exportProgress, packing)
  const done = { ...packing, stage: 'complete', completedVolumes: 2, reusedVolumes: 1 }
  f.html(async (_signal, report) => {
    assert.equal((await jobs.inspect(id)).exportProgress, undefined)
    assert.equal((await f.db()('backup_job').where({ id }).first('export_progress')).export_progress, null)
    report(done)
  })
  await jobs.resume(id)
  assert.deepEqual((await state(jobs, 'complete', id)).exportProgress, done)
  jobs = await f.open()
  assert.deepEqual((await jobs.inspect(id)).exportProgress, done)
})

test('无效日期拒绝入队，空日期正常完成，失败响应可从原日期重试', async t => {
  const f = await fixture(t)
  const jobs = await f.open()
  await assert.rejects(jobs.create({ ...config, fetchStartDate: '2024-03-01' }), { status: 400 })
  await assert.rejects(jobs.create({ ...config, fetchEndDate: '2023-02-29' }), { status: 400 })
  assert.deepEqual(await jobs.list(), [])
  f.pages(() => { throw problem('WEIBO_UNAVAILABLE') })
  const { id } = await jobs.create(config)
  assert.equal((await state(jobs, 'waiting_network')).targets[0].verifiedRanges, 0)
  f.pages(() => response([]))
  await jobs.resume(id)
  const empty = await state(jobs, 'complete')
  assert.equal(empty.targets[0].verifiedRanges, 1)
  assert.equal(empty.targets[0].verifiedPosts, 0)
})

test('关闭服务同时中断抓取和导出，重启后两条队列均等待手动继续', async t => {
  const f = await fixture(t)
  const fetching = gate('抓取第二页')
  const exporting = gate('离线导出')
  f.pages(async ({ page }, { signal }) => {
    if (page === 1) return response(firstPage, 51)
    await fetching.block(signal)
    return response([post('51')], 51)
  })
  f.html(async (signal, report) => {
    report(imageProgress(16))
    await exporting.block(signal)
  })
  let jobs = await f.open()
  const running = await jobs.create(config)
  const fetchSignal = await fetching.entered()
  const offline = await jobs.create({ ...config, isSkipFetch: true })
  const exportSignal = await exporting.entered()
  const queued = await jobs.create({ ...config, isSkipFetch: true })
  const interrupted = await jobs.create(config)
  assert.partialDeepStrictEqual(await jobs.inspect(queued.id), { status: 'queued', phase: 'html' })
  assert.partialDeepStrictEqual(await jobs.inspect(interrupted.id), { status: 'queued', phase: 'fetch' })
  await jobs.shutdown()
  assert.equal(fetchSignal.aborted, true)
  assert.equal(exportSignal.aborted, true)
  // 模拟异常退出留下的两种状态，以及旧服务正常退出留下的中断记录。
  const previous = { running, queued, interrupted }
  for (const [status, job] of Object.entries(previous)) {
    await f.db()('backup_job').where({ id: job.id }).update({ status })
  }
  const pages = []
  f.pages(({ page }) => {
    pages.push(page)
    return response(page === 2 ? [post('51')] : [], 51)
  })
  f.html(undefined)
  jobs = await f.open()
  const assertPaused = async jobsToCheck => {
    const list = await jobs.list()
    for (const { id } of jobsToCheck) {
      assert.partialDeepStrictEqual(list.find(job => job.id === id), { status: 'paused', artifacts: [] })
    }
  }
  await assertPaused([...Object.values(previous), offline])
  assert.deepEqual((await jobs.inspect(offline.id)).exportProgress, imageProgress(16))
  const fresh = await jobs.create({ ...config, isSkipFetch: true })
  await state(jobs, 'complete', fresh.id)
  await assertPaused([...Object.values(previous), offline])
  assert.deepEqual(pages, [])
  assert.equal((await state(jobs, 'paused', running.id)).targets[0].nextPage, 2)
  assert.equal((await f.db()('backup_seen')).length, 50)

  await jobs.resume(running.id)
  assert.equal((await state(jobs, 'complete', running.id)).targets[0].verifiedPosts, 51)
  assert.deepEqual(pages, [2, 3])
  await assertPaused([queued, interrupted, offline])
  await jobs.resume(offline.id)
  assert.equal((await state(jobs, 'complete', offline.id)).artifacts.length, 1)
  await assertPaused([queued, interrupted])
  await jobs.resume(queued.id)
  assert.equal((await state(jobs, 'complete', queued.id)).artifacts.length, 1)
  await assertPaused([interrupted])
})

test('抓取前重新验证已登录账号，桌面会话失效时不读取微博，继续时再次验证', async t => {
  const checks = []
  let expired = false
  const auth = createWeiboAuth({
    dataDir: 'unused',
    store: { load: async () => ({ uid: '888', cookies: ['.weibo.cn', '.weibo.com'].map(domain =>
      ({ name: 'SUB', value: 'test', domain, path: '/', expires: -1 })) }) },
    fetchImpl: async url => {
      checks.push(url.pathname)
      if (url.pathname === '/api/config') return Response.json({ data: { login: true, uid: '888' } })
      assert.equal(url.pathname, '/ajax/statuses/mymblog')
      return Response.json({ ok: 1, data: { login: !expired, list: [] } })
    },
  })
  t.after(() => auth.dispose())
  const f = await fixture(t, auth)
  const events = []
  const jobs = await f.open((_id, event) => events.push(event))
  assert.equal((await auth.check()).state, 'authenticated')
  checks.length = 0
  expired = true
  const { id } = await jobs.create(config)
  const held = await state(jobs, 'waiting_login', id)
  const endpoints = ['/api/config', '/ajax/statuses/mymblog']
  assert.deepEqual(checks, endpoints)
  assert.equal(auth.status().state, 'login_required')
  assert.match(held.error, /原账号重新登录微博.*继续/)
  assert.equal(held.targets[0].pagesCommitted, 0)
  assert.ok(!events.some(e => ['target_started', 'page_started', 'html_started'].includes(e.event)))
  expired = false
  await jobs.resume(id)
  await state(jobs, 'complete', id)
  assert.deepEqual(checks, [...endpoints, ...endpoints])
  const local = await jobs.create({ ...config, isSkipFetch: true })
  await state(jobs, 'complete', local.id)
  assert.equal(checks.length, 4)
})

test('重启后继续任务仍校验原账号，切回原账号也须手动继续', async t => {
  const f = await fixture(t)
  f.pages(({ page }) => {
    if (page === 1) return response(firstPage, 51)
    throw problem('LOGIN_REQUIRED')
  })
  let jobs = await f.open()
  const { id } = await jobs.create(config)
  await state(jobs, 'waiting_login')
  f.identity({ state: 'authenticated', uid: '999' })
  jobs = await f.open()
  await jobs.resume(id)
  const held = await state(jobs, 'waiting_login')
  assert.equal(held.loginUid, '888')
  assert.equal(held.accountUid, '123')
  assert.match(held.error, /切回/)
  assert.equal(held.targets[0].nextPage, 2)
  f.identity({ state: 'authenticated', uid: '888' })
  const pages = []
  f.pages(({ page }) => {
    pages.push(page)
    return response(page === 2 ? [post('51')] : [], 51)
  })
  const fresh = await jobs.create({ ...config, isSkipFetch: true })
  await state(jobs, 'complete', fresh.id)
  assert.equal((await jobs.list()).find(job => job.id === id).status, 'waiting_login')
  assert.deepEqual(pages, [])
  await jobs.resume(id)
  assert.equal((await state(jobs, 'complete', id)).targets[0].verifiedPosts, 51)
  assert.deepEqual(pages, [2, 3])
})
