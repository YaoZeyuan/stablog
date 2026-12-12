import assert from 'node:assert/strict'
import test from 'node:test'
import { renderLogEvents } from '../../dist/workbench/web/log-events.js'

function container() {
  const document = {
    createElement(tag) {
      return {
        ownerDocument: document, tag, dataset: {}, children: [],
        append(...children) { this.children.push(...children) },
        replaceChildren(...children) { this.children = children },
        set innerHTML(_) { assert.fail('日志内容必须作为纯文本展示') },
      }
    },
  }
  return document.createElement('div')
}

const time = '2024-02-29T08:37:42.380Z'
const start = Date.parse('2024-02-29T00:00:00+08:00') / 1000
const endpoint = `https://weibo.com/ajax/statuses/searchProfile?uid=123&page=2&starttime=${start}&endtime=${start + 86399}`
const response = { time, event: 'response', url: endpoint, httpStatus: 200, durationMs: 32 }
const saved = {
  time, event: 'page_committed', uid: '123', startDate: '2024-02-29', endDate: '2024-02-29',
  page: 2, total: 51, received: 1, added: 0,
}

function events(...lines) {
  return lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\r\n') + '\r\n'
}

function summary(row) {
  return row.children[0].children.map(item => item.textContent).join(' ')
}

test('event list puts the latest record first and keeps all original data available', () => {
  const list = container()
  const old = '旧版日志 <img src=x onerror=alert(1)>'
  renderLogEvents(list, events(old, response, saved), false)
  const [latest, api, previous] = list.children
  assert.equal(latest.tag, 'details')
  assert.equal(latest.dataset.level, 'success')
  assert.match(summary(latest), /列表已保存 UID 123 · 2024-02-29 · 第 2 页 · 本页 1 条，共 51 条 新增 0 条/)
  assert.equal(latest.children[0].children[0].dateTime, time)
  assert.equal(latest.children[0].children[0].textContent, '16:37:42')
  assert.match(summary(api), /searchProfile · UID 123 · 2024-02-29 · 第 2 页 HTTP 200 · 32 ms/)
  assert.equal(api.children[1].textContent, JSON.stringify(response, null, 2))
  assert.equal(previous.children[1].textContent, old)
})

test('only issues includes status failures, schema errors and count mismatches, excluding cancellation', () => {
  const list = container()
  renderLogEvents(list, events(response,
    { ...saved, issue: '实际只有 2 个 ID' },
    { event: 'job_stopped', error: { name: 'AbortError' } },
    { event: 'detail_failed', uid: '123', postId: '456', error: { field: 'data.content', endpoint: '/article/m/aj/detail' } },
    { event: 'html_log', level: 'warn', message: '图片缺失' },
    { ...response, httpStatus: 429 },
    '文件写入失败',
  ), true)
  assert.deepEqual(list.children.map(row => row.dataset.level), ['error', 'error', 'warning', 'error', 'warning'])
  assert.match(summary(list.children[1]), /HTTP 429/)
  assert.match(summary(list.children[3]), /微博 456 · data.content/)
  assert.match(summary(list.children[4]), /实际只有 2 个 ID/)
})

test('refresh and filtering keep the exact expanded row even when records repeat', () => {
  const list = container()
  renderLogEvents(list, events(saved, saved), false)
  const expanded = list.children[1]
  expanded.open = true
  renderLogEvents(list, events(saved, saved, response), true)
  assert.equal(list.children[0].className, 'log-empty')
  assert.match(list.children[0].textContent, /没有异常/)
  renderLogEvents(list, events(saved, saved, response), false)
  assert.equal(list.children[2], expanded)
  assert.equal(list.children[2].open, true)
  assert.notEqual(list.children[1].open, true)
  renderLogEvents(list, '', false)
  assert.equal(list.children[0].textContent, '暂无日志')
})

test('service errors remain visible in the issue filter, deliberate shutdown stays quiet', () => {
  const list = container()
  renderLogEvents(list, events(
    { event: 'child_exit', state: 'stopping', code: 0 },
    { event: 'child_stderr', text: 'Error: unavailable\n at source.ts:20' },
    { event: 'child_exit', state: 'running', code: 1 },
  ), true)
  assert.deepEqual(list.children.map(row => row.dataset.level), ['error', 'warning'])
  assert.match(summary(list.children[0]), /退出码 1/)
  assert.match(summary(list.children[1]), /Error: unavailable/)
  assert.match(list.children[1].children[1].textContent, /source.ts:20/)
})
