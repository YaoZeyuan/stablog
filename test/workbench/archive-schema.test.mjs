import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import database from '../../dist/library/knex.js'
import { prepareArchiveSchema } from '../../dist/workbench/archive-schema.js'

const schema = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')

test('现有档案升级后按博主 UID 查看全部关联表，保留登录账号、转发归属和查询时间', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stablog-owner-'))
  const db = database.createDatabase(':memory:')
  t.after(async () => {
    await db.destroy()
    await rm(dir, { recursive: true, force: true })
  })
  const job = randomUUID()
  const definitions = [
    'total_user(author_uid TEXT PRIMARY KEY, raw_json TEXT)',
    'total_mblog(id TEXT PRIMARY KEY, author_uid TEXT, post_publish_at INTEGER, is_retweet INTEGER, raw_json TEXT)',
    'pending_detail(post_id TEXT PRIMARY KEY REFERENCES total_mblog(id))',
    'backup_job(id TEXT PRIMARY KEY, account_uid TEXT)',
    'backup_target(job_id TEXT, uid TEXT, PRIMARY KEY(job_id, uid))',
    'backup_range(id INTEGER PRIMARY KEY, job_id TEXT, uid TEXT, parent_id INTEGER, start_date TEXT, end_date TEXT, state TEXT, next_page INTEGER DEFAULT 1, expected INTEGER, observed INTEGER, issue TEXT, FOREIGN KEY (job_id, uid) REFERENCES backup_target(job_id, uid))',
    'backup_day(job_id TEXT, uid TEXT, date TEXT, observed INTEGER)',
    'backup_seen(range_id INTEGER, post_id TEXT)',
    'backup_range_retry(range_id INTEGER, retry_job_id TEXT)',
    'backup_artifact(job_id TEXT, id TEXT)',
  ]
  for (const sql of definitions) await db.raw('CREATE TABLE ' + sql)
  await db('total_user').insert({ author_uid: '123', raw_json: JSON.stringify({ screen_name: '转发者' }) })
  await db('total_mblog').insert({ id: '42', author_uid: '123', is_retweet: 1,
    raw_json: JSON.stringify({ retweeted_status: { user: { id: '456' } } }) })
  await db('pending_detail').insert({ post_id: '42' })
  await db('backup_job').insert([{ id: job, account_uid: '999' }, { id: 'multi', account_uid: '888' }])
  await db('backup_target').insert([{ job_id: job, uid: '123' }, { job_id: 'multi', uid: '123' }, { job_id: 'multi', uid: '456' }])
  await db('backup_range').insert({ id: 7, job_id: job, uid: '123', start_date: '2024-01-01',
    end_date: '2024-01-31', state: 'verified', expected: 1, observed: 1 })
  await db('backup_day').insert({ job_id: job, uid: '123', date: '2024-01-02', observed: 1 })
  await db('backup_seen').insert({ range_id: 7, post_id: '42' })
  await db('backup_range_retry').insert({ range_id: 7, retry_job_id: job })
  await db('backup_artifact').insert({ job_id: 'multi', id: '123-1' })
  const log = join(dir, 'diagnostics', job)
  await mkdir(log, { recursive: true })
  const event = { event: 'page_committed', jobId: job, uid: '123', page: 1, total: 1, startDate: '2024-01-01',
    endDate: '2024-01-31', time: '2025-06-01T16:15:00.000Z' }
  await writeFile(join(log, 'events.jsonl'), [event, { ...event, uid: '456', time: '2025-07-01T16:15:00Z' }]
    .map(e => JSON.stringify(e)).join('\n') + '\n{"page_committed"')
  for (let i = 0; i < 2; i++) await prepareArchiveSchema(db, schema, dir)
  assert.deepEqual(await db.raw('PRAGMA foreign_key_check'), [])
  assert.deepEqual(await db('backup_range').first('initial_expected', 'expected', 'observed', 'failed_items', 'retry_count', 'retry_at'),
    { initial_expected: null, expected: 1, observed: 1, failed_items: 0, retry_count: 0, retry_at: 0 })
  assert.deepEqual(await db('backup_range').first('day_progress'), { day_progress: '{}' })
  for (const table of ['total_user', 'total_mblog', 'pending_detail', 'backup_range', 'backup_day',
    'backup_range_retry', 'backup_seen', 'backup_artifact', 'backup_range_check']) {
    assert.deepEqual(await db(table).pluck('account_uid'), ['123'], table)
  }
  assert.equal((await db('backup_job').where({ id: job }).first()).account_uid, '123')
  assert.equal((await db('backup_job').where({ id: 'multi' }).first()).account_uid, null)
  assert.partialDeepStrictEqual(await db('backup_range_overview').first(), {
    account_uid: '123', login_uid: '999', screen_name: '转发者', checked_at_beijing: '2025-06-02 00:15:00',
  })
})
