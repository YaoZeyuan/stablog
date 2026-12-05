import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import databaseModule from '../../dist/library/knex.js'
import { createJobs } from '../../dist/workbench/jobs.js'

const { createDatabase } = databaseModule
const schemaSql = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
const config = { configList: [{ uid: '123' }], fetchEndAtPageNo: 3 }

function post(id) {
  return { id, mid: id, user: { id: '123' } }
}

function row(record) {
  return { id: record.id, author_uid: record.user.id, raw_json: JSON.stringify(record), complete: true }
}

function problem(code) {
  return Object.assign(new Error('微博请求不可用'), { code })
}

async function state(jobs, expected) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = (await jobs.list())[0]
    if (result?.status === expected) return result
    await delay(10)
  }
  const latest = (await jobs.list())[0]
  assert.equal(latest?.status, expected, latest?.error)
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'stablog-jobs-'))
  const path = join(dir, 'backup.sqlite')
  let db
  let jobs
  let identity = { state: 'authenticated', uid: '888' }
  let fetchPage = async () => []
  let prepare = async posts => ({ rows: posts.map(row), failures: [] })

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
    async open() {
      await close()
      db = createDatabase(path)
      jobs = await createJobs({
        knex: db, schemaSql, pageDelay: 0,
        auth: { status: () => identity, check: async () => identity, csrfToken: () => '' },
        createFetcher: () => ({
          fetchWorkbenchUser: async uid => ({ user: { author_uid: uid, raw_json: '{}' }, totalPages: 3 }),
          fetchWorkbenchPage: async (_uid, page, options) => fetchPage(page, options),
          prepareWorkbenchPage: async (_uid, posts) => prepare(posts),
        }),
        renderHtml: async ({ onVolumePublished }) => {
          const artifact = { id: '123-1', filename: '微博归档.zip', archivePath: join(dir, 'for-test.zip') }
          await onVolumePublished(artifact)
          return [artifact]
        },
      })
      return jobs
    },
    pages(fn) { fetchPage = fn },
    prepare(fn) { prepare = fn },
    identity(next) { identity = next },
    db() { return db },
  }
}

test('恢复时重新定位移动过的分页，保存夹在锚点之后的微博', async t => {
  const f = await fixture(t)
  f.pages(async page => {
    if (page === 1) return [post('10'), post('09')]
    throw problem('WEIBO_RATE_LIMITED')
  })
  let jobs = await f.open()
  const { id } = await jobs.create(config)
  const stopped = await state(jobs, 'waiting_network')
  assert.equal(stopped.targets[0].lastMid, '09')
  assert.equal(stopped.targets[0].nextPage, 2)

  jobs = await f.open()
  f.pages(async page => ({
    1: [post('11'), post('10')], 2: [post('09'), post('08')], 3: [post('07'), post('06')], 4: [post('05')],
  })[page] ?? [])
  await jobs.resume(id)
  const finished = await state(jobs, 'complete')
  assert.deepEqual(await f.db()('total_mblog').orderBy('id').pluck('id'), ['05', '06', '07', '08', '09', '10'])
  assert.equal(finished.artifacts[0].filename, '微博归档.zip')
})

test('写入补抓项失败时同时回滚微博与检查点', async t => {
  const f = await fixture(t)
  f.pages(async () => [post('10')])
  f.prepare(async posts => ({
    rows: posts.map(row),
    failures: [{ author_uid: '123', resource_type: null, mblog_json: '{}' }],
  }))
  const jobs = await f.open()
  await jobs.create(config)
  const failed = await state(jobs, 'failed')
  assert.equal(failed.targets[0].nextPage, 1)
  assert.equal(failed.targets[0].lastMid, null)
  assert.deepEqual(await f.db()('total_mblog'), [])
})

test('重启时恢复退出前正在运行的任务', async t => {
  const f = await fixture(t)
  let reachedNextPage
  const started = new Promise(resolve => { reachedNextPage = resolve })
  f.pages(async (page, { signal }) => {
    if (page === 1) return [post('10')]
    reachedNextPage()
    await delay(5000, undefined, { signal })
    throw new Error('没有在退出时停止请求')
  })
  let jobs = await f.open()
  await jobs.create(config)
  await started
  await jobs.shutdown()
  const interrupted = await state(jobs, 'interrupted')
  assert.equal(interrupted.targets[0].nextPage, 2)
  // A forced process exit does not have the chance to record interruption.
  await f.db()('dsh_backup_job').where({ id: interrupted.id }).update({ status: 'running' })

  f.pages(async page => ({ 1: [post('10')], 2: [post('09')], 3: [post('08')] })[page])
  jobs = await f.open()
  assert.equal((await jobs.list())[0].status, 'interrupted')
  await jobs.recover()
  await state(jobs, 'complete')
  assert.deepEqual(await f.db()('total_mblog').orderBy('id').pluck('id'), ['08', '09', '10'])
})

test('从数据库恢复时要求重新登录为原账号', async t => {
  const f = await fixture(t)
  f.pages(async page => {
    if (page === 1) return [post('10')]
    throw problem('LOGIN_REQUIRED')
  })
  let jobs = await f.open()
  const { id } = await jobs.create(config)
  await state(jobs, 'waiting_login')
  f.identity({ state: 'authenticated', uid: '999' })
  jobs = await f.open()
  await jobs.resume(id)
  const held = await state(jobs, 'waiting_login')
  assert.equal(held.accountUid, '888')
  assert.match(held.error, /切回/)
  assert.equal(held.targets[0].nextPage, 2)

  f.identity({ state: 'authenticated', uid: '888' })
  f.pages(async page => ({ 1: [post('10')], 2: [post('09')], 3: [post('08')] })[page])
  await jobs.recover()
  await state(jobs, 'complete')
  assert.deepEqual(await f.db()('total_mblog').orderBy('id').pluck('id'), ['08', '09', '10'])
})
