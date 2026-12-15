import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import fetchModule from '../../dist/command/fetch/customer.js'
import database from '../../dist/library/knex.js'
import { prepareArchiveSchema } from '../../dist/workbench/archive-schema.js'
import { dailyReport, rangeReport, scanTarget } from '../../dist/workbench/range-scan.js'

const schemaSql = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
const uid = '123'
const day = '2023-09-28'
const config = { configList: [{ uid }], fetchStartDate: day, fetchEndDate: day }

function post(id) {
  return { idstr: String(id), mid: String(id), mblogid: 'B' + id, text: '测试',
    created_at: 'Thu Sep 28 12:00:00 +0800 2023',
    user: { idstr: uid, screen_name: '测试', profile_image_url: '', profile_url: '/u/123' } }
}

function restricted(id) {
  return { ...post(id), user: undefined, text: '抱歉，由于作者设置，你暂时没有这条微博的查看权限哦。' }
}

// 只替换 HTTP 返回值，经过实际的列表解析、日期校验、分页、落库和进度统计。
async function fixture(t, respond) {
  const db = database.createDatabase(':memory:')
  t.after(() => db.destroy())
  await prepareArchiveSchema(db, schemaSql)
  const pages = []
  const events = []
  const fetcher = new fetchModule.default(async url => {
    const page = Number(url.searchParams.get('page'))
    assert.equal(url.searchParams.get('count'), '50')
    assert.ok(page <= 30, '翻页未终止')
    pages.push(page)
    return Response.json({ ok: 1, data: respond(page) })
  })
  fetcher.fetchWorkbenchUser = async () => ({ user: { account_uid: uid, raw_json: '{}' } })
  async function scan(id = 'job', shouldYield = () => false) {
    const key = { job_id: id, account_uid: uid }
    await db('backup_job').insert({ id, login_uid: '888', status: 'running', phase: 'fetch',
      config: JSON.stringify(config), created_at: Date.now(), updated_at: Date.now() })
    await db('backup_target').insert({ ...key, sequence: 0, stage: 'pending' })
    await scanTarget(db, { ...key, stage: 'pending' }, config, fetcher, {
      signal: new AbortController().signal, assertAccount() {}, beforeRequest: async () => {},
      onEvent: entry => events.push(entry), detailCursors: new Map(), shouldYield,
    })
    const { ranges } = await rangeReport(db, id, uid)
    assert.equal(ranges.length, 1)
    const { days } = await dailyReport(db, id, uid, day.slice(0, 7))
    const target = await db('backup_target').where(key).first()
    assert.equal(target.pages_committed, ranges[0].pages)
    return { range: ranges[0], day: days[0] }
  }
  return { scan, pages, events }
}

for (const count of [0, 1, 300, 500, 1050]) {
  test(`单日 ${count} 条按每页 50 条读完，额外确认的空页不计入进度`, async t => {
    const records = Array.from({ length: count }, (_, i) => post(i + 1))
    const f = await fixture(t, page => {
      const list = records.slice((page - 1) * 50, page * 50)
      return { list, total: list.length ? count : 0 }
    })
    const result = await f.scan()
    const dataPages = Math.ceil(count / 50)
    assert.deepEqual(f.pages, Array.from({ length: dataPages + 1 }, (_, i) => i + 1))
    assert.partialDeepStrictEqual(result.range, { state: 'verified', pages: dataPages || 1, observed: count, expected: count })
    assert.equal(result.day.localCount, count)
    assert.equal(f.events.filter(e => e.event === 'page_committed').length, dataPages || 1)
    assert.equal(f.events.filter(e => e.event === 'day_end_confirmed').length, Number(count > 0))
  })
}

for (const finalTotal of [0, 102]) {
  test(`单日 102 条按 50、50、2、0 结束，空页总数为 ${finalTotal} 时不请求第 5 页`, async t => {
    const records = Array.from({ length: 102 }, (_, i) => post(i + 1))
    const f = await fixture(t, page => ({
      total: page === 4 ? finalTotal : 102,
      list: records.slice((page - 1) * 50, page * 50),
    }))
    const { range, day } = await f.scan()
    assert.deepEqual(f.pages, [1, 2, 3, 4])
    assert.deepEqual(f.events.filter(e => e.event === 'page_committed').map(e => e.received), [50, 50, 2])
    assert.deepEqual(f.events.filter(e => e.event === 'day_end_confirmed').map(e => e.page), [4])
    assert.partialDeepStrictEqual(range, { state: 'verified', pages: 3, totalPages: 3, expected: 102, observed: 102 })
    assert.equal(day.localCount, 102)
  })
}

test('接口只报 450 条但实际有 500 条，额外的第 10 页也入库并保留总数差异', async t => {
  const records = Array.from({ length: 500 }, (_, i) => post(i + 1))
  const f = await fixture(t, page => ({ total: 450, list: records.slice((page - 1) * 50, page * 50) }))
  const result = await f.scan()
  assert.equal(f.pages.at(-1), 11)
  assert.partialDeepStrictEqual(result.range, { pages: 10, totalPages: 10, expected: 450, observed: 500, state: 'mismatch' })
  assert.equal(result.day.localCount, 500)
})

test('首页低估很多但总数随后稳定，单日有数据时仍会查到空页', async t => {
  const records = Array.from({ length: 800 }, (_, i) => post(i + 1))
  const f = await fixture(t, page => ({ total: page === 1 ? 50 : 800, list: records.slice((page - 1) * 50, page * 50) }))
  const result = await f.scan()
  assert.equal(f.pages.at(-1), 17)
  assert.partialDeepStrictEqual(result.range, { pages: 16, totalPages: 16, expected: 800, observed: 800, state: 'verified' })
})

test('确认末页时总数增加，日历和时段显示相同的最高总数', async t => {
  const f = await fixture(t, page => ({ total: page, list: page === 1 ? [post(1)] : [] }))
  const result = await f.scan()
  assert.deepEqual(f.pages, [1, 2])
  assert.partialDeepStrictEqual(result.range, { pages: 1, expected: 2, observed: 1, state: 'mismatch' })
  assert.partialDeepStrictEqual(result.day, { expected: 2, observed: 1, status: 'mismatch' })
})

test('预计范围中的空页不截断后续列表，单纯的差额不能认定为隐藏', async t => {
  const f = await fixture(t, page => ({ total: 101, list: page === 1 || page === 3 ? [post(page)] : [] }))
  const result = await f.scan()
  assert.deepEqual(f.pages, [1, 2, 3, 4])
  assert.partialDeepStrictEqual(result.day, { status: 'limited', localCount: 2 })
  assert.match(result.day.issue, /差 99 条.*原因不明/)
  assert.doesNotMatch(result.day.issue, /无查看权限/)
})

test('权限占位页继续翻页，跨任务续抓只计仍无权限的不同 ID', async t => {
  const lists = [[restricted(1), restricted(2)], [restricted(2), restricted(3)], [post(1), post(4)], [restricted(4)], []]
  const f = await fixture(t, page => ({ total: 5, list: lists[page - 1] }))
  const first = await f.scan('first', () => f.pages.length === 2)
  assert.partialDeepStrictEqual(first.range, { pages: 2, state: 'pending' })
  const result = await f.scan('second')
  assert.deepEqual(f.pages, [1, 2, 3, 4, 5])
  assert.partialDeepStrictEqual(result.day, { status: 'limited', observed: 2, localCount: 2 })
  assert.match(result.range.issue, /差 3 条.*2 条无查看权限.*其余 1 条原因不明/)
  assert.deepEqual(f.events.filter(e => e.skippedPostIds).map(e => e.skippedPostIds), [['1', '2'], ['2', '3'], ['4']])
  assert.equal(f.events.some(e => e.event === 'list_item_failed'), false)
})

test('连续两页只有不同的坏记录也要继续，后续微博仍保存', async t => {
  const lists = [[post(1)], [{ idstr: '2' }], [{ idstr: '3' }], [post(4)], []]
  const f = await fixture(t, page => ({ total: 4, list: lists[page - 1] }))
  const result = await f.scan()
  assert.deepEqual(f.pages, [1, 2, 3, 4, 5])
  assert.partialDeepStrictEqual(result.day, { status: 'mismatch', localCount: 2 })
  assert.match(result.range.issue, /2 条微博抓取失败/)
})

test('接口循环返回末页时停止，不能误报核对通过', async t => {
  const f = await fixture(t, () => ({ total: 1, list: [post(1)] }))
  const result = await f.scan()
  assert.deepEqual(f.pages, [1, 2, 3])
  assert.partialDeepStrictEqual(result.range, { state: 'mismatch', observed: 1 })
  assert.match(result.range.issue, /连续 2 页.*尚未确认末页/)
})
