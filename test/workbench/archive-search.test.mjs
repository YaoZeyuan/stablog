import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import knex from 'knex'
import { prepareArchiveSchema } from '../../dist/workbench/archive-schema.js'
import { searchArchive } from '../../dist/workbench/archive-search.js'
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
// 有的列表同时把原文的文章卡附在外层。
posts[20].article = { ...posts[20].retweeted_status.article }
const [left, right] = posts.slice(19, 21)
const other = { id: '6000000000000001', user: bob, text: '双峰 乙的私藏', created_timestamp_at: start }
const ids = items => items.map(item => item.id)

test('升级后只重建双层文章的旧搜索缓存，保留原记录和其他索引', async t => {
  // 工作台启动前不能导入应用的默认数据库连接，否则会提前绑定数据目录。
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
  t.after(() => db.destroy())
  const schema = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
  await prepareArchiveSchema(db, schema)
  await db.raw('PRAGMA user_version = 2')
  await db('total_mblog').insert([left, right].map(p => ({
    id: p.id, account_uid: alice.id, post_publish_at: p.created_timestamp_at, raw_json: JSON.stringify(p),
  })))
  const cache = { account_uid: alice.id, body: '', quote: '' }
  await db('archive_search').insert([
    { ...cache, post_id: left.id, article: '海岛图鉴', quote_article: '' },
    { ...cache, post_id: right.id, article: '客船航线', quote_article: '客船航线' },
  ])
  await prepareArchiveSchema(db, schema)
  assert.deepEqual(await db('archive_search').pluck('post_id'), [left.id])
  const hits = await searchArchive(db, alice.id, '客船航线', 'asc', new AbortController().signal)
  assert.deepEqual(hits[0].matches.map(match => match.source), ['转发文章'])
  assert.equal((await db('total_mblog').where({ id: right.id }).first()).raw_json, JSON.stringify(right))
})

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
  async function preview(params) {
    const response = await get('preview?' + new URLSearchParams(params))
    assert.equal(response.status, 200)
    const { html, total, page, pageSize, offset } = await response.json()
    const rendered = Array.from(html.matchAll(/data-post-id="(\d+)"/g), match => match[1])
    return { total, page, pageSize, offset, rendered }
  }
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
      assert.deepEqual(matches.map(match => match.source), [source], word)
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

  await t.test('按页码和每页条数读取档案，超出末页时返回最后一页', async () => {
    for (const [pageSize, second, last] of [[10, 2, 4], [20, 2, 2], [50, 1, 1], [100, 1, 1]]) {
      for (const [requested, page] of [[2, second], [999, last]]) {
        const offset = (page - 1) * pageSize
        assert.deepEqual(await preview({ page: requested, pageSize }), {
          total: posts.length, page, pageSize, offset, rendered: ids(posts.slice(offset, offset + pageSize)),
        })
      }
    }
    const legacy = await preview({ offset: 17, limit: 7 })
    assert.equal(legacy.offset, 17)
    assert.deepEqual(legacy.rendered, ids(posts.slice(17, 24)))
  })

  await t.test('搜索定位使用当前页长，命中同秒微博时和直接翻页一致', async () => {
    for (const order of ['asc', 'desc']) {
      const timeline = order === 'asc' ? posts : posts.toReversed()
      for (const pageSize of [10, 20, 50, 100]) {
        for (const index of [19, 20]) {
          const anchor = timeline[index].id
          const page = Math.floor(index / pageSize) + 1
          const located = await preview({ anchor, order, pageSize })
          assert.equal(located.page, page)
          assert.equal(located.rendered[index % pageSize], anchor)
          assert.deepEqual(located, await preview({ page, order, pageSize }))
        }
      }
    }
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
    for (const path of ['preview?page=0', 'preview?page=1.5', 'preview?pageSize=0', 'preview?pageSize=101']) {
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
