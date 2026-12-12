import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { searchResponse } from '../../dist/api/weibo-response.js'

const fixture = JSON.parse(readFileSync(new URL('../fixtures/weibo/search-profile.redacted.json', import.meta.url), 'utf8'))
const post = fixture.data.list[0]

test('旧文章空时长不阻塞整页，原博和转发都保留有效的秒数', () => {
  const durations = ['', null, undefined, ' ', '未知', -1, false, '0', 0, ' 65.5 ', 65]
  const list = durations.map((duration, i) => ({
    ...post, idstr: String(i + 1),
    page_info: { type: 5, object_type: 'article', media_info: { duration, name: '示例文章' } },
    retweeted_status: { ...post, page_info: { type: 'video', media_info: { duration } } },
  }))
  const { data } = searchResponse.parse({ ok: 1, data: { list, total: String(list.length) } })
  assert.deepEqual(data.list.map(item => item.id), list.map(item => item.idstr))
  assert.equal(data.list[0].page_info.type, 'article')
  assert.equal(data.list[0].page_info.media_info.name, '示例文章')
  const expected = [undefined, undefined, undefined, undefined, undefined, undefined, undefined, 0, 0, 65.5, 65]
  assert.deepEqual(data.list.map(item => item.page_info.media_info.duration), expected)
  assert.deepEqual(data.list.map(item => item.retweeted_status.page_info.media_info.duration), expected)
})

test('searchProfile keeps a full page when posts and reposts have a -1 mid placeholder', () => {
  const list = Array.from({ length: 50 }, (_, index) => {
    const idstr = String(9007199254740993n + BigInt(index))
    return { ...post, idstr, mid: idstr, retweeted_status: undefined }
  })
  list[2].mid = '-1'
  list[17].mid = -1
  list[20].mid = 123
  list[23].mid = '456'
  list[49].retweeted_status = { ...post, mid: '-1' }

  const { data } = searchResponse.parse({ ok: 1, data: { list, total: 50 } })
  assert.deepEqual(data.list.map(item => item.id), list.map(item => item.idstr))
  for (const index of [2, 17]) assert.equal(data.list[index].mid, list[index].idstr)
  assert.equal(data.list[20].mid, '123')
  assert.equal(data.list[23].mid, '456')
  assert.equal(data.list[49].retweeted_status.mid, post.idstr)
})

test('searchProfile rejects other malformed mids and requires a valid idstr for placeholders', () => {
  function accepts(fields) {
    return searchResponse.safeParse({ ok: 1, data: { list: [{ ...post, ...fields }], total: 1 } }).success
  }
  for (const mid of [-2, '-2', '-01', ' -1', '-1.0', 1.5, '', 'abc', null, undefined]) {
    assert.equal(accepts({ mid }), false, `mid=${JSON.stringify(mid)}`)
  }
  for (const idstr of ['-1', '', null, undefined]) {
    assert.equal(accepts({ mid: '-1', idstr }), false, `idstr=${JSON.stringify(idstr)}`)
  }
})
