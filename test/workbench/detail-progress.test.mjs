import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import databaseModule from '../../dist/library/knex.js'
import { prepareArchiveSchema } from '../../dist/workbench/archive-schema.js'
import { detailProgress, recordDetails, registerDetails } from '../../dist/workbench/detail-progress.js'

const { createDatabase } = databaseModule
const schema = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
const uid = '123'
const empty = { total: 0, completed: 0, failed: 0 }
const article = { title: '长文章', content: '文章内容' }
const articlePage = { type: 'article', object_id: '1022:2309404080000000000001' }
const original = { id: '801', user: { id: '456' }, isLongText: true, text: '原文摘要', page_info: articlePage }
const repost = {
  id: '9007199254740993', user: { id: uid }, text: '转发摘要 ...<span class="expand">展开</span>',
  page_info: { type: 'article', object_id: '1022:2309404080000000000002' }, article, retweeted_status: original,
}

async function setup(db) {
  await db.transaction(async trx => {
    for (const sql of schema.split(';').filter(part => part.trim())) await trx.raw(sql)
    for (const id of ['first', 'retry']) {
      await trx('backup_job').insert({
        id, status: 'running', phase: 'fetch', config: JSON.stringify({ onlyRetry: id === 'retry' }),
        created_at: 1, updated_at: 1,
      })
      await trx('backup_target').insert([uid, '456'].map((target, sequence) => ({
        job_id: id, account_uid: target, sequence, stage: 'details',
      })))
    }
  })
}

test('确认文章删除算已处理，同层长文失败仍需补抓', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.destroy())
  await setup(db)
  await registerDetails(db, 'first', uid, [original])
  const deleted = { ...original, articleDeleted: true }
  await recordDetails(db, 'first', uid, deleted)
  assert.deepEqual((await detailProgress(db, 'first')).get(uid), {
    longText: { total: 1, completed: 0, failed: 1 },
    article: { total: 1, completed: 1, failed: 0 }, pendingPosts: 1,
  })
  await recordDetails(db, 'first', uid, { ...deleted, longTextLoaded: true })
  assert.equal((await detailProgress(db, 'first')).get(uid).pendingPosts, 0)
})

test('升级旧档案会清除各任务的站外文章误报，保留原文、同层长文和其他层的微博文章', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.destroy())
  await setup(db)
  const blog = { type: 'article', object_id: '1017:abcdef' }
  const share = { id: '1', user: { id: uid }, text: '分享', page_info: blog }
  const mixed = { ...share, id: '2', isLongText: true,
    retweeted_status: { ...original, isLongText: false } }
  const posts = [share, mixed, { ...share, id: '3' }]
  await db('total_mblog').insert(posts.map(post => ({
    account_uid: uid, id: post.id, post_publish_at: 1, raw_json: JSON.stringify(post),
  })))
  await db('pending_detail').insert(posts.map(post => ({ account_uid: uid, post_id: post.id })))
  // 模拟两个历史任务将前两条的分享卡视为文章。第三条只导入过 JSON。
  for (const post of [share, mixed]) {
    const legacy = { ...post, page_info: repost.page_info }
    await recordDetails(db, 'first', uid, legacy)
    await registerDetails(db, 'retry', uid, [legacy])
  }
  for (let i = 0; i < 2; i++) await prepareArchiveSchema(db, schema)
  assert.deepEqual(await db('pending_detail').pluck('post_id'), ['2'])
  assert.deepEqual(await db('total_mblog').orderBy('id').pluck('raw_json'), posts.map(post => JSON.stringify(post)))
  for (const job of ['first', 'retry']) {
    const failed = job === 'first' ? 1 : 0
    const counts = { total: 1, completed: 0, failed }
    assert.deepEqual((await detailProgress(db, job)).get(uid), { longText: counts, article: counts, pendingPosts: 1 })
    const rows = await db('backup_detail').where({ job_id: job }).orderBy('depth').select('post_id', 'depth', 'long_text', 'article')
    const state = failed ? 'failed' : 'pending'
    assert.deepEqual(rows, [
      { post_id: '2', depth: 0, long_text: state, article: null },
      { post_id: '2', depth: 1, long_text: null, article: state },
    ])
  }
  await registerDetails(db, 'retry', uid, posts)
  assert.equal((await detailProgress(db, 'retry')).get(uid).article.total, 1)
  assert.deepEqual(await db.raw('PRAGMA foreign_key_check'), [])
})

test('升级 v1 队列时清除转发中的果壳 wbcanvas 误报，保留同层长文和微博文章', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.destroy())
  await setup(db)
  await db.raw('PRAGMA user_version = 1')
  const guokrId = '2309774000000000000001'
  const weiboId = '2309634000000000000002'
  const share = (id, page_id, page_url, long_url, isLongText = false) => ({
    id, user: { id: uid }, text: '转发微博',
    url_struct: [{ page_id, long_url, actionlog: { oid: '1022:' + page_id } }],
    retweeted_status: {
      ...original, id: '80' + id, isLongText,
      page_info: { type: 'article', page_id, object_id: '1022:' + page_id, page_url },
    },
  })
  const canvas = 'sinaweibo://wbcanvas?object_id=1022:' + guokrId
  const articleUrl = 'https://weibo.com/ttarticle/x/m/show#/id=' + weiboId
  const posts = [
    share('1', guokrId, canvas, 'https://www.guokr.com/article/123456/'),
    share('2', guokrId, canvas, 'https://www.guokr.com/article/123456/', true),
    // 微博文章也可能附有同一 page_id 的站外来源链接。
    share('3', weiboId, 'sinaweibo://articlebrowser?object_id=1022:' + weiboId + '&url=' +
      encodeURIComponent(articleUrl), 'https://mp.weixin.qq.com/s/example'),
  ]
  await db('total_mblog').insert(posts.map(post => ({
    account_uid: uid, id: post.id, post_publish_at: 1, raw_json: JSON.stringify(post),
  })))
  await db('pending_detail').insert(posts.map(post => ({ account_uid: uid, post_id: post.id })))
  for (const { id, user, retweeted_status } of posts) {
    await recordDetails(db, 'first', uid, {
      id, user, retweeted_status: { ...retweeted_status, page_info: articlePage },
    })
  }
  assert.equal((await detailProgress(db, 'first')).get(uid).article.failed, 3)
  const failed = { total: 1, completed: 0, failed: 1 }
  for (let i = 0; i < 2; i++) {
    await prepareArchiveSchema(db, schema)
    assert.ok((await db.raw('PRAGMA user_version'))[0].user_version > 1)
    assert.deepEqual(await db('pending_detail').orderBy('post_id').pluck('post_id'), ['2', '3'])
    assert.deepEqual(await db('backup_detail').orderBy('post_id').select('post_id', 'depth', 'long_text', 'article'), [
      { post_id: '2', depth: 1, long_text: 'failed', article: null },
      { post_id: '3', depth: 1, long_text: null, article: 'failed' },
    ])
    assert.deepEqual((await detailProgress(db, 'first')).get(uid), { longText: failed, article: failed, pendingPosts: 2 })
  }
})

test('转发和原文分别计数，暂停和重试保留原任务的部分失败结果', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stablog-detail-'))
  const path = join(dir, 'test.sqlite')
  let db = createDatabase(path)
  t.after(async () => {
    await db.destroy()
    await rm(dir, { recursive: true, force: true })
  })
  await setup(db)
  await db.transaction(trx => registerDetails(trx, 'first', uid, [repost, repost]))
  const progress = async job => (await detailProgress(db, job)).get(uid)
  const registered = {
    longText: { total: 2, completed: 0, failed: 0 },
    article: { total: 2, completed: 1, failed: 0 },
    pendingPosts: 1,
  }
  assert.deepEqual(await progress('first'), registered)
  await db.destroy()
  db = createDatabase(path)
  await registerDetails(db, 'first', uid, [repost])
  assert.deepEqual(await progress('first'), registered)

  const partial = { ...repost, longTextLoaded: true, text: '转发完整内容' }
  await recordDetails(db, 'first', uid, partial)
  await recordDetails(db, 'first', uid, partial)
  await registerDetails(db, 'first', uid, [repost])
  const failed = {
    longText: { total: 2, completed: 1, failed: 1 },
    article: { total: 2, completed: 1, failed: 1 },
    pendingPosts: 1,
  }
  assert.deepEqual(await progress('first'), failed)

  await registerDetails(db, 'retry', uid, [partial])
  assert.deepEqual(await progress('retry'), {
    longText: { total: 2, completed: 1, failed: 0 },
    article: { total: 2, completed: 1, failed: 0 },
    pendingPosts: 1,
  })
  const complete = { ...partial, retweeted_status: { ...original, longTextLoaded: true, text: '原文全文', article } }
  await recordDetails(db, 'retry', uid, complete)
  assert.deepEqual(await progress('retry'), {
    longText: { total: 2, completed: 2, failed: 0 },
    article: { total: 2, completed: 2, failed: 0 },
    pendingPosts: 0,
  })
  assert.deepEqual(await progress('first'), failed)
})

test('大批量登记可回滚，复用的长文计入完成数且账号相互独立', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.destroy())
  await setup(db)
  const posts = Array.from({ length: 550 }, (_, index) => ({
    ...repost, id: String(index + 1), article: undefined,
    retweeted_status: { ...original, longTextLoaded: true, text: '已复用的原文', article },
  }))
  await assert.rejects(db.transaction(async trx => {
    await registerDetails(trx, 'first', uid, posts)
    throw new Error('模拟分页提交失败')
  }), /模拟分页提交失败/)
  const noDetails = { longText: empty, article: empty, pendingPosts: 0 }
  assert.deepEqual((await detailProgress(db, 'first')).get(uid), noDetails)
  await registerDetails(db, 'first', uid, posts)
  await registerDetails(db, 'first', uid, posts)
  await registerDetails(db, 'first', '456', [{ id: '2', user: { id: '456' }, text: '普通微博', retweeted_status: { user: null } }])
  const byUid = await detailProgress(db, 'first')
  assert.deepEqual(byUid.get('456'), noDetails)
  assert.deepEqual(byUid.get(uid), {
    longText: { total: 1100, completed: 550, failed: 0 },
    article: { total: 1100, completed: 550, failed: 0 },
    pendingPosts: 550,
  })
  await recordDetails(db, 'first', uid, posts[0])
  await recordDetails(db, 'first', uid, { ...posts[0], longTextLoaded: true, text: '转发完整内容', article })
  assert.deepEqual((await detailProgress(db, 'first')).get(uid), {
    longText: { total: 1100, completed: 551, failed: 0 },
    article: { total: 1100, completed: 551, failed: 0 },
    pendingPosts: 549,
  })
  await recordDetails(db, 'first', uid, { ...posts[1], longTextUnavailable: true, article })
  assert.deepEqual((await detailProgress(db, 'first')).get(uid), {
    longText: { total: 1100, completed: 552, failed: 0 },
    article: { total: 1100, completed: 552, failed: 0 },
    pendingPosts: 548,
  })
})
