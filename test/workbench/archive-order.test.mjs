import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { startWorkbench } from '../../dist/workbench/server.js'

test('本地档案与预览默认按时间升序，切换倒序后同秒微博也能稳定跨页', async t => {
  const tmp = resolve('tmp')
  await mkdir(tmp, { recursive: true })
  const dataDir = await mkdtemp(join(tmp, 'stablog-archive-order-'))
  const token = 'a'.repeat(64)
  const service = await startWorkbench(dataDir, token)
  t.after(async () => {
    await service.close()
    await rm(dataDir, { recursive: true, force: true })
  })

  const db = new Database(join(dataDir, 'stablog.sqlite'))
  const user = { id: '42', screen_name: '合成账号' }
  try {
    db.prepare('INSERT INTO total_user (account_uid, raw_json) VALUES (?, ?)').run(user.id, JSON.stringify(user))
    const insert = db.prepare('INSERT INTO total_mblog (id, account_uid, post_publish_at, raw_json) VALUES (?, ?, ?, ?)')
    // 插入顺序和 ID 顺序均不同于发布时间，两条同秒微博恰好分属两页。
    for (const [id, seconds] of [['4203', 1], ['4201', 2], ['4204', 0], ['4202', 1]]) {
      const timestamp = Date.parse('2025-01-01T00:00:00+08:00') / 1000 + seconds
      const post = { id, mid: id, user, text: '微博 ' + id, created_timestamp_at: timestamp }
      insert.run(id, user.id, timestamp, JSON.stringify(post))
    }
  } finally { db.close() }

  const base = `http://127.0.0.1:${service.port}/api/archives/${user.id}`
  const get = path => fetch(base + path, { headers: { 'x-stablog-session': token } })
  const ascending = ['4204', '4202', '4203', '4201']
  for (const route of ['', '/preview']) {
    for (const order of [undefined, 'asc', 'desc']) {
      const expected = order === 'desc' ? ascending.toReversed() : ascending
      for (const offset of [0, 2]) {
        const query = new URLSearchParams({ offset, limit: 2 })
        if (order) query.set('order', order)
        const response = await get(route + '?' + query)
        assert.equal(response.status, 200)
        const { total, posts, html } = await response.json()
        assert.equal(total, 4)
        const ids = route ? Array.from(html.matchAll(/data-post-id="(\d+)"/g), m => m[1]) : posts.map(post => post.id)
        assert.deepEqual(ids, expected.slice(offset, offset + 2), response.url)
      }
    }
    assert.equal((await get(route + '?order=latest')).status, 400)
  }
})
