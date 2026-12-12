import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { startWorkbench } from '../../dist/workbench/server.js'

const jobId = randomUUID()
const checkedAt = Date.parse('2025-01-04T08:00:00+08:00')

function seed(db) {
  const config = JSON.stringify({ fetchStartDate: '2023-12-31', fetchEndDate: '2025-01-02' })
  const previous = randomUUID()
  for (const id of [jobId, previous]) {
    db.prepare(`INSERT INTO backup_job (id, status, phase, config, created_at, updated_at)
      VALUES (?, 'failed', 'fetch', ?, 1, 2)`).run(id, config)
    db.prepare(`INSERT INTO backup_target (job_id, account_uid, sequence, stage)
      VALUES (?, '42', 0, 'fetch'), (?, '43', 1, 'fetch')`).run(id, id)
  }
  const addRange = db.prepare(`INSERT INTO backup_range (job_id, account_uid, kind, start_date, end_date, state, expected, issue)
    VALUES (?, '42', ?, ?, ?, ?, ?, ?)`)
  const check = db.prepare(`INSERT INTO backup_range_check (range_id, account_uid, checked_at, reused, failure)
    VALUES (?, '42', ?, ?, ?)`)
  const empty = addRange.run(jobId, 'month', '2024-01-01', '2024-01-31', 'verified', 0, '')
  check.run(empty.lastInsertRowid, checkedAt, 1, '')
  const leap = addRange.run(jobId, 'day', '2024-02-29', '2024-02-29', 'verified', 1, '')
  check.run(leap.lastInsertRowid, checkedAt + 1000, 0, '')
  addRange.run(jobId, 'segment', '2024-03-01', '2024-03-02', 'limited', 2, '可见数量有限')
  addRange.run(jobId, 'day', '2024-04-03', '2024-04-03', 'pending', null, '')
  const aborted = addRange.run(jobId, 'segment', '2024-04-01', '2024-04-02', 'pending', null, '')
  check.run(aborted.lastInsertRowid, null, 0, '请求第 1 页失败')
  addRange.run(jobId, 'day', '2024-05-01', '2024-05-01', 'mismatch', 2, '跨页重复')
  db.prepare(`INSERT INTO backup_day (job_id, account_uid, date, expected, observed)
    VALUES (?, '42', '2024-02-29', 1, 1), (?, '42', '2024-03-01', NULL, 1)`).run(jobId, jobId)

  const addPost = db.prepare(`INSERT INTO total_mblog (id, account_uid, post_publish_at, raw_json) VALUES (?, ?, ?, '{}')`)
  const post = (id, time, uid = '42') => addPost.run(id, uid, Date.parse(time + '+08:00') / 1000)
  post('prior', '2023-12-31T23:59:59')
  post('old', '2024-01-01T00:00:00')
  post('other', '2024-01-01T00:00:00', '43')
  post('historical', '2024-02-29T00:00:00')
  post('repost', '2024-02-29T23:59:59')
  post('next', '2024-03-01T00:00:00')
  const detail = db.prepare(`INSERT INTO backup_detail (job_id, account_uid, post_id, depth, long_text, article)
    VALUES (?, ?, ?, ?, ?, ?)`)
  detail.run(previous, '42', 'old', 0, 'failed', null)
  detail.run(jobId, '43', 'other', 0, null, 'failed')
  detail.run(jobId, '42', 'old', 0, 'pending', null)
  detail.run(jobId, '42', 'repost', 0, 'failed', null)
  detail.run(jobId, '42', 'repost', 1, 'completed', 'failed')
  detail.run(jobId, '42', 'next', 0, null, 'failed')
}

test('年度日历接口按北京时间和当前任务读取单日数量、复用时间与失败范围', async t => {
  const tmp = resolve('tmp')
  await mkdir(tmp, { recursive: true })
  const dir = await mkdtemp(join(tmp, 'stablog-calendar-'))
  const session = 'd'.repeat(64)
  const service = await startWorkbench(dir, session)
  t.after(async () => {
    await service.close()
    await rm(dir, { recursive: true, force: true })
  })
  const db = new Database(join(dir, 'stablog.sqlite'))
  try { db.transaction(seed)(db) } finally { db.close() }
  const request = (query, uid = '42', id = jobId) => fetch(`http://127.0.0.1:${service.port}/api/jobs/${id}/daily/${uid}?${query}`, {
    headers: { 'x-stablog-session': session },
  })
  const year = async value => {
    const response = await request('year=' + value)
    assert.equal(response.status, 200)
    return response.json()
  }

  await t.test('只返回任务区间内的日期，保留闰日和跨年边界', async () => {
    assert.deepEqual(await year(2022), { days: [] })
    assert.deepEqual((await year(2023)).days.map(day => [day.date, day.localCount]), [['2023-12-31', 1]])
    assert.deepEqual((await year(2025)).days.map(day => day.date), ['2025-01-01', '2025-01-02'])
    const report = await year(2024)
    assert.deepEqual(Object.keys(report), ['days'])
    assert.equal(report.days.length, 366)
    assert.equal(report.days[59].date, '2024-02-29')
    assert.equal(report.days.at(-1).date, '2024-12-31')
    assert.deepEqual(report.days[0], {
      date: '2024-01-01', expected: 0, observed: 0, localCount: 1, status: 'pending', pendingDetails: 1, checkedAt, reused: true,
    })
    assert.equal(report.days[1].status, 'verified')
  })

  await t.test('多层详情失败不会重复计算本地微博，未执行日期不随任务中止标红', async () => {
    const days = new Map((await year(2024)).days.map(day => [day.date, day]))
    const leap = days.get('2024-02-29')
    assert.partialDeepStrictEqual(leap, {
      expected: 1, observed: 1, localCount: 2, status: 'failed', checkedAt: checkedAt + 1000,
    })
    assert.equal(leap.reused, undefined)
    assert.match(leap.issue, /长文/)
    assert.match(leap.issue, /文章/)
    assert.partialDeepStrictEqual(days.get('2024-03-01'), { status: 'failed', expected: null, observed: 1, localCount: 1 })
    assert.equal(days.get('2024-03-02').status, 'grouped_limited')
    assert.equal(days.get('2024-04-01').status, 'failed')
    assert.equal(days.get('2024-04-02').issue, '请求第 1 页失败')
    assert.equal(days.get('2024-04-03').status, 'pending')
    assert.equal(days.get('2024-05-01').status, 'mismatch')
    assert.equal(days.get('2024-12-31').status, 'pending')
  })

  await t.test('拒绝非法年份、混合参数和未登记的账号', async () => {
    for (const query of ['', 'year=', 'year=202', 'year=2024-01', 'year=20ab', 'year=2024&month=2024-02']) {
      assert.equal((await request(query)).status, 400)
    }
    assert.equal((await request('year=2024', '99')).status, 404)
  })

  await t.test('旧任务只有年度总数冲突时按月展示，保留详情状态和原始核对记录', async t => {
    const id = randomUUID()
    const legacy = new Database(join(dir, 'stablog.sqlite'))
    t.after(() => legacy.close())
    const config = { fetchStartDate: '2024-01-01', fetchEndDate: '2024-12-31', verifyDaily: false }
    const issue = '分段合计 834 条，与首次查询的 807 条不一致'
    legacy.prepare(`INSERT INTO backup_job (id, status, phase, config, created_at, updated_at)
      VALUES (?, 'needs_rescan', 'html', ?, 1, 2)`).run(id, JSON.stringify(config))
    legacy.prepare(`INSERT INTO backup_target (job_id, account_uid, sequence, stage)
      VALUES (?, '42', 0, 'complete')`).run(id)
    const add = legacy.prepare(`INSERT INTO backup_range
      (job_id, account_uid, parent_id, kind, start_date, end_date, state, expected, observed, issue)
      VALUES (?, '42', ?, ?, ?, ?, ?, ?, ?, ?)`)
    const parent = add.run(id, null, 'year', config.fetchStartDate, config.fetchEndDate, 'mismatch', 807, 810, issue).lastInsertRowid
    for (let month = 1; month <= 12; month++) {
      const start = '2024-' + String(month).padStart(2, '0') + '-01'
      const end = new Date(Date.UTC(2024, month, 0)).toISOString().slice(0, 10)
      if (month <= 6) add.run(id, parent, 'month', start, end, 'verified', 70, 70, '')
      else add.run(id, parent, 'month', start, end, 'limited', 69, 65, '当月少 4 条')
    }
    legacy.prepare(`INSERT INTO backup_detail (job_id, account_uid, post_id, depth, long_text)
      VALUES (?, '42', 'old', 0, 'pending'), (?, '42', 'repost', 0, 'failed')`).run(id, id)
    const report = async period => {
      const result = await request(period, '42', id)
      assert.equal(result.status, 200)
      return result.json()
    }
    const { days } = await report('year=2024')
    assert.equal(days.filter(d => d.status === 'mismatch').length, 0)
    assert.equal(days[0].status, 'pending')
    assert.equal(days[1].status, 'grouped')
    assert.equal(days[59].status, 'failed')
    assert.equal(days.at(-1).status, 'grouped_limited')
    assert.equal(days.at(-1).issue, '当月少 4 条')
    const feb = await report('month=2024-02')
    assert.equal(feb.days[0].status, 'grouped')
    assert.equal(feb.days.at(-1).status, 'failed')
    assert.equal((await report('month=2024-01')).days[0].status, 'pending')
    assert.partialDeepStrictEqual(feb.ranges.find(r => r.id === parent), { state: 'mismatch', issue })
    assert.equal(legacy.prepare('SELECT state FROM backup_range WHERE id = ?').get(parent).state, 'mismatch')

    const februaryStatus = async () => (await report('month=2024-02')).days[0].status
    const update = legacy.prepare('UPDATE backup_range SET issue = ?, observed = ? WHERE id = ?')
    update.run(issue + '，首次查询与分段抓取的微博 ID 不一致', 810, parent)
    assert.equal(await februaryStatus(), 'mismatch')
    update.run(issue, 811, parent)
    assert.equal(await februaryStatus(), 'mismatch')
    update.run(issue, 810, parent)
    const mode = legacy.prepare('UPDATE backup_job SET config = ? WHERE id = ?')
    mode.run(JSON.stringify({ ...config, verifyDaily: true }), id)
    assert.equal(await februaryStatus(), 'mismatch')
    mode.run(JSON.stringify(config), id)
    legacy.prepare(`UPDATE backup_range SET state = 'mismatch', issue = '跨页重复'
      WHERE parent_id = ? AND start_date = '2024-12-01'`).run(parent)
    assert.equal(await februaryStatus(), 'mismatch')
  })
})
