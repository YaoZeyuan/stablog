import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'
import Database from 'better-sqlite3'
import { exportArchive } from '../../dist/workbench/archive-transfer.js'
import { startWorkbench } from '../../dist/workbench/server.js'

const alice = { id: '1000000001', screen_name: '档案甲' }
const bob = { id: '1000000002', screen_name: '档案乙' }
const start = Date.parse('2024-02-29T00:00:00+08:00') / 1000
const end = start + 86400 - 1
const before = { id: '5000000000000001', user: alice, text: '前一天', created_timestamp_at: start - 1 }
const first = { id: '5000000000000002', user: alice, text: '当天第一秒', created_timestamp_at: start }
const last = { id: '5000000000000003', user: alice, text: '当天最后一秒', created_timestamp_at: end }
const after = { id: '5000000000000004', user: alice, text: '后一天', created_timestamp_at: end + 1 }
// 两个数字 ID 在 JS 中会舍入为同一个值，必须按 idstr 区分。
const otherPosts = ['9007199254740992', '9007199254740993'].map(idstr => ({
  id: Number(idstr), idstr, user: bob, text: '乙的微博 ' + idstr, created_timestamp_at: start,
}))

function account(info, records) {
  return {
    info, start_at: start - 1, end_at: end + 1,
    start_at_str: '2024-02-28 23:59:59', end_at_str: '2024-03-01 00:00:00',
    total_export_mblog_count: records.length, record_list: records,
  }
}

function archive(export_data) {
  return JSON.stringify({ version: '1.0.0', export_data })
}

test('JSON 每千条读取正文，固定导出开始时的微博清单和顺序，同秒跨批无重漏', async t => {
  await mkdir(resolve('tmp'), { recursive: true })
  const dir = await mkdtemp(resolve('tmp/stablog-json-batches-'))
  const filename = join(dir, 'stablog.sqlite')
  const db = new Database(filename, { timeout: 0 })
  t.after(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  db.exec(await readFile(resolve('src/command/init.sql'), 'utf8'))
  db.prepare('INSERT INTO total_user (account_uid, raw_json) VALUES (?, ?)').run(alice.id, JSON.stringify(alice))
  const insert = db.prepare('INSERT INTO total_mblog (account_uid, id, post_publish_at, raw_json) VALUES (?, ?, ?, ?)')
  const update = db.prepare('UPDATE total_mblog SET raw_json = ? WHERE id = ?')
  const text = '第一行\n第二行\r\n第三行，保留字面量 \\n 和引号 "🌙"'
  const pretty = post => JSON.stringify(post, null, 2).replaceAll('\n', '\r\n')
  const posts = [
    { ...before, id: '999999', text },
    ...Array.from({ length: 2375 }, (_, i) => ({ ...first, id: String(800000 + i * 2) })),
    { ...last, id: '100000' },
  ]
  // 按反序写入。最早一条的 ID 最大，最晚一条的 ID 最小，中间全在同一秒。
  db.transaction(() => {
    for (const post of [...posts].reverse()) {
      insert.run(alice.id, post.id, post.created_timestamp_at, post === posts[0] ? pretty(post) : JSON.stringify(post))
    }
  })()

  const chunks = []
  const response = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done() } })
  response.writeHead = (status, headers) => {
    assert.equal(status, 200)
    assert.equal(new Headers(headers).get('x-stablog-record-count'), String(posts.length))
    // 此时第一批已读完，主库应允许抓取程序立即更新，第二批才应读到更新的正文。
    db.transaction(() => {
      update.run(JSON.stringify({ ...posts[999], text: '首批已读' }), posts[999].id)
      update.run(pretty({ ...posts[1000], text }), posts[1000].id)
      for (const post of [
        { ...after, id: '805000' },
        { ...first, id: '801997' }, // 同一秒，恰好插在第 1000、1001 条之间。
        { ...before, id: '805001' },
      ]) insert.run(alice.id, post.id, post.created_timestamp_at, JSON.stringify(post))
    })()
  }
  const events = []
  await exportArchive(filename, alice.id, new URLSearchParams(), response, event => events.push(event))
  assert.deepEqual(events.filter(row => row.event === 'archive_export_progress')
    .map(row => [row.processed, row.total]), [[1000, 2377], [2000, 2377], [2377, 2377]])
  const output = Buffer.concat(chunks).toString('utf8')
  const group = JSON.parse(output).export_data[alice.id]
  assert.equal(group.total_export_mblog_count, posts.length)
  assert.deepEqual(group.record_list.map(post => post.id), posts.map(post => post.id))
  assert.equal(group.record_list[999].text, first.text)
  assert.equal(group.record_list[1000].text, text)
  assert.equal(group.record_list[0].text, text)
  const lines = output.trimEnd().split('\n').slice(1, -1)
  assert.equal(lines.length, posts.length)
  assert.deepEqual(lines.map(line => JSON.parse(line.replace(/,$/, ''))), group.record_list)

  await t.test('接收完首批即取消时停止读取后续正文', async () => {
    const logs = []
    let lines = 0
    const interrupted = new Writable({
      write(chunk, encoding, done) {
        lines += chunk.toString().split('\n').length - 1
        if (lines === 1001) this.destroy() // 一行头部和 1000 条正文
        done()
      },
    })
    interrupted.writeHead = () => {}
    await exportArchive(filename, alice.id, new URLSearchParams(), interrupted, event => logs.push(event))
    assert.equal(lines, 1001)
    assert.deepEqual(logs.filter(row => row.event === 'archive_export_progress').map(row => row.processed), [1000])
    assert.equal(logs.at(-1).event, 'archive_export_cancelled')
    assert.equal(logs.at(-1).processed, 1000)
  })
})

test('旧版稳部落 JSON 档案可在未登录微博时通过本地工作台互导', async t => {
  const tmp = resolve('tmp')
  await mkdir(tmp, { recursive: true })
  const dataDir = await mkdtemp(join(tmp, 'stablog-archive-transfer-'))
  const previousDir = process.env.STABLOG_DSH_DATA_DIR
  const token = 'a'.repeat(64)
  const localFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', () => assert.fail('档案互导不应访问外部服务'))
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
    request: () => assert.fail('档案互导不应请求微博'),
    async dispose() {},
  }))
  const base = `http://127.0.0.1:${service.port}/api/archives`
  const headers = { 'x-stablog-session': token, 'content-type': 'application/json' }
  const get = path => localFetch(base + path, { headers })
  const upload = body => localFetch(base + '/import', { method: 'POST', headers, body })
  const single = archive({ [alice.id]: account(alice, [before, first, last, after]) })
  const other = account(bob, otherPosts)

  await t.test('缺少工作台会话时禁止导入和下载', async () => {
    const response = await localFetch(base + '/import', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: single,
    })
    assert.equal(response.status, 403)
    assert.equal((await localFetch(base + '/' + alice.id + '/export')).status, 403)
    assert.equal((await localFetch(base + '/' + alice.id + '/export-count')).status, 403)
  })

  await t.test('格式、版本、账号或记录有误时整份回滚，包括之前的账号和微博', async () => {
    const invalid = [
      '{',
      JSON.stringify({ ...JSON.parse(single), version: '2.0.0' }),
      archive({ [alice.id]: { ...account(alice, []), record_list: {} } }),
      archive({ [alice.id]: { ...account(alice, [first]), total_export_mblog_count: 2 } }),
      archive({ [alice.id]: account(alice, [{ ...first, pics: [{}] }]) }),
      archive({ [alice.id]: account(alice, [{ ...first, id: 9007199254740992 }]) }),
      archive({ [alice.id]: other }),
      archive({ [alice.id]: account(alice, [{ ...first, user: bob }]) }),
      archive({
        [alice.id]: account(alice, [first]),
        [bob.id]: account(bob, [otherPosts[0], { ...otherPosts[1], created_timestamp_at: '无效时间' }]),
      }),
    ]
    for (const body of invalid) assert.equal((await upload(body)).status, 400, body)
    assert.deepEqual((await (await get('')).json()).users, [])
    for (const user of [alice, bob]) assert.equal((await (await get('/' + user.id)).json()).total, 0)
  })

  async function checkImport(body, accounts, imported, skipped) {
    const response = await upload(body)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { accounts, imported, skipped, firstUid: alice.id })
  }

  await t.test('支持带 BOM 的旧档案，多账号重复导入只追加新 ID', async () => {
    await checkImport('\uFEFF' + single, 1, 4, 0)
    const multiple = archive({
      [alice.id]: account(alice, [{ ...first, text: '不能覆盖已有微博' }]),
      [bob.id]: other,
    })
    await checkImport(multiple, 2, 2, 1)
    await checkImport(multiple, 2, 0, 3)
    const { posts } = await (await get('/' + alice.id)).json()
    assert.deepEqual(posts.map(post => post.text), [before.text, first.text, last.text, after.text])
  })

  async function download(uid, query = '') {
    const count = await get('/' + uid + '/export-count' + query)
    assert.equal(count.status, 200)
    const response = await get('/' + uid + '/export' + query)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^application\/json\b/i)
    const disposition = response.headers.get('content-disposition')
    assert.match(disposition, /^attachment;/i)
    const encoded = /;\s*filename\*=UTF-8''([^;]+)/i.exec(disposition)
    assert.ok(encoded, '提供 UTF-8 编码的 JSON 下载名')
    const filename = decodeURIComponent(encoded[1])
    assert.match(filename, /\.json$/)
    const data = await response.json()
    assert.equal(data.version, '1.0.0')
    assert.deepEqual(Object.keys(data.export_data), [uid])
    const group = data.export_data[uid]
    assert.equal(String(group.info.id), uid)
    assert.equal(group.total_export_mblog_count, group.record_list.length)
    assert.equal(response.headers.get('x-stablog-record-count'), String(group.record_list.length))
    assert.deepEqual(await count.json(), { total: group.record_list.length, filename })
    return { data, filename }
  }

  await t.test('预览导出条数时空日期统计全部、无匹配返回零，账号和日期校验与下载一致', async () => {
    const all = await (await get('/' + alice.id + '/export-count?from=&to=')).json()
    assert.equal(all.total, 4)
    assert.match(all.filename, /^档案甲-1000000001-.*共4条-.*\.json$/)
    const empty = await get('/' + alice.id + '/export-count?from=2024-03-02')
    assert.equal(empty.status, 200)
    assert.deepEqual(await empty.json(), { total: 0 })
    for (const [uid, query, status] of [
      ['9999999999', '', 404],
      [alice.id, '?from=2024-02-30', 400],
      [alice.id, '?from=2024-03-01&to=2024-02-29', 400],
    ]) {
      const count = await get('/' + uid + '/export-count' + query)
      const file = await get('/' + uid + '/export' + query)
      assert.equal(count.status, status)
      assert.equal(file.status, status)
      assert.deepEqual(await count.json(), await file.json())
    }
  })

  await t.test('服务日志关联导出、快照、传输字节和失败原因，不写入账号资料和微博内容', async () => {
    const response = await get('/' + alice.id + '/export?from=2024-02-29')
    const bytes = (await response.arrayBuffer()).byteLength
    const invalid = await get('/' + alice.id + '/export?from=2024-03-02')
    assert.equal(invalid.status, 404)
    const { text } = await (await localFetch(new URL('/api/log?jobId=service', base), { headers })).json()
    const records = text.trimEnd().split('\n').map(line => JSON.parse(line))
      .filter(row => row.uid === alice.id && row.event.startsWith('archive_export_')).slice(-6)
    assert.deepEqual(records.map(row => row.event), ['archive_export_started', 'archive_export_ready',
      'archive_export_progress', 'archive_export_completed', 'archive_export_started', 'archive_export_failed'])
    const [started, ready, progress, completed, failedStart, failed] = records
    assert.ok(started.exportId && [ready, progress, completed].every(row => row.exportId === started.exportId))
    assert.notEqual(failed.exportId, started.exportId)
    assert.equal(failed.exportId, failedStart.exportId)
    assert.equal(failed.error.status, 404)
    assert.equal(ready.total, 3)
    assert.equal(progress.processed, 3)
    assert.equal(progress.total, 3)
    assert.equal(completed.total, 3)
    assert.equal(completed.bytes, bytes)
    assert.ok(completed.durationMs >= ready.durationMs)
    assert.doesNotMatch(JSON.stringify(records), /档案甲|当天第一秒|当天最后一秒/)
  })

  await t.test('默认导出当前账号全部记录，保留超出数字安全精度的微博 ID', async () => {
    const { data: all, filename } = await download(alice.id)
    assert.equal(filename, '档案甲-1000000001-从2024-02-28_23-59-59到2024-03-01_00-00-00-共4条-v1.0.0-稳部落数据导出记录.json')
    assert.equal(all.export_data[alice.id].total_export_mblog_count, 4)
    const { data: second } = await download(bob.id)
    assert.deepEqual(second.export_data[bob.id].record_list.map(post => post.idstr).sort(), otherPosts.map(post => post.idstr))
  })

  await t.test('文件名使用实际首末发布时间并转义特殊昵称，正文保留所选日期和原昵称', async () => {
    const user = { id: '1000000003', screen_name: '甲/乙:丙?"\r\n' }
    const item = { ...first, id: '650002', user, created_timestamp_at: start + 12 * 3600 + 34 * 60 + 56 }
    assert.equal((await upload(archive({ [user.id]: account(user, [item]) }))).status, 200)
    const { data, filename } = await download(user.id, '?from=2024-01-01&to=2024-12-31')
    assert.equal(filename, '甲／乙：丙？〃-1000000003-从2024-02-29_12-34-56到2024-02-29_12-34-56-共1条-v1.0.0-稳部落数据导出记录.json')
    const group = data.export_data[user.id]
    assert.equal(group.info.screen_name, user.screen_name)
    assert.equal(group.start_at_str, '2024-01-01 00:00:00')
    assert.equal(group.end_at_str, '2024-12-31 23:59:59')
  })

  await t.test('超长昵称只截短昵称，仍保留完整的 UID、时间、条数、版本及扩展名', async () => {
    const user = { id: '1000000004', screen_name: '🌙夜色'.repeat(80) }
    const item = { ...first, id: '650003', user }
    assert.equal((await upload(archive({ [user.id]: account(user, [item]) }))).status, 200)
    const { filename } = await download(user.id)
    assert.ok(filename.startsWith('🌙夜色'))
    assert.ok(Buffer.byteLength(filename) <= 255 && filename.length <= 200)
    assert.ok(filename.endsWith('-1000000004-从2024-02-29_00-00-00到2024-02-29_00-00-00-共1条-v1.0.0-稳部落数据导出记录.json'))
  })

  await t.test('按北京时间包含起止日，日期可单独指定，导出内容可再次导入', async () => {
    const { data, filename } = await download(alice.id, '?from=2024-02-29&to=2024-02-29')
    assert.equal(filename, '档案甲-1000000001-从2024-02-29_00-00-00到2024-02-29_23-59-59-共2条-v1.0.0-稳部落数据导出记录.json')
    const group = data.export_data[alice.id]
    assert.equal(group.info.screen_name, alice.screen_name)
    assert.equal(group.start_at, start)
    assert.equal(group.end_at, end)
    assert.equal(group.start_at_str, '2024-02-29 00:00:00')
    assert.equal(group.end_at_str, '2024-02-29 23:59:59')
    assert.deepEqual(group.record_list.map(post => post.id).sort(), [first.id, last.id])
    // 在本测试的临时库中模拟丢失一条记录，确认导出的 JSON 能恢复正文并跳过仍在的记录。
    const db = new Database(join(dataDir, 'stablog.sqlite'), { fileMustExist: true })
    try {
      const result = db.prepare('DELETE FROM total_mblog WHERE account_uid = ? AND id = ?').run(alice.id, first.id)
      assert.equal(result.changes, 1)
    } finally {
      db.close()
    }
    await checkImport(JSON.stringify(data), 1, 1, 1)
    const restored = await (await get('/' + alice.id)).json()
    assert.equal(restored.posts.find(post => post.id === first.id)?.text, first.text)
    for (const [query, expected, time] of [
      ['?from=2024-03-01', after, '2024-03-01_00-00-00'],
      ['?to=2024-02-28', before, '2024-02-28_23-59-59'],
    ]) {
      const { data: part, filename } = await download(alice.id, query)
      assert.equal(filename, `档案甲-1000000001-从${time}到${time}-共1条-v1.0.0-稳部落数据导出记录.json`)
      assert.deepEqual(part.export_data[alice.id].record_list.map(post => post.id), [expected.id])
    }
    assert.equal((await get('/' + alice.id + '/export?from=2024-03-02')).status, 404)
  })

  await t.test('同一微博 ID 不得转给另一个账号，冲突时其他新增记录也不能写入', async () => {
    const body = archive({
      [alice.id]: account(alice, [{ ...first, id: '650001' }]),
      [bob.id]: account(bob, [{ ...first, user: bob }]),
    })
    assert.equal((await upload(body)).status, 400)
    assert.equal((await (await get('/' + alice.id)).json()).total, 4)
    assert.equal((await (await get('/' + bob.id)).json()).total, 2)
  })

  await t.test('超过普通 API 请求体限制的旧档案保留转发、文章及待补全文标记，不启动任务', async () => {
    const item = {
      ...first, id: '660001', user: { ...alice, id: Number(alice.id) },
      retweeted_status: { ...otherPosts[0], isLongText: true },
      article: { title: '文章', content: '正文📝'.repeat(30000) },
    }
    const body = archive({ [alice.id]: account(alice, [item, item]) })
    await checkImport(body, 1, 1, 1)
    const { data } = await download(alice.id)
    const post = data.export_data[alice.id].record_list.find(record => record.id === item.id)
    assert.equal(post.article.content, item.article.content)
    assert.equal(post.retweeted_status.user.id, bob.id)
    const db = new Database(join(dataDir, 'stablog.sqlite'), { readonly: true })
    try {
      assert.deepEqual(db.prepare('SELECT account_uid, is_retweet, is_article FROM total_mblog WHERE id = ?').get(item.id),
        { account_uid: alice.id, is_retweet: 1, is_article: 1 })
      assert.equal(db.prepare('SELECT account_uid FROM pending_detail WHERE post_id = ?').get(item.id).account_uid, alice.id)
      assert.equal(db.prepare('SELECT count(*) FROM backup_job').pluck().get(), 0)
    } finally {
      db.close()
    }
  })

  await t.test('快速写出时也分批让出事件循环，慢速接收和取消都不锁住备份库', async () => {
    const filename = join(dataDir, 'stablog.sqlite')
    const user = { id: '1000000005', screen_name: '批量测试' }
    const posts = Array.from({ length: 130 }, (_, i) => ({ ...first, id: String(700000 + i), user }))
    assert.equal((await upload(archive({ [user.id]: account(user, posts) }))).status, 200)
    const db = new Database(filename, { fileMustExist: true, timeout: 0 })
    try {
      for (const cancel of [false, true]) {
        const events = []
        const chunks = []
        const response = new Writable({
          highWaterMark: 1024 * 1024,
          write(chunk, encoding, done) { chunks.push(chunk); done() },
        })
        let sizeAtTick
        response.writeHead = () => {
          setImmediate(() => {
            sizeAtTick = Buffer.concat(chunks).length
            if (cancel) response.destroy()
          })
          // 模拟快照生成后的抓取写入。新内容只应出现在下一次导出中。
          db.prepare('UPDATE total_mblog SET raw_json = ? WHERE id = ?').run(
            JSON.stringify({ ...posts[0], text: '新'.repeat(100000) }), posts[0].id)
        }
        await exportArchive(filename, user.id, new URLSearchParams(), response, event => events.push(event))
        assert.ok(sizeAtTick > 0)
        const output = Buffer.concat(chunks)
        if (cancel) {
          assert.equal(events.at(-1).event, 'archive_export_cancelled')
          assert.equal(events.at(-1).code, 'ERR_STREAM_PREMATURE_CLOSE')
          assert.ok(sizeAtTick >= 256 * 1024)
          assert.equal(output.length, sizeAtTick)
        } else {
          assert.equal(events.at(-1).event, 'archive_export_completed')
          assert.ok(sizeAtTick < output.length)
          assert.ok(chunks.length < posts.length)
          const { record_list } = JSON.parse(output).export_data[user.id]
          assert.equal(record_list.length, posts.length)
          assert.equal(record_list[0].text, first.text)
        }
      }
    } finally { db.close() }
  })
})
