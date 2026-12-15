import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import fetchModule, { archiveRow } from '../../dist/command/fetch/customer.js'
import databaseModule from '../../dist/library/knex.js'
import { createJobs } from '../../dist/workbench/jobs.js'
import { dailyReport, rangeReport } from '../../dist/workbench/range-scan.js'

const schemaSql = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
const midnight = day => Date.parse(day + 'T00:00:00+08:00') / 1000
const task = (fetchStartDate, fetchEndDate = fetchStartDate, uid = '123') => ({
  configList: [{ uid }], fetchStartDate, fetchEndDate,
})
const query = (start, end = start, uid = '123') => ({
  uid, startAt: midnight(start), endAt: midnight(end) + 86399, page: 1,
})
const post = (id, day, seconds = 0) => ({ id, user: { id: '123' }, created_timestamp_at: midnight(day) + seconds })
const list = (posts = [], total = posts.length) => ({ posts, total })
const pageOf = (page, posts) => list(posts.slice((page - 1) * 50, page * 50), posts.length)

async function fixture(t, detailFetcher) {
  const dir = await mkdtemp(join(tmpdir(), 'stablog-range-cache-'))
  const auth = () => ({ state: 'authenticated', uid: f.login })
  const f = {
    login: '888',
    profiles: [],
    calls: [],
    details: [],
    page: () => list(),
    complete: post => post,
    async close() {
      await f.jobs?.shutdown()
      await f.db?.destroy()
    },
    async open() {
      await f.close()
      f.db = databaseModule.createDatabase(join(dir, 'archive.sqlite'))
      f.jobs = await createJobs({
        knex: f.db, schemaSql, requestIntervalMs: 0,
        auth: { status: auth, check: async () => auth(), requireLogin: () => assert.fail('不应触发登录') },
        createFetcher: () => ({
          async fetchWorkbenchUser(uid) {
            f.profiles.push(uid)
            return { user: { account_uid: uid, raw_json: '{}' } }
          },
          async fetchWorkbenchPage(uid, page, options) {
            f.calls.push({ uid, ...page })
            return f.page(page, options)
          },
          async fetchDetail(uid, record, options) {
            f.details.push(record.id)
            if (detailFetcher) return detailFetcher.fetchDetail(uid, record, options)
            return archiveRow(uid, f.complete(record))
          },
        }),
        renderHtml: async () => [],
      })
    },
    async wait(id, expected = 'complete') {
      for (let attempt = 0; attempt < 300; attempt++) {
        const job = await f.db('backup_job').where({ id }).first('status', 'error')
        if (!['queued', 'running'].includes(job.status)) {
          assert.equal(job.status, expected, job.error || undefined)
          return f.jobs.inspect(id)
        }
        await delay(10)
      }
      assert.fail('任务未按时结束')
    },
    async run(config, expected) {
      const { id } = await f.jobs.create(config)
      return f.wait(id, expected)
    },
    async ranges(job) {
      return (await rangeReport(f.db, job.id, job.targets[0].uid)).ranges
    },
    async setCheckTime(job, checkedAt) {
      const [range] = await f.ranges(job)
      assert.equal(await f.db('backup_range_check').where({ range_id: range.id }).update({ checked_at: checkedAt }), 1)
    },
  }
  t.after(async () => {
    await f.close()
    await rm(dir, { recursive: true, force: true })
  })
  await f.open()
  return f
}

test('2009 至 2026 年仅 2015 年有零星微博，两次列表请求完成，重新备份只查未命中日期', async t => {
  const f = await fixture(t)
  const config = task('2009-09-01', '2026-12-12')
  const only = post('1', '2015-05-04')
  f.page = ({ startAt, endAt }) => list(startAt <= only.created_timestamp_at && only.created_timestamp_at <= endAt ? [only] : [])
  const job = await f.run(config)
  assert.deepEqual(f.calls, [query('2017-01-01', '2026-12-12'), query('2009-09-01', '2016-12-31')])
  assert.partialDeepStrictEqual(job.targets[0], { verifiedPosts: 1, verifiedRanges: 2, pagesCommitted: 2 })
  const { days } = await dailyReport(f.db, job.id, '123', '2015')
  assert.equal(days.find(d => d.date === '2015-05-04').observed, 1)
  await f.open()
  f.calls.length = 0
  const reused = await f.run(task('2009-09-01', '2024-12-31'))
  assert.deepEqual(f.calls, [])
  assert.equal(reused.targets[0].verifiedPosts, 1)
})

test('全年 834 条只查两个半年，首批 ID 全部覆盖时保留总数差异提示，无需重扫', async t => {
  const f = await fixture(t)
  const records = Array.from({ length: 12 }, (_, month) =>
    Array.from({ length: month < 6 ? 70 : 69 }, (_, i) =>
      post(String(month * 70 + i + 1), '2024-' + String(month + 1).padStart(2, '0') + '-15', i))).flat().reverse()
  f.page = ({ startAt, endAt, page }) => {
    const posts = records.filter(p => p.created_timestamp_at >= startAt && p.created_timestamp_at <= endAt)
    return list(posts.slice((page - 1) * 50, page * 50), posts.length === 834 ? 807 : posts.length)
  }
  const job = await f.run(task('2024-01-01', '2024-12-31'))
  assert.equal(f.calls.length, 19)
  assert.equal(new Set(f.calls.map(call => JSON.stringify(call))).size, 19)
  assert.partialDeepStrictEqual(job.targets[0], { reportedPosts: 834, verifiedPosts: 834, addedPosts: 834 })
  const [year, first, second] = await f.ranges(job)
  assert.equal(year.state, 'merged')
  assert.match(year.issue, /834.*807/)
  assert.deepEqual([first.kind, first.pages, second.kind, second.pages], ['halfYear', 9, 'halfYear', 9])
})

test('倒序首批止于十月时跳过十一、十二月，十月同秒跨页仍读全，恢复和复用不重复计数', async t => {
  const f = await fixture(t)
  const config = task('2024-01-01', '2024-12-31')
  const recent = [post('dec', '2024-12-31'), post('nov', '2024-11-01')]
  const oct = Array.from({ length: 300 }, (_, i) => post('o' + i, '2024-10-31', 86399))
  const early = Array.from({ length: 300 }, (_, i) => post('e' + i, '2024-02-29'))
  const records = [...recent, ...oct, ...early]
  let interrupted = true
  f.page = ({ startAt, endAt, page }) => {
    if (interrupted && startAt === midnight('2024-07-01')) {
      throw Object.assign(new Error('中断'), { code: 'WEIBO_UNAVAILABLE' })
    }
    const posts = records.filter(p => p.created_timestamp_at >= startAt && p.created_timestamp_at <= endAt)
    return list(posts.slice((page - 1) * 50, page * 50), posts.length === records.length ? 605 : posts.length)
  }
  const job = await f.run(config, 'waiting_network')
  const ranges = await f.ranges(job)
  const covered = ranges.find(r => r.fromParent)
  assert.partialDeepStrictEqual(covered, {
    startDate: '2024-11-01', endDate: '2024-12-31', checkedAt: ranges[0].checkedAt,
    pages: 0, totalPages: 0, observed: 2, expected: null, state: 'verified',
  })
  await f.open()
  interrupted = false
  await f.jobs.resume(job.id)
  const done = await f.wait(job.id)
  assert.partialDeepStrictEqual(done.targets[0], { pagesCommitted: 13, reportedPosts: 605, verifiedPosts: 602, addedPosts: 602 })
  assert.match((await f.ranges(done))[0].issue, /整段查询显示 605 条，实际找到 602 条/)
  assert.deepEqual(f.calls[0], query('2024-01-01', '2024-12-31'))
  assert.ok(f.calls.slice(1).every(call => call.endAt < midnight('2024-11-01')))
  const { days } = await dailyReport(f.db, job.id, '123', '2024')
  assert.equal(days.find(d => d.date === '2024-10-31').observed, 300)
  assert.equal(days.reduce((sum, d) => sum + d.observed, 0), 602)
  assert.deepEqual(await f.db('backup_seen'), [])
  f.calls.length = 0
  const cached = await f.run(config)
  assert.equal(cached.targets[0].verifiedPosts, 602)
  assert.deepEqual(f.calls, [])
})

test('首批跨过多年后中断，新任务按已存的三年边界续查，跳过首批已覆盖的月份', async t => {
  const f = await fixture(t)
  const config = task('2015-01-01', '2024-12-31')
  f.page = ({ endAt }) => {
    if (endAt === midnight('2025-01-01') - 1) return list([post('1', '2024-08-01'), post('2', '2019-10-10')], 701)
    throw Object.assign(new Error('中断'), { code: 'WEIBO_UNAVAILABLE' })
  }
  await f.run(config, 'waiting_network')
  await f.open()
  f.calls.length = 0
  f.page = ({ endAt }) => endAt < midnight('2019-10-10') ? list() : list([post('2', '2019-10-10')])
  const next = await f.run(config)
  assert.deepEqual(f.calls.toSorted((a, b) => a.startAt - b.startAt), [
    query('2015-01-01', '2015-12-31'), query('2016-01-01', '2018-12-31'), query('2019-01-01', '2019-10-31'),
  ])
  assert.partialDeepStrictEqual(next.targets[0], { reusedRanges: 1, verifiedPosts: 2 })
})

test('时间乱序、置顶、同秒、重复或只返回一条时不能跳过后面的月份', async t => {
  const f = await fixture(t)
  const feb = post('1', '2024-02-01')
  const jan = post('2', '2024-01-01')
  const samples = [[feb, jan, post('3', '2024-01-15')], [{ ...feb, isTop: 1 }, jan], [feb, post('4', '2024-02-01')], [feb, feb, jan], [feb]]
  for (const posts of samples) {
    f.login += '1'
    f.calls.length = 0
    f.page = ({ startAt, endAt }) => {
      if (startAt >= midnight('2024-07-01')) return list()
      return endAt >= midnight('2024-07-01') ? list(posts, 601) : list([...new Set(posts)])
    }
    const job = await f.run(task('2024-01-01', '2024-12-31'))
    assert.deepEqual(f.calls[1], query('2024-07-01', '2024-12-31'))
    assert.equal((await f.ranges(job)).some(r => r.fromParent), false)
  }
})

test('跨重启裁剪已完成大段，3 月 31 日回溯到闰日当天，沿用段不续期且每日只计一次', async t => {
  const f = await fixture(t)
  f.page = () => list([
    post('1', '2024-02-26'), post('2', '2024-02-27'), post('3', '2024-02-28'),
    post('4', '2024-02-28', 86399), post('5', '2024-02-29'), post('6', '2024-03-01'), post('7', '2024-03-02'),
  ])
  const start = Date.now()
  const first = await f.run(task('2024-02-26', '2024-03-02'))
  const [source] = await f.ranges(first)
  assert.ok(source.checkedAt >= start && source.checkedAt <= Date.now())
  const checkedAt = Date.parse('2024-03-31T12:34:56.789+08:00')
  await f.setCheckTime(first, checkedAt)
  await f.open()
  f.calls.length = 0
  // 闰日的 5 已不可见，新查到 8。本次只有一条，旧的仍留在本地。
  f.page = () => list([post('8', '2024-02-29'), post('6', '2024-03-01')])
  const second = await f.run(task('2024-02-27', '2024-03-01'))
  assert.deepEqual(f.calls, [query('2024-02-29', '2024-03-01')])
  assert.partialDeepStrictEqual(second.targets[0], {
    reusedRanges: 1, reportedIncomplete: true, pagesCommitted: 1, addedPosts: 1, receivedPosts: 5, verifiedPosts: 5,
  })
  const cached = (await f.ranges(second)).find(row => row.reused)
  assert.partialDeepStrictEqual(cached, {
    startDate: '2024-02-27', endDate: '2024-02-28', checkedAt, pages: 0, expected: null, observed: 3,
  })
  const days = []
  for (const month of ['2024-02', '2024-03']) {
    days.push(...(await dailyReport(f.db, second.id, '123', month)).days)
  }
  assert.deepEqual(days.map(day => [day.date, day.observed, day.localCount]), [
    ['2024-02-27', 1, 1], ['2024-02-28', 2, 2], ['2024-02-29', 1, 2], ['2024-03-01', 1, 1],
  ])
  const yearly = await dailyReport(f.db, second.id, '123', '2024')
  assert.deepEqual(yearly.days.map(day => Boolean(day.reused)), [true, true, false, false])
  assert.deepEqual(yearly.days.map(day => day.observed), [1, 2, 1, 1])
  assert.equal(yearly.days[1].checkedAt, checkedAt)
  assert.ok(yearly.days[2].checkedAt >= start)
  await f.open()
  f.calls.length = 0
  const third = await f.run(task('2024-02-27', '2024-02-28'))
  assert.deepEqual(f.calls, [])
  assert.partialDeepStrictEqual((await f.ranges(third))[0], { checkedAt, reused: true, pages: 0, observed: 3 })
  assert.partialDeepStrictEqual(third.targets[0], { pagesCommitted: 0, addedPosts: 0, verifiedPosts: 3 })
})

test('北京时间 4 月 1 日零点查询的空段，复用 2 月 29 日并从 3 月 1 日开始重查', async t => {
  const f = await fixture(t)
  const config = task('2024-02-29', '2024-03-02')
  const first = await f.run(config)
  const checkedAt = Date.parse('2024-03-31T16:00:00.001Z')
  await f.setCheckTime(first, checkedAt)
  f.calls.length = 0
  const next = await f.run(config)
  assert.deepEqual(f.calls, [query('2024-03-01', '2024-03-02')])
  const { ranges, days } = await dailyReport(f.db, next.id, '123', '2024-02')
  assert.partialDeepStrictEqual(ranges[0], { checkedAt, reused: true, pages: 0, expected: 0, observed: 0 })
  assert.partialDeepStrictEqual(days[0], { date: '2024-02-29', status: 'verified', expected: 0, observed: 0 })
})

test('兼容旧版断点续传，按同一登录人和博主最近查询的北京时间回溯到上月初，同时补历史空缺、失败和详情', async t => {
  const f = await fixture(t)
  f.page = () => list([{ ...post('1', '2018-12-20'), isLongText: true, text: '摘要' }])
  const early = await f.run(task('2009-09-01', '2018-12-30'))
  assert.equal(early.pendingErrors, 1)
  await f.setCheckTime(early, Date.parse('2018-12-30T12:00:00+08:00'))
  f.page = () => list()
  const recent = await f.run(task('2019-01-01', '2025-10-01'))
  await f.setCheckTime(recent, Date.parse('2025-09-30T16:00:01Z'))
  f.page = () => { throw Object.assign(new Error('列表失败'), { code: 'WEIBO_UNAVAILABLE' }) }
  const failed = await f.run({ ...task('2023-10-06'), verifyDaily: true }, 'waiting_network')

  // 本次失败没有取得列表，其他博主或登录人的成功查询也不应推迟重查窗口。
  f.page = () => list()
  await f.run(task('2025-09-01', '2025-09-30', '456'))
  f.login = '999'
  await f.run(task('2025-09-01', '2025-09-30'))
  f.login = '888'
  f.calls.length = f.details.length = 0
  f.complete = record => ({ ...record, longTextLoaded: true, text: '全文' })
  const next = await f.run({ ...task('2024-01-01'), fetchMode: 'resume' })
  assert.equal(next.config.fetchStartDate, '2009-09-01')
  assert.equal(next.config.fetchEndDate, new Date(next.createdAt + 8 * 3600_000).toISOString().slice(0, 10))
  assert.deepEqual(f.calls.toSorted((a, b) => a.startAt - b.startAt), [
    query('2018-12-31'), query('2023-10-06'), query('2025-09-01', next.config.fetchEndDate),
  ])
  assert.deepEqual(f.details, ['1'])
  assert.equal(next.pendingErrors, 0)
  assert.equal((await f.jobs.inspect(failed.id)).status, 'waiting_network')
})

async function pauseBeforeSecondPage(f, config, first) {
  const reading = Promise.withResolvers()
  f.page = async ({ page }, { signal }) => {
    if (page === 1) return list([first], 51)
    reading.resolve()
    await delay(5000, undefined, { signal })
    assert.fail('第二页应被取消')
  }
  const { id } = await f.jobs.create(config)
  await reading.promise
  await f.jobs.pause(id)
  return f.wait(id, 'paused')
}

test('默认在选定日期内接续已提交的页码和每日统计，同时按时段回溯一个月', async t => {
  const f = await fixture(t)
  const recent = await f.run(task('2022-01-03', '2022-01-05'))
  await f.setCheckTime(recent, Date.parse('2022-02-05T12:00:00+08:00'))
  const paused = await pauseBeforeSecondPage(f, task('2022-01-01', '2022-01-02'), post('1', '2022-01-02'))
  await f.setCheckTime(paused, Date.parse('2022-02-10T12:00:00+08:00'))
  const [source] = await f.ranges(paused)
  await f.open()
  f.calls.length = 0
  f.page = ({ page }) => page === 2 ? list([post('2', '2022-01-01')], 51) : list()
  const next = await f.run(task('2022-01-01', '2022-01-05'))
  assert.deepEqual(f.calls.toSorted((a, b) => a.startAt - b.startAt), [
    { ...query('2022-01-01', '2022-01-02'), page: 2 }, query('2022-01-05'),
  ])
  assert.equal(next.targets[0].pagesCommitted, f.calls.length + 1)
  const range = (await f.ranges(next)).find(row => row.startDate === source.startDate)
  assert.partialDeepStrictEqual(range, { checkedAt: source.checkedAt, pages: 2, observed: 2, state: 'limited' })
  const { days } = await dailyReport(f.db, next.id, '123', '2022-01')
  assert.deepEqual(days.slice(0, 2).map(day => day.observed), [1, 1])
  assert.equal((await f.jobs.inspect(paused.id)).status, 'paused')
  assert.deepEqual(await f.ranges(paused), [source])
  assert.deepEqual(await f.db('backup_seen').select('range_id', 'post_id'), [{ range_id: source.id, post_id: '1' }])
})

test('默认抓取遇到失败页、缺失去重记录和被重查窗口截断的时段，从第一页重新查', async t => {
  const f = await fixture(t)
  f.page = ({ page }) => {
    if (page === 1) return list([post('1', '2022-02-02')], 51)
    throw Object.assign(new Error('翻页失败'), { code: 'WEIBO_UNAVAILABLE' })
  }
  const failed = await f.run(task('2022-02-02'), 'waiting_network')
  await f.setCheckTime(failed, Date.parse('2025-06-20T12:00:00+08:00'))
  const incomplete = await pauseBeforeSecondPage(f, task('2023-01-01'), post('2', '2023-01-01'))
  await f.setCheckTime(incomplete, Date.parse('2025-07-20T12:00:00+08:00'))
  await f.db('backup_seen').where({ post_id: '2' }).delete()
  const clipped = await pauseBeforeSecondPage(f, task('2025-08-01', '2025-09-30'), post('3', '2025-09-15'))
  await f.setCheckTime(clipped, Date.parse('2025-10-20T12:00:00+08:00'))
  f.calls.length = 0
  f.page = () => list()
  await f.run(task('2022-01-01', '2025-09-30'))
  assert.ok(f.calls.every(c => c.page === 1))
  assert.ok(f.calls.some(c => c.startAt <= midnight('2025-08-01') && c.endAt >= midnight('2025-09-30')))
  for (const day of ['2022-02-02', '2023-01-01', '2025-08-01', '2025-09-01', '2025-09-30']) {
    assert.equal(f.calls.filter(c => c.startAt <= midnight(day) && c.endAt >= midnight(day)).length, 1, day)
  }
})

test('总数从 332 降为零，新任务接续第 4 至 7 页后拆周，只对异常周按天补查并复用结果', { timeout: 10000 }, async t => {
  const f = await fixture(t)
  const config = task('2013-05-01', '2013-05-31')
  const reading = Promise.withResolvers()
  f.page = async ({ page }, { signal }) => {
    if (page < 3) return list([post(String(page), '2013-05-01')], 332)
    if (page === 3) return list([], 0)
    reading.resolve()
    await delay(5000, undefined, { signal })
    assert.fail('第 4 页应被暂停')
  }
  const { id } = await f.jobs.create(config)
  await reading.promise
  await f.jobs.pause(id)
  const paused = await f.wait(id, 'paused')
  assert.partialDeepStrictEqual(paused.targets[0], { nextPage: 4, endPage: 7, reportedPosts: 332, receivedPosts: 2 })
  const [source] = await f.ranges(paused)
  await f.open()
  f.calls.length = 0
  const posts = Array.from({ length: 7 }, (_, i) => post(String(i + 1), '2013-05-01'))
  f.page = ({ page, startAt, endAt }) => {
    if (endAt === midnight('2013-06-01') - 1 && startAt === midnight('2013-05-01')) return list([posts[page - 1]], 332)
    if (startAt !== midnight('2013-05-01')) return list()
    if (endAt >= midnight('2013-05-02')) return list([posts[0], posts[0]])
    return pageOf(page, posts)
  }
  const done = await f.run(config)
  assert.deepEqual(f.calls.slice(0, 4).map(c => c.page), [4, 5, 6, 7])
  assert.deepEqual(f.calls.slice(4, 9), [query('2013-05-29', '2013-05-31'), query('2013-05-22', '2013-05-28'),
    query('2013-05-15', '2013-05-21'), query('2013-05-08', '2013-05-14'), query('2013-05-01', '2013-05-07')])
  assert.deepEqual(f.calls.slice(9), [
    ...posts.map((_, i) => query(`2013-05-0${7 - i}`)), { ...query('2013-05-01'), page: 2 },
  ])
  assert.partialDeepStrictEqual(done.targets[0], { pagesCommitted: 19, receivedPosts: 7, addedPosts: 5, pendingRanges: 0 })
  const [range] = await f.ranges(done)
  assert.partialDeepStrictEqual(range, { pages: 7, totalPages: 7, expected: 7, observed: 7, state: 'merged' })
  assert.match(range.issue, /分段合计 7 条.*332/)
  assert.deepEqual(await f.ranges(paused), [source])
  f.calls.length = 0
  const cached = await f.run(config)
  assert.deepEqual(f.calls, [])
  assert.partialDeepStrictEqual(cached.targets[0], { reusedRanges: 11, receivedPosts: 7, addedPosts: 0 })
})

test('跳过坏记录后自动补查，限流后保留周和日断点，恢复时不重复读已完成的日期', async t => {
  const f = await fixture(t)
  const config = task('2022-08-01', '2022-08-14')
  const saved = post('1', '2022-08-12')
  const recovered = post('2', '2022-08-12')
  const firstWeek = query('2022-08-01', '2022-08-07')
  const lastWeek = query('2022-08-08', '2022-08-14')
  const date = query('2022-08-12')
  f.page = ({ startAt, endAt }) => {
    if (startAt === date.startAt) throw Object.assign(new Error('限流'), { code: 'WEIBO_RATE_LIMITED' })
    if (endAt - startAt < 86400) return list()
    return { ...list([saved], 2), failedItems: [{ postId: '2', field: 'text', issue: '缺少正文' }] }
  }
  const paused = await f.run(config, 'waiting_network')
  assert.deepEqual(f.calls, [query('2022-08-01', '2022-08-14'), lastWeek, query('2022-08-14'), query('2022-08-13'), date])
  assert.equal((await f.ranges(paused)).filter(r => r.state === 'split').length, 2)
  await f.open()
  f.calls.length = 0
  f.page = ({ startAt, page }) => startAt === date.startAt ? pageOf(page, [saved, recovered]) : list()
  await f.jobs.resume(paused.id)
  const done = await f.wait(paused.id)
  assert.deepEqual(f.calls, [
    date, { ...date, page: 2 }, query('2022-08-11'), query('2022-08-10'), query('2022-08-09'), query('2022-08-08'), firstWeek,
  ])
  assert.partialDeepStrictEqual(done.targets[0], {
    failedListItems: 0, plannedRanges: 8, verifiedRanges: 8, receivedPosts: 2, verifiedPosts: 2, addedPosts: 2,
  })
  assert.deepEqual(await f.db('backup_seen'), [])
})

test('单日确认空页前换任务续抓，仍核对上级时段读到的 ID', async t => {
  const f = await fixture(t)
  const date = '2022-08-12'
  const at = query(date)
  const reading = Promise.withResolvers()
  f.page = async ({ startAt, endAt, page }, { signal }) => {
    if (endAt - startAt >= 86400) return { ...list([post('1', date)], 2), failedItems: [{ postId: '3' }] }
    if (startAt !== at.startAt) return list()
    if (page === 1) return list([post('2', date)])
    reading.resolve()
    await delay(5000, undefined, { signal })
    assert.fail('确认空页的请求应被暂停')
  }
  const { id } = await f.jobs.create(task('2022-08-11', date))
  await reading.promise
  await f.jobs.pause(id)
  await f.wait(id, 'paused')
  f.calls.length = 0
  f.page = () => list([], 1)
  const resumed = await f.run(task(date), 'needs_rescan')
  assert.deepEqual(f.calls, [{ ...at, page: 2 }])
  assert.match((await f.ranges(resumed))[0].issue, /上级时段已返回的微博 ID 1/)
})

test('选定日期截断旧页范围时，从所选日期第一页重新查', async t => {
  const f = await fixture(t)
  await pauseBeforeSecondPage(f, task('2022-01-01', '2022-01-03'), post('1', '2022-01-03'))
  f.calls.length = 0
  f.page = () => list([post('1', '2022-01-03')])
  await f.run(task('2022-01-02', '2022-01-03'))
  assert.deepEqual(f.calls, [query('2022-01-02', '2022-01-03')])
})

test('缓存按登录账号和目标账号隔离，逐日核对与单段补查始终访问列表', async t => {
  const f = await fixture(t)
  const config = task('2023-11-03', '2023-11-04')
  const both = query('2023-11-03', '2023-11-04')
  await f.run(config)
  await f.run(task('2023-11-03', '2023-11-04', '456'))
  f.login = '999'
  await f.run(config)
  f.login = '888'
  const reused = await f.run(config)
  assert.deepEqual(f.calls, [both, { ...both, uid: '456' }, both])
  assert.equal(reused.targets[0].reusedRanges, 1)
  const [range] = await f.ranges(reused)
  f.calls.length = 0
  const retry = await f.jobs.retryRange(reused.id, '123', range.id)
  const checked = await f.wait(retry.id)
  assert.deepEqual(f.calls, [both])
  assert.equal(checked.targets[0].reusedRanges, 0)
  f.calls.length = 0
  const daily = await f.run({ ...config, verifyDaily: true })
  assert.deepEqual(f.calls.toSorted((a, b) => a.startAt - b.startAt), [query('2023-11-03'), query('2023-11-04')])
  assert.equal(daily.targets[0].reusedRanges, 0)
})

test('历史大段中某一天强制核对失败，下次只重查这一天，两侧各沿用一次', async t => {
  const f = await fixture(t)
  const config = task('2023-10-31', '2023-11-02')
  f.page = () => list([post('1', '2023-10-31'), post('2', '2023-11-01'), post('3', '2023-11-02')])
  await f.run(config)
  f.page = () => { throw Object.assign(new Error('模拟限流'), { code: 'WEIBO_RATE_LIMITED' }) }
  await f.run({ ...task('2023-11-01'), verifyDaily: true }, 'waiting_network')
  f.calls.length = 0
  f.page = ({ page }) => pageOf(page, [post('2', '2023-11-01'), post('4', '2023-11-01')])
  const latest = await f.run(config)
  assert.deepEqual(f.calls, [query('2023-11-01'), { ...query('2023-11-01'), page: 2 }])
  assert.partialDeepStrictEqual(latest.targets[0], { reusedRanges: 2, addedPosts: 1, verifiedPosts: 4 })
  const { days } = await dailyReport(f.db, latest.id, '123', '2023')
  assert.deepEqual(days.map(day => [day.observed, Boolean(day.reused)]), [[1, true], [2, false], [1, true]])
})

test('续抓第二页保留首页的查询时间，翻完后沿用数量差额并清除临时错误', async t => {
  const f = await fixture(t)
  const config = task('2024-02-28')
  f.page = ({ page }) => {
    if (page === 1) return list([post('1', '2024-02-28')], 51)
    throw Object.assign(new Error('第二页暂时不可用'), { code: 'WEIBO_UNAVAILABLE' })
  }
  const waiting = await f.run(config, 'waiting_network')
  const checkedAt = Date.parse('2024-03-31T12:00:00+08:00')
  await f.setCheckTime(waiting, checkedAt)
  await f.open()
  f.page = ({ page }) => list(page === 2 ? [post('2', '2024-02-28')] : [], 51)
  await f.jobs.resume(waiting.id)
  const done = await f.wait(waiting.id)
  const [source] = await f.ranges(done)
  assert.equal(source.failure, undefined)
  assert.partialDeepStrictEqual(source, { checkedAt, state: 'limited', pages: 2, expected: 51, observed: 2 })
  const next = await f.run(config)
  assert.deepEqual(f.calls.map(call => call.page), [1, 2, 2, 3])
  const [cached] = await f.ranges(next)
  assert.partialDeepStrictEqual(cached, { checkedAt, state: 'limited', reused: true, pages: 0, expected: 51, observed: 2 })
})

test('请求失败和核对冲突时重新查，服务中断后新任务自动接续第二页', { timeout: 15000 }, async t => {
  const f = await fixture(t)
  const config = task('2022-11-03')
  const firstPage = post('1', '2022-11-03')
  f.page = () => { throw Object.assign(new Error('模拟网络中断'), { code: 'WEIBO_UNAVAILABLE' }) }
  const failed = await f.run(config, 'waiting_network')
  const failure = (await f.ranges(failed))[0]
  assert.ok(failure.failure)
  assert.equal(failure.checkedAt, undefined)
  const [day] = (await dailyReport(f.db, failed.id, '123', '2022')).days
  assert.equal(day.status, 'failed')
  assert.ok(day.issue.includes(failure.failure))
  f.page = ({ page }) => pageOf(page, [firstPage, firstPage])
  await f.run(config, 'needs_rescan')
  const secondPage = Promise.withResolvers()
  f.page = async ({ page }, { signal }) => {
    if (page === 1) return list([firstPage], 51)
    secondPage.resolve()
    await delay(5000, undefined, { signal })
    assert.fail('第二页应被取消')
  }
  const pending = await f.jobs.create(config)
  await secondPage.promise
  await f.jobs.shutdown()
  const interrupted = await f.wait(pending.id, 'interrupted')
  assert.equal(interrupted.targets[0].pagesCommitted, 1)
  assert.equal((await dailyReport(f.db, interrupted.id, '123', '2022')).days[0].status, 'pending')
  await f.open()
  f.page = ({ page }) => list(page === 2 ? [post('2', '2022-11-03')] : [], 51)
  const fresh = await f.run(config)
  assert.deepEqual(f.calls.map(call => call.page), [1, 1, 2, 1, 2, 2, 3])
  assert.partialDeepStrictEqual(fresh.targets[0], { reusedRanges: 0, addedPosts: 1, verifiedPosts: 2 })
})

test('已按月拆分的年份中断后，新任务跳过年度首批，只查询未完成的月份', async t => {
  const f = await fixture(t)
  const config = task('2023-01-01', '2023-12-31')
  f.page = ({ startAt, endAt }) => {
    if (startAt === midnight('2023-01-01') && endAt === midnight('2024-01-01') - 1) {
      return list([post('1', '2023-02-01')], 3001)
    }
    if (startAt === midnight('2023-02-01')) throw Object.assign(new Error('连接中断'), { code: 'WEIBO_UNAVAILABLE' })
    return list()
  }
  await f.run(config, 'waiting_network')
  f.calls.length = 0
  f.page = () => list()
  const next = await f.run(config)
  assert.equal(next.targets[0].reusedRanges, 10)
  assert.deepEqual(f.calls, [query('2023-02-01', '2023-02-28'), query('2023-01-01', '2023-01-31')])
})

test('不可见文章退出待补队列，沿用历史不重试，换账号重新查到时可以补全', async t => {
  const f = await fixture(t)
  const config = task('2021-07-08')
  f.page = ({ page }) => pageOf(page, [{ ...post('1', '2021-07-08'), text: '转发', retweeted_status: {
    id: '2', user: { id: '456' }, text: '原文', page_info: { type: 'article', object_id: '1022:2309404080000000000001' },
  } }])
  f.complete = record => {
    record.retweeted_status.articleUnavailable = true
    return record
  }
  const first = await f.run(config)
  assert.deepEqual(first.targets[0].article, { total: 1, completed: 1, failed: 0 })
  assert.equal(first.pendingErrors, 0)
  assert.deepEqual(await f.db('pending_detail'), [])
  await f.open()
  const reused = await f.run(config)
  assert.equal(reused.targets[0].reusedRanges, 1)
  assert.deepEqual(f.details, ['1'])
  f.login = '999'
  f.complete = record => {
    assert.equal(record.retweeted_status.articleUnavailable, undefined)
    record.retweeted_status.article = { title: '头条文章', content: '全文' }
    return record
  }
  const next = await f.run(config)
  assert.deepEqual(f.details, ['1', '1'])
  assert.equal(next.pendingErrors, 0)
  const row = await f.db('total_mblog').where({ id: '1' }).first()
  assert.equal(JSON.parse(row.raw_json).retweeted_status.article.content, '全文')
})

test('仅客户端可见的提示不作全文缓存，重查列表恢复权限后能替换为文章正文', async t => {
  const articleId = '2309404080000000000001'
  const requests = []
  let visible = false
  const f = await fixture(t, new fetchModule.default(async url => {
    requests.push(url.searchParams.get('id'))
    if (url.pathname === '/ajax/statuses/longtext') {
      return Response.json({ ok: 0, message: '暂无查看权限' }, { status: 400 })
    }
    if (visible) return Response.json({ code: 100000, data: { title: '文章标题', content: '文章全文' } })
    return Response.json({ code: 500011, msg: '该内容请至客户端查看', data: { visible_detail: { isVisible: false } } })
  }))
  const original = () => ({ ...post('1', '2021-07-08'), text: '可见摘要', isLongText: true, bid: 'ABC',
    page_info: { type: 'article', object_id: '1022:' + articleId, page_title: '文章标题' } })
  f.page = ({ startAt, page }) => pageOf(page, [startAt === midnight('2021-07-08') ? original()
    : { ...post('2', '2021-07-09'), text: '转发', retweeted_status: original() }])
  const saved = async id => JSON.parse((await f.db('total_mblog').where({ id }).first('raw_json')).raw_json)
  const first = await f.run(task('2021-07-08'))
  const done = { total: 1, completed: 1, failed: 0 }
  assert.partialDeepStrictEqual(first.targets[0], { longText: done, article: done })
  assert.equal(first.pendingErrors, 0)
  assert.deepEqual(await f.db('pending_detail'), [])
  assert.partialDeepStrictEqual(await saved('1'), { longTextLoaded: false, longTextUnavailable: true, text: '可见摘要',
    articleUnavailable: true, article: { clientOnly: true, content: '该内容请至客户端查看' } })

  await f.open()
  const reused = await f.run(task('2021-07-08'))
  assert.equal(reused.targets[0].reusedRanges, 1)
  assert.deepEqual(requests, ['ABC', articleId])
  await f.run(task('2021-07-09'))
  assert.deepEqual(requests, ['ABC', articleId, 'ABC', articleId])
  assert.equal((await saved('2')).retweeted_status.article.clientOnly, true)

  f.login = '999'
  visible = true
  const next = await f.run(task('2021-07-09'))
  assert.equal(next.pendingErrors, 0)
  assert.equal(requests.filter(id => id === articleId).length, 3)
  const quoted = (await saved('2')).retweeted_status
  assert.equal(quoted.articleUnavailable, undefined)
  assert.deepEqual(quoted.article, { title: '文章标题', content: '文章全文' })
  assert.deepEqual(await f.db('pending_detail'), [])
})

test('历史列表已完成但详情未补齐，重启后只请求缺失的全文和文章', async t => {
  const f = await fixture(t)
  const config = task('2021-07-08')
  f.page = ({ page }) => pageOf(page, [post('1', '2021-07-08'), {
    ...post('2', '2021-07-08'), isLongText: true, text: '摘要', page_info: { type: 'article', object_id: '1022:2309404080000000000001' },
  }])
  const first = await f.run(config)
  assert.equal(first.pendingErrors, 1)
  const [failed] = (await dailyReport(f.db, first.id, '123', '2021')).days
  assert.equal(failed.status, 'failed')
  assert.equal(failed.localCount, 2)
  assert.match(failed.issue, /长文/)
  assert.match(failed.issue, /文章/)
  await f.open()
  f.profiles.length = 0
  f.calls.length = 0
  f.details.length = 0
  f.complete = record => ({
    ...record, longTextLoaded: true, text: '正文', article: { title: '头条文章', content: '全文' },
  })
  const next = await f.run(config)
  assert.deepEqual(f.profiles, [])
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.details, ['2'])
  assert.equal(next.pendingErrors, 0)
  const done = { total: 1, completed: 1, failed: 0 }
  assert.partialDeepStrictEqual(next.targets[0], {
    reusedRanges: 1, pagesCommitted: 0, detailsCompleted: 1, longText: done, article: done,
  })
  assert.deepEqual(await f.db('pending_detail'), [])
  const record = await f.db('total_mblog').where({ id: '2' }).first()
  assert.partialDeepStrictEqual(JSON.parse(record.raw_json), { text: '正文', article: { content: '全文' } })
  assert.equal((await dailyReport(f.db, next.id, '123', '2021')).days[0].status, 'verified')
  assert.equal((await dailyReport(f.db, first.id, '123', '2021')).days[0].status, 'failed')
})
