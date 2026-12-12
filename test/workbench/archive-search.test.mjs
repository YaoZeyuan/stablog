import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { startWorkbench } from '../../dist/workbench/server.js'

const alice = { id: '1000000001', screen_name: '账号甲' }
const bob = { id: '1000000002', screen_name: '账号乙' }
const start = Date.parse('2024-02-29T00:00:00+08:00') / 1000
const posts = Array.from({ length: 40 }, (_, index) => ({
  id: String(5000000000000001 + index), user: alice, text: '旅行日记第' + (index + 1) + '篇',
  created_timestamp_at: start + index,
}))
// 第 20、21 条同秒且恰好跨页，ID 按字符串排序与按数值排序的结果相反。
posts[19] = {
  ...posts[19], id: '10000000000000000',
  text: '旅行日记 双峰 <a href="https://example.invalid/hiddenLink" title="链接属性">灯塔</a>',
  article: { title: '海岛图鉴', content: '<p>记录<strong>潮汐变化</strong></p>' },
  metadata: '内部备注',
}
posts[20] = {
  ...posts[20], id: '9999999999999999', created_timestamp_at: posts[19].created_timestamp_at,
  text: '旅行日记 双峰 山海之间',
  retweeted_status: {
    id: '4000000000000001', user: bob, text: '<span>晚霞映红海面</span>',
    article: { title: '客船航线', content: '<p>经过白沙湾</p>' },
  },
}
const [left, right] = posts.slice(19, 21)
const other = { id: '6000000000000001', user: bob, text: '双峰 乙的私藏', created_timestamp_at: start }
const ids = items => items.map(item => item.id)

test('本地档案可跨页搜索当前账号的可见内容并定位原微博', async t => {
  const tmp = resolve('tmp')
  await mkdir(tmp, { recursive: true })
  const dataDir = await mkdtemp(join(tmp, 'stablog-archive-search-'))
  const previousDir = process.env.STABLOG_DSH_DATA_DIR
  const token = 'b'.repeat(64)
  const localFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', () => assert.fail('本地搜索不应访问外部服务'))
  let service
  t.after(async () => {
    await service?.close()
    if (previousDir === undefined) delete process.env.STABLOG_DSH_DATA_DIR
    else process.env.STABLOG_DSH_DATA_DIR = previousDir
    await rm(dataDir, { recursive: true, force: true })
  })
  service = await startWorkbench(dataDir, token, () => ({
    status: () => ({ state: 'login_required' }),
    check: async () => ({ state: 'login_required' }),
    request: () => assert.fail('本地搜索不应请求微博'),
    async dispose() {},
  }))
  const base = `http://127.0.0.1:${service.port}/api/archives`
  const headers = { 'x-stablog-session': token, 'content-type': 'application/json' }
  const imported = await localFetch(base + '/import', {
    method: 'POST', headers,
    body: JSON.stringify({ version: '1.0.0', export_data: {
      [alice.id]: { info: alice, record_list: posts.toReversed() },
      [bob.id]: { info: bob, record_list: [other] },
    } }),
  })
  assert.equal(imported.status, 200)
  assert.equal((await imported.json()).imported, posts.length + 1)
  const get = (path, uid = alice.id) => localFetch(`${base}/${uid}/${path}`, { headers })
  async function search(q, order, uid) {
    const query = new URLSearchParams({ q })
    if (order) query.set('order', order)
    const response = await get('search?' + query, uid)
    assert.equal(response.status, 200)
    return (await response.json()).results
  }

  await t.test('仅搜索当前账号，返回按时间排序的前十条，不受当前页限制', async () => {
    assert.deepEqual(ids(await search('旅行日记')), ids(posts.slice(0, 10)))
    assert.deepEqual(ids(await search('旅行日记', 'desc')), ids(posts.toReversed().slice(0, 10)))
    assert.deepEqual(ids(await search('第39篇')), [posts[38].id])
    assert.deepEqual(ids(await search('双峰', 'asc', bob.id)), [other.id])
    for (const word of ['乙的私藏', '内部备注', 'hiddenLink', '链接属性', 'strong']) {
      assert.deepEqual(await search(word), [], word)
    }
  })

  await t.test('命中片段标明正文、转发原文、文章和转发文章，去除 HTML 标签和属性', async () => {
    for (const [word, post, source] of [
      ['灯塔', left, '正文'], ['晚霞', right, '转发原文'],
      ['海岛图鉴', left, '文章'], ['潮汐变化', left, '文章'],
      ['客船航线', right, '转发文章'], ['白沙湾', right, '转发文章'],
    ]) {
      const results = await search(word)
      assert.deepEqual(ids(results), [post.id], word)
      const [{ createdAt, matches }] = results
      assert.equal(createdAt, post.created_timestamp_at)
      const hit = matches.find(match => match.source === source)
      assert.ok(hit?.snippet.includes(word), word)
      assert.doesNotMatch(hit.snippet, /<[^>]+>|hiddenLink|链接属性/)
    }
  })

  await t.test('以空白分词，同一条微博可跨字段匹配，不能跨微博拼凑', async () => {
    const results = await search('  山海  \t晚霞\n ')
    assert.deepEqual(ids(results), [right.id])
    assert.deepEqual(results[0].matches.map(match => match.source).sort(), ['正文', '转发原文'].sort())
    assert.deepEqual(ids(await search('山海 白沙湾')), [right.id])
    assert.deepEqual(await search('灯塔 晚霞'), [])
  })

  await t.test('点击同秒的跨页结果，升序和降序均定位到对应的整页', async () => {
    for (const order of ['asc', 'desc']) {
      const timeline = order === 'asc' ? posts : posts.toReversed()
      const results = await search('双峰', order)
      assert.deepEqual(ids(results), ids(timeline.slice(19, 21)))
      for (const [index, { id }] of results.entries()) {
        const response = await get(`preview?anchor=${id}&order=${order}&limit=20`)
        assert.equal(response.status, 200)
        const { html, total, offset } = await response.json()
        assert.equal(total, timeline.length)
        assert.equal(offset, index * 20)
        const rendered = Array.from(html.matchAll(/data-post-id="(\d+)"/g), match => match[1])
        assert.deepEqual(rendered, ids(timeline.slice(offset, offset + 20)))
      }
    }
  })

  await t.test('拒绝空白查询、无效排序、无会话访问和账号之外的定位请求', async () => {
    for (const path of ['search', 'search?q=', 'search?q=%20%09', 'search?q=test&order=random']) {
      assert.equal((await get(path)).status, 400, path)
    }
    for (const path of ['search?q=test', 'preview?anchor=' + left.id]) {
      assert.equal((await localFetch(`${base}/${alice.id}/${path}`)).status, 403)
    }
    for (const id of [other.id, '7000000000000001']) assert.equal((await get('preview?anchor=' + id)).status, 404)
  })

  await t.test('补齐文章后不再命中旧文本，补抓插入新微博后重新按 ID 定位', async () => {
    assert.deepEqual(ids(await search('潮汐变化')), [left.id])
    const db = new Database(join(dataDir, 'stablog.sqlite'), { fileMustExist: true })
    try {
      db.prepare('UPDATE total_mblog SET raw_json = ? WHERE id = ?').run(JSON.stringify({
        ...left, article: { title: '航海', content: 'C++ 与 100%_覆盖' },
      }), left.id)
      const extra = { ...posts[0], id: '77701', created_timestamp_at: start - 1 }
      db.prepare('INSERT INTO total_mblog(id,account_uid,post_publish_at,raw_json) VALUES (?, ?, ?, ?)')
        .run(extra.id, alice.id, extra.created_timestamp_at, JSON.stringify(extra))
    } finally {
      db.close()
    }
    assert.deepEqual(await search('潮汐变化'), [])
    assert.deepEqual(ids(await search('c++　100%_')), [left.id])
    const page = await (await get('preview?anchor=' + left.id + '&limit=20')).json()
    assert.equal(page.offset, 20)
    assert.ok(page.html.includes('data-post-id="' + left.id + '"'))
  })
})
