import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { archiveRow } from '../../dist/command/fetch/customer.js'
import database from '../../dist/library/knex.js'
import { normalizeFetchRange } from '../../dist/workbench/date-range.js'
import { createJobs } from '../../dist/workbench/jobs.js'

const schemaSql = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
const day = '2021-06-01'
const timestamp = Date.parse(day + 'T08:00:00+08:00') / 1000
const task = (...uids) => ({ configList: uids.map(uid => ({ uid })), fetchStartDate: day, fetchEndDate: day })
const rebuild = { ...task('123'), fetchMode: 'rebuild', rebuildConfirmed: true }
const post = (uid, text = '旧档案') => ({ id: uid + '01', user: { id: uid }, text, created_timestamp_at: timestamp })
const list = (page = 1, ...posts) => ({ posts: page === 1 ? posts : [], total: posts.length })

async function fixture(t) {
  const db = database.createDatabase(':memory:')
  const f = {
    db, login: '123', events: [],
    profile: uid => ({ account_uid: uid, raw_json: '{}' }),
    page: (uid, { page }) => list(page, post(uid)),
  }
  const auth = () => ({ state: 'authenticated', uid: f.login })
  const jobs = await createJobs({
    knex: db, schemaSql, requestIntervalMs: 0,
    auth: { status: auth, check: async () => auth(), requireLogin: () => assert.fail() },
    onEvent: (jobId, event) => f.events.push({ jobId, ...event }),
    createFetcher: () => ({
      fetchWorkbenchUser: async uid => ({ user: f.profile(uid) }),
      fetchWorkbenchPage: async (uid, q) => q.startAt <= timestamp && timestamp <= q.endAt ? f.page(uid, q) : list(),
      fetchDetail: async (uid, record) => archiveRow(uid, record),
    }),
    async renderHtml({ config, onVolumePublished, onProgress }) {
      await f.exporting
      const files = config.configList.map(({ uid }) => ({
        id: uid + '-1-pdf', filename: uid + '.pdf', archivePath: uid + '.pdf', accountUid: uid,
      }))
      for (const file of files) await onVolumePublished(file)
      onProgress({ stage: 'complete', pdfVolumes: files.length })
      return files
    },
  })
  t.after(async () => {
    await jobs.shutdown()
    await db.destroy()
  })
  async function wait({ id }, status = 'complete') {
    for (let attempt = 0; attempt < 400; attempt++) {
      const job = await jobs.inspect(id)
      if (job.status === status) return job
      assert.ok(['queued', 'running'].includes(job.status), job.status + ' ' + job.error)
      await delay(10)
    }
    assert.fail('任务未到达预期状态 ' + status)
  }
  return Object.assign(f, { jobs, wait, run: async (config, status) => wait(await jobs.create(config), status) })
}

test('按目标 UID 跨登录账号清库，多账号任务保留其他博主及其文件和进度', async t => {
  const f = await fixture(t)
  const { jobs, db } = f
  const original = { ...post('123'), isLongText: true }
  f.page = (uid, { page }) => uid === '123' ? list(page, original, original) : list(page, post(uid))
  const shared = await f.run(task('123', '456'), 'needs_rescan')
  assert.deepEqual(f.events.filter(e => e.event === 'page_started').map(e => [e.uid, e.page]), [
    ['123', 1], ['123', 2], ['456', 1], ['456', 2],
  ])
  assert.deepEqual(shared.targets.map(target => target.pagesCommitted), [1, 1])
  const source = await db('backup_range').where({ job_id: shared.id, account_uid: '123' }).first()
  f.page = (uid, { page }) => list(page, original)
  const retry = await f.wait(await jobs.retryRange(shared.id, '123', source.id))
  await jobs.remove(retry.id)
  await db('archive_search').insert({ account_uid: '123', post_id: original.id, body: '旧档案', quote: '', article: '', quote_article: '' })
  await db('total_mblog').insert({ account_uid: '123', id: '999', post_publish_at: timestamp, raw_json: '{}' })
  assert.equal(shared.pendingErrors, 1)
  assert.equal(shared.artifacts.length, 2)

  f.login = '789'
  f.page = (uid, { page }) => list(page, post(uid, '重新抓到的正文'))
  const fresh = await f.run(rebuild)
  const { startDate, endDate } = normalizeFetchRange()
  assert.partialDeepStrictEqual(fresh.config, { fetchStartDate: startDate, fetchEndDate: endDate, fetchMode: 'rebuild' })
  assert.ok(!('rebuildConfirmed' in fresh.config))
  assert.partialDeepStrictEqual(fresh.targets[0], { addedPosts: 1, reusedRanges: 0 })
  const rows = await db('total_mblog').orderBy('id').pluck('raw_json')
  assert.deepEqual(rows.map(JSON.parse), [post('123', '重新抓到的正文'), post('456')])
  assert.equal(await db('backup_job').where('id', retry.id).first(), undefined)
  for (const table of ['archive_search', 'pending_detail', 'backup_range_retry', 'backup_detail', 'backup_detail_progress']) {
    assert.deepEqual(await db(table).where('account_uid', '123'), [], table)
  }
  for (const table of ['backup_target', 'backup_range', 'backup_day', 'backup_artifact']) {
    assert.deepEqual(await db(table).where('account_uid', '123').whereNot('job_id', fresh.id), [], table)
  }
  const retained = await jobs.inspect(shared.id)
  assert.partialDeepStrictEqual(retained, { accountUid: '456', loginUid: '123', status: 'complete', error: '', pendingErrors: 0 })
  assert.deepEqual(retained.targets, [shared.targets[1]])
  assert.deepEqual(retained.config.configList.map(item => item.uid), ['456'])
  assert.equal(retained.exportProgress, undefined)
  assert.deepEqual((await jobs.listArtifacts(shared.id)).map(a => a.accountUid), ['456'])
  assert.deepEqual(await db.raw('PRAGMA foreign_key_check'), [])
})

test('未确认、旧版逐日核对、博主资料不符或创建计划失败均不清掉旧档案', async t => {
  const f = await fixture(t)
  const { db, jobs } = f
  const prior = await f.run(task('123'))
  await assert.rejects(jobs.create({ ...rebuild, rebuildConfirmed: false }), { code: 'INVALID_CONFIG' })
  f.page = () => list()
  await f.run({ ...task('123'), verifyDaily: true })
  f.profile = () => ({ account_uid: '456', raw_json: '{}' })
  const pending = await f.run(rebuild, 'waiting_network')
  assert.deepEqual(await db('total_mblog').pluck('id'), ['12301'])
  f.profile = uid => ({ account_uid: uid, raw_json: '{}' })
  await db.raw("CREATE TRIGGER fail_plan BEFORE INSERT ON backup_range BEGIN SELECT RAISE(ABORT, 'test rollback'); END")
  await f.wait(await jobs.resume(pending.id), 'failed')
  assert.deepEqual(await db('total_mblog').pluck('id'), ['12301'])
  assert.deepEqual(await jobs.inspect(prior.id), prior)
  assert.ok(!f.events.some(e => e.event === 'account_reset'))
})

test('清库后从未完成页继续，补查时段和重试详情不会继承清库操作', async t => {
  const f = await fixture(t)
  const { db, jobs } = f
  const pages = []
  f.page = (uid, { page }) => {
    pages.push(page)
    if (page === 2 && pages.length === 2) throw Object.assign(new Error('网络中断'), { code: 'WEIBO_UNAVAILABLE' })
    return { posts: page === 1 ? [{ ...post(uid), isLongText: true }] : [], total: 51 }
  }
  const interrupted = await f.run(rebuild, 'waiting_network')
  assert.deepEqual(await db('backup_seen').pluck('post_id'), ['12301'])
  const done = await f.wait(await jobs.resume(interrupted.id))
  assert.deepEqual(pages, [1, 2, 2])
  assert.equal(done.pendingErrors, 1)
  const details = await f.wait(await jobs.retryDetails(done.id))
  const source = await db('backup_range').where({ job_id: done.id, state: 'limited' }).first()
  const segment = await f.wait(await jobs.retryRange(done.id, '123', source.id))
  assert.equal(details.config.fetchMode, undefined)
  assert.equal(segment.config.fetchMode, undefined)
  assert.deepEqual(f.events.filter(e => e.event === 'account_reset').map(e => e.jobId), [done.id])
  assert.deepEqual(await db('total_mblog').pluck('id'), ['12301'])
  assert.equal((await jobs.inspect(done.id)).status, 'complete')
})

test('同一博主正在导出时拒绝新建清库任务，原导出仍可完成', async t => {
  const f = await fixture(t)
  const gate = Promise.withResolvers()
  f.exporting = gate.promise
  const active = await f.jobs.create({ ...task('456', '123'), isSkipFetch: true })
  try {
    await f.wait(active, 'running')
    await assert.rejects(f.jobs.create(rebuild), { code: 'ACCOUNT_BUSY' })
  } finally {
    gate.resolve()
  }
  assert.equal((await f.wait(active)).artifacts.length, 2)
})

test('排队重建期间不会接收同一博主的新任务或恢复其他任务，取消重建可解除限制', async t => {
  const f = await fixture(t)
  const { jobs } = f
  f.page = () => { throw Object.assign(new Error('列表中断'), { code: 'WEIBO_UNAVAILABLE' }) }
  const parked = await f.run(task('123'), 'waiting_network')
  const gate = Promise.withResolvers()
  f.page = () => gate.promise
  const other = await jobs.create(task('456'))
  try {
    const queued = await jobs.create(rebuild)
    await assert.rejects(jobs.resume(parked.id), { code: 'ACCOUNT_BUSY' })
    await assert.rejects(jobs.create({ ...task('123'), isSkipFetch: true }), { code: 'ACCOUNT_BUSY' })
    await assert.rejects(jobs.create(rebuild), { code: 'ACCOUNT_BUSY' })
    await jobs.remove(queued.id)
    await jobs.resume(parked.id)
  } finally {
    gate.resolve(list())
  }
  await f.wait(other)
  await f.wait(parked)
  assert.ok(!f.events.some(e => e.event === 'account_reset'))
})
