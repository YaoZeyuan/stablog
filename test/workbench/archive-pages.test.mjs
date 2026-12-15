import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { startWorkbench } from '../../dist/workbench/server.js'

test('本地预览复用已有长文，按任务进度更新百条页中的正文和转发原文', async t => {
  await mkdir('tmp', { recursive: true })
  const dir = await mkdtemp(resolve('tmp', 'archive-pages-'))
  let service, db
  t.after(async () => {
    db?.close()
    await service?.close()
    await rm(dir, { recursive: true, force: true })
  })
  const token = 'c'.repeat(64)
  service = await startWorkbench(dir, token, () => ({
    status: () => ({ state: 'login_required' }),
    async check() {},
    async dispose() {},
  }))
  db = new Database(join(dir, 'stablog.sqlite'))
  async function get(path) {
    const result = await fetch('http://127.0.0.1:' + service.port + '/api/' + path, {
      headers: { 'x-stablog-session': token },
    })
    assert.equal(result.status, 200)
    return result.json()
  }
  const poll = async watch => (await get('state?preview=' + watch)).preview
  const summary = (id, uid = '42') => ({
    id: String(id), bid: 'B' + id, user: { id: uid, screen_name: '账号' + uid },
    created_timestamp_at: 1700000000, text: '摘要', isLongText: true,
  })
  const full = post => ({ ...post, text: '完整长文' + post.id, longTextLoaded: true })
  const posts = Array.from({ length: 100 }, (_, i) => summary(1000 + i))
  posts[0].retweeted_status = summary(2000, '43')
  posts[99].retweeted_status = summary(2001, '43')
  const insert = db.prepare(`INSERT INTO total_mblog (id, account_uid, post_publish_at, is_retweet, raw_json)
    VALUES (?, ?, ?, ?, ?)`)
  const add = post => insert.run(post.id, post.user.id, post.created_timestamp_at, Number(!!post.retweeted_status), JSON.stringify(post))
  const save = db.prepare('UPDATE total_mblog SET raw_json = ? WHERE id = ?')
  const complete = post => save.run(JSON.stringify(full(post)), post.id)
  db.transaction(() => {
    posts.forEach(add)
    add({ ...summary(3000, '44'), text: '其他账号的转发', retweeted_status: full(posts[0].retweeted_status) })
    db.exec(`INSERT INTO backup_job (id, status, phase, config, created_at, updated_at)
      VALUES ('fetch', 'paused', 'fetch', '{}', 1, 2);
      INSERT INTO backup_target (job_id, account_uid, sequence, stage)
      VALUES ('fetch', '42', 0, 'details'), ('fetch', '44', 1, 'details')`)
  })()

  const path = 'archives/42/preview?pageSize=100'
  const page = await get(path)
  assert.ok(page.watch)
  assert.match(page.html, /完整长文2000/)
  assert.doesNotMatch(page.html, /其他账号的转发/)
  assert.equal(page.html.match(/全文待补全/g).length, 101)
  assert.equal(db.prepare("SELECT raw_json FROM total_mblog WHERE id = '1000'").get().raw_json, JSON.stringify(posts[0]))
  assert.equal(await poll(page.watch), undefined)

  db.transaction(() => posts.slice(0, 99).forEach(complete))()
  add(full(posts[99].retweeted_status))
  db.exec("UPDATE backup_target SET details_completed = 1 WHERE account_uid = '44'")
  assert.equal(await poll(page.watch), undefined, '其他账号的进度不应触发更新')
  db.exec("UPDATE backup_target SET details_completed = 99 WHERE account_uid = '42'")
  const update = await poll(page.watch)
  assert.equal(update.html.match(/data-post-id=/g).length, 100)
  assert.equal(update.html.match(/全文待补全/g).length, 1)
  assert.match(update.html, /完整长文2001/)
  assert.doesNotMatch(update.html, /<template|其他账号的转发/)
  assert.ok(update.watch && update.watch !== page.watch)
  assert.equal((await poll(page.watch)).html, update.html, '丢包时原令牌可以重试')
  assert.equal(await poll(update.watch), undefined)

  complete(posts[99])
  db.exec("UPDATE backup_target SET stage = 'complete' WHERE account_uid = '42'")
  const last = await poll(update.watch)
  assert.equal(last.html.match(/data-post-id=/g).length, 1)
  assert.match(last.html, /完整长文1099/)
  assert.equal(last.watch, undefined)
  assert.equal((await get(path)).watch, undefined)
  assert.deepEqual(await poll('expired'), { html: '' })
})
