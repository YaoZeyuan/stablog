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

test('开发工作台就绪事件同时显示源码加载、初始化和总耗时', () => {
  const list = container()
  renderLogEvents(list, events({ time, event: 'dev_ready', loadMs: 345, initMs: 123, durationMs: 468 }), false)
  assert.match(summary(list.children[0]), /开发工作台已就绪.*源码加载 345 ms.*工作台初始化 123 ms.*468 ms/)
})

test('时段已自动拆分时，日志展示补查粒度、原因和段数', () => {
  for (const [unit, title] of [['week', '按周补查'], ['day', '按天补查']]) {
    const list = container()
    renderLogEvents(list, events({ ...saved, recovery: { unit, count: 4, reason: '第 2 页存在重复的微博 ID' } }), false)
    const text = summary(list.children[0])
    assert.ok(text.includes(title))
    assert.match(text, /第 2 页存在重复的微博 ID.*拆为 4 个时段/)
    assert.doesNotMatch(text, /时段抓取异常/)
  }
})

test('复用文章时普通日志标明文章与来源微博', () => {
  const list = container()
  renderLogEvents(list, events({ time, event: 'article_reused', postId: '123', resourceId: '456', sourcePostId: '789' }), false)
  assert.match(summary(list.children[0]), /复用本地文章.*微博 123 · 文章 456 · 来自微博 789/)
})

test('文章权限提示可在普通日志中查看，不进入异常筛选', () => {
  const list = container()
  const log = events({ time, event: 'article_unavailable', postId: '123', code: '110133', message: '抱歉，你没有这篇文章的查看权限' })
  renderLogEvents(list, log, false)
  assert.equal(list.children[0].dataset.level, 'info')
  assert.match(summary(list.children[0]), /文章不可见，保留微博正文.*没有这篇文章的查看权限/)
  renderLogEvents(list, log, true)
  assert.equal(list.children[0].textContent, '当前日志中没有异常记录')
})

test('长文无权限在普通日志展示 HTTP 400，异常筛选仍保留真实错误', () => {
  const list = container()
  const denied = { ...response, url: 'https://weibo.com/ajax/statuses/longtext?id=ABC',
    httpStatus: 400, result: { ok: 0, message: '暂无查看权限' }, outcome: 'unavailable' }
  const log = events(denied, { time, event: 'longtext_unavailable', postId: '123', resourceId: 'ABC' })
  renderLogEvents(list, log, false)
  assert.deepEqual(list.children.map(item => item.dataset.level), ['info', 'info'])
  assert.match(summary(list.children[0]), /全文不可见，保留列表正文/)
  assert.match(summary(list.children[1]), /暂无查看权限.*HTTP 400/)
  renderLogEvents(list, log, true)
  assert.equal(list.children[0].textContent, '当前日志中没有异常记录')

  renderLogEvents(list, events(denied, { ...denied, outcome: undefined },
    { ...denied, error: { message: '请求失败' } }, { ...denied, responseWriteError: '响应保存失败' }), true)
  assert.deepEqual(list.children.map(item => item.dataset.level), ['error', 'error', 'error'])
  assert.match(summary(list.children[0]), /响应保存失败/)
  assert.match(summary(list.children[1]), /请求失败/)
})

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
  assert.match(latest.children[0].children[0].title, /16:37:42$/)
  assert.match(summary(api), /searchProfile · UID 123 · 2024-02-29 · 第 2 页 HTTP 200 · 32 ms/)
  assert.equal(api.children[2].children[1].textContent, JSON.stringify(response))
  assert.equal(previous.children[1].textContent, old)
})

test('日志区分翻页时的数量变化和结算后的异常时段，说明恢复入口', () => {
  const list = container()
  renderLogEvents(list, events(
    { ...saved, total: 537, initialExpected: 544, expected: 544, observed: 99, received: 50, pageCount: 11 },
    { time, event: 'needs_rescan', problem: { account_uid: '42', issue: '列表缺失', problem_count: 3 } },
  ), false)
  const [result, page] = list.children
  assert.match(summary(result), /部分时段抓取异常.*UID 42.*任务中心.*重新抓取异常时段.*共 3 个异常时段/)
  assert.equal(page.dataset.level, 'success')
  assert.match(summary(page), /首页显示 544 条.*本段去重后 99 条.*继续抓取至第 11 页/)
})

test('异常日志区分等待重试和重试耗尽，列出具体页码、次数和原因', () => {
  const list = container()
  const page = { time, uid: '123', startDate: '2021-01-01', endDate: '2021-01-31', page: 6, maxRetries: 3 }
  renderLogEvents(list, events(
    { ...page, event: 'page_retry_scheduled', retry: 1, delayMs: 10000, httpStatus: 500, message: '微博暂时无法访问' },
    { ...page, event: 'page_retry_exhausted', retry: 3, message: '请求超时' },
  ), true)
  const [exhausted, scheduled] = list.children
  assert.equal(scheduled.dataset.level, 'warning')
  assert.match(summary(scheduled), /列表等待重试.*UID 123 · 2021-01-01 至 2021-01-31 · 第 6 页.*10 秒后自动重试（1 \/ 3）.*微博暂时无法访问.*HTTP 500/)
  assert.equal(exhausted.dataset.level, 'error')
  assert.match(summary(exhausted), /列表重试失败.*第 6 页.*已自动重试 3 次.*请求超时/)
  assert.doesNotMatch(summary(exhausted), /秒后/)
})

test('权限占位仅作说明，单条异常显示失败项的原始位置和 ID', () => {
  const list = container()
  const log = events(
    { ...saved, skippedPostIds: ['123'] },
    { time, jobId: 'service', event: 'list_item_failed', page: 4,
      failedItems: [{ index: 42, postId: '456', field: 'data.list.42.user', issue: '缺少作者' }],
      message: '1 条微博抓取失败，已跳过，继续处理其余记录' })
  renderLogEvents(list, log, false)
  assert.match(summary(list.children[1]), /无查看权限，已跳过 1 条/)
  renderLogEvents(list, log, true)
  assert.equal(list.children.length, 1)
  assert.match(summary(list.children[0]), /微博抓取失败.*第 4 页.*已跳过/)
  assert.match(text(list.children[0]), /第 43 条.*456.*data.list.42.user.*缺少作者/)
})

test('服务日志区分档案准备、传输结束和用户取消', () => {
  const list = container()
  const log = events(
    { time, event: 'archive_export_ready', uid: '123', total: 23597 },
    { time, event: 'archive_export_progress', uid: '123', total: 23597, processed: 1000 },
    { time, event: 'archive_export_completed', uid: '123', total: 23597, processed: 23597, bytes: 500287164, durationMs: 8550 },
    { time, event: 'archive_export_cancelled', uid: '456' })
  renderLogEvents(list, log, false)
  assert.match(summary(list.children[3]), /已确定导出范围.*23597 条/)
  assert.match(summary(list.children[2]), /已读取 1000 \/ 23597 条/)
  assert.match(summary(list.children[1]), /JSON 传输完成.*23597 \/ 23597 条.*8550 ms/)
  assert.doesNotMatch(summary(list.children[1]), /MB/)
  assert.match(summary(list.children[0]), /JSON 传输取消/)
})

test('运行日志标出首批已覆盖的日期', () => {
  const list = container()
  renderLogEvents(list, events({ ...saved, page: 1, startDate: '2024-01-01', endDate: '2024-12-31',
    coveredStartDate: '2024-11-01', coveredEndDate: '2024-12-31' }), false)
  assert.match(summary(list.children[0]), /首批已覆盖 2024-11-01 至 2024-12-31/)
})

test('日志能区分抓取阶段、抓取结束等待导出以及实际开始导出', () => {
  const list = container()
  renderLogEvents(list, events(
    { time, event: 'job_started', phase: 'fetch' },
    { time, event: 'html_queued' },
    { time, event: 'job_started', phase: 'html' },
    { time, event: 'html_started' },
  ), false)
  const [started, exporting, queued, fetching] = list.children
  assert.match(summary(fetching), /抓取阶段/)
  assert.equal(queued.dataset.level, 'info')
  assert.match(summary(queued), /等待导出.*抓取已结束/)
  assert.match(summary(exporting), /导出阶段/)
  assert.match(summary(started), /开始导出/)
})

test('删除任务的日志事件显示中文说明', () => {
  const list = container()
  renderLogEvents(list, events({ time, event: 'job_deleted' }), false)
  assert.match(summary(list.children[0]), /任务已删除/)
})

const first = '11111111-1111-4111-8111-111111111111'
const second = '22222222-2222-4222-8222-222222222222'
const filename = '33333333-3333-4333-8333-333333333333.txt'
const request = {
  time, event: 'request', jobId: first, requestId: 'req1', method: 'GET', url: endpoint,
  headers: { Accept: 'application/json', cookie: 'private', authorization: 'private' },
}
const failure = {
  time, jobId: first, event: 'job_failed', responseFile: filename,
  error: { field: 'data.list.0.idstr', endpoint: '/ajax/statuses/searchProfile', httpStatus: 200 },
}

function text(node) {
  return [node.textContent, ...node.children.map(text)].filter(Boolean).join(' ')
}

function buttons(details) {
  return details.children.find(el => el.className === 'job-actions')?.children.filter(el => el.tag === 'button') ?? []
}

test('older failures use only the nearest compatible response in this job even in the issues filter', () => {
  const list = container()
  const logs = events(request, { ...response, jobId: first, requestId: 'req1' },
    { ...response, jobId: second, requestId: 'req1', url: endpoint.replace('123', '999') }, failure)
  renderLogEvents(list, logs, true)
  assert.equal(list.children.length, 1)
  const row = list.children[0]
  const details = row.children[1]
  assert.match(summary(row), /UID 123 · 2024-02-29 · 第 2 页 · data.list.0.idstr/)
  assert.match(text(details), /GET https:\/\/weibo.com\/ajax\/statuses\/searchProfile/)
  assert.match(text(details), /上一条响应/)
  assert.match(text(details), /请求参数 .*uid 123 .*page 2 .*00:00:00 .*23:59:59/)
  assert.doesNotMatch(text(details), /北京时间/)
  assert.match(text(details), /返回摘要 HTTP 状态码 200 耗时 32 ms/)
  assert.match(text(details), /异常字段 data.list.0.idstr/)
  assert.doesNotMatch(text(details), /999/)
  const [view, copy] = buttons(details)
  assert.deepEqual(view.dataset, { jobId: first, responseFile: filename })
  assert.equal(copy.textContent, '复制排障信息')
  const report = JSON.parse(copy.dataset.report)
  assert.equal(report.inferredFromPreviousResponse, true)
  assert.equal(report.query.page, '2')
  assert.equal(report.requestId, 'req1')
  assert.equal(report.requestedAt, time)
  assert.equal(report.method, 'GET')
  assert.deepEqual(report.headers, { Accept: 'application/json' })
  assert.equal(row.children[2].children[1].textContent, JSON.stringify(failure))
  row.open = true
  renderLogEvents(list, logs + events(saved), false)
  assert.equal(list.children[1], row)
  assert.equal(row.open, true)
  renderLogEvents(list, logs, false, second)
  assert.equal(list.children.length, 1)
  assert.match(summary(list.children[0]), /UID 999/)
})

test('historical evidence is scoped to the original response and included in the copied report', () => {
  const list = container()
  const saved = { error: { fieldValue: '-1', recordId: '9007199254740993' }, result: { total: 420, listCount: 50 } }
  renderLogEvents(list, events({ ...response, jobId: first }, failure), true, first, { [first + '/' + filename]: saved })
  assert.match(summary(list.children[0]), /data.list.0.idstr = "-1"/)
  const report = JSON.parse(buttons(list.children[0].children[1])[1].dataset.report)
  assert.deepEqual(report.result, saved.result)
  assert.equal(report.error.recordId, saved.error.recordId)
})

test('an interrupted chain or a different endpoint does not associate a legacy failure', () => {
  const list = container()
  for (const extra of [
    { ...response, jobId: first, url: 'https://weibo.com/other' },
    { ...response, jobId: first, httpStatus: 500 },
    { ...saved, jobId: first },
    { ...request, requestId: 'new' },
  ]) {
    renderLogEvents(list, events({ ...response, jobId: first }, extra, failure), true)
    assert.doesNotMatch(text(list.children[0].children[1]), /账号 · uid|上一条响应/)
  }
  renderLogEvents(list, events({ ...response, jobId: second }, failure), true)
  assert.doesNotMatch(text(list.children[0].children[1]), /账号 · uid|上一条响应/)
  renderLogEvents(list, events({ ...failure, responseFile: '../' + filename }), true)
  assert.equal(buttons(list.children[0].children[1]).length, 0)
})

test('request IDs restore the correct detailed result, repeated params, environment and failure values', () => {
  const list = container()
  const unsafe = '<img src=x onerror=alert(1)>'
  const result = { ok: 0, message: unsafe, format: 'json', bytes: 83, total: 53, listCount: 3 }
  const error = { ...failure.error, issue: 'expected a string', fieldValue: null, recordId: '12345678999999999999' }
  const environment = { version: '4', platform: 'win32' }
  renderLogEvents(list, events(
    { ...request, query: { page: '6', type: ['a', 'b'], other: unsafe } },
    { ...response, jobId: first, requestId: 'req1', result },
    { ...response, jobId: first, requestId: 'req2', url: 'https://weibo.com/other' },
    { ...failure, requestId: 'req1', error, environment },
  ), true)
  assert.equal(list.children.length, 2)
  assert.match(summary(list.children[0]), /第 6 页 · data.list.0.idstr = null/)
  const details = list.children[0].children[1]
  assert.match(text(details), /type a type b/)
  assert.match(text(details), /expected a string/)
  assert.match(text(details), /记录 ID 12345678999999999999/)
  assert.ok(text(details).includes(unsafe))
  assert.match(summary(list.children[1]), /本页 3 条，共 53 条/)
  const report = JSON.parse(buttons(details)[1].dataset.report)
  assert.equal(report.url, endpoint)
  assert.deepEqual(report.environment, environment)
  assert.deepEqual(report.result, result)
  assert.deepEqual(report.error, error)
  assert.deepEqual(report.query.type, ['a', 'b'])
  assert.equal(report.query.page, '6')
  assert.equal(report.inferredFromPreviousResponse, undefined)
})

test('a request failure with no response can still be copied independently of developer mode', () => {
  const list = container()
  renderLogEvents(list, events({ ...request, event: 'request_failed', error: { reason: 'timeout' } }), true)
  const controls = buttons(list.children[0].children[1])
  assert.equal(controls.length, 1)
  assert.equal(controls[0].textContent, '复制排障信息')
  assert.equal(controls[0].dataset.responseFile, '')
  assert.equal(JSON.parse(controls[0].dataset.report).error.reason, 'timeout')
  renderLogEvents(list, events({ event: 'job_failed', error: { endpoint: '/ajax/statuses/searchProfile', reason: 'network' } }), true, first)
  const scopedCopy = buttons(list.children[0].children[1])[0]
  assert.equal(scopedCopy.dataset.jobId, first)
  assert.equal(JSON.parse(scopedCopy.dataset.report).error.reason, 'network')
})

test('non-JSON responses show the original excerpt as inert text in the result block', () => {
  const list = container()
  const preview = '<html><img src="https://bad.invalid/">请求超时</html>'
  renderLogEvents(list, events({ ...response, result: { format: 'text', preview } }), false)
  assert.ok(text(list.children[0].children[1]).includes('返回片段 · preview ' + preview))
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
