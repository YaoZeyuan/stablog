import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Script, createContext } from 'node:vm'

async function loadForm() {
  const app = await readFile(new URL('../../dist/workbench/web/app.js', import.meta.url), 'utf8')
  const fields = new Map()
  function field(id) {
    if (!fields.has(id)) fields.set(id, { dataset: {}, addEventListener() {}, querySelectorAll: () => [] })
    return fields.get(id)
  }
  const start = field('fetch-start')
  const end = field('fetch-end')
  start.min = '2009-09-01'
  field('targets').value = '123'
  const browser = createContext({
    Headers, AbortController, AbortSignal, URL,
    window: { addEventListener() {} },
    location: { hash: '' },
    document: { getElementById: field, querySelectorAll: () => [] },
    Date: class extends Date {
      static now() { return Date.parse('2024-02-29T16:00:00Z') }
    },
    FormData: class extends Map {
      constructor() {
        super([
          ['targets', field('targets').value],
          ['fetchStartDate', start.value], ['fetchEndDate', end.value],
          ['outputFrom', '2024-02-29'], ['outputTo', '2024-02-29'],
        ])
        if (field('verify-daily').checked) this.set('verifyDaily', 'on')
        if (field('only-retry').checked) this.set('onlyRetry', 'on')
        if (field('offline').checked) this.set('offline', 'on')
      }
    },
  })
  new Script(app).runInContext(browser)
  return { browser, start, end, field }
}

test('workbench presets include today in Beijing and keep the HTML date filter independent', async () => {
  const { browser, start, end } = await loadForm()
  assert.equal(start.value, start.min)
  assert.equal(end.value, '2024-03-01')
  assert.equal(start.max, '2024-03-01')
  assert.equal(end.max, '2024-03-01')
  browser.updateDateRange('year')
  assert.equal(start.value, '2024-01-01')
  browser.updateDateRange('month')
  assert.equal(start.value, '2024-02-01')
  browser.updateDateRange('week')
  assert.equal(end.min, '2024-02-24')
  const config = browser.taskConfig()
  assert.equal(config.fetchStartDate, '2024-02-24')
  assert.equal(config.fetchEndDate, '2024-03-01')
  assert.equal(config.outputStartAtMs, Date.parse('2024-02-28T16:00:00Z'))
  assert.equal(config.outputEndAtMs, Date.parse('2024-02-29T15:59:59.999Z'))
})

test('daily verification is opt-in, excluded from retry and offline tasks, and enabled by a daily shortcut', async () => {
  const { browser, start, field } = await loadForm()
  assert.equal(browser.taskConfig().verifyDaily, false)
  field('verify-daily').checked = true
  assert.equal(browser.taskConfig().verifyDaily, true)
  for (const option of ['only-retry', 'offline']) {
    field(option).checked = true
    browser.updateFormOptions()
    assert.equal(field('daily-option').hidden, true)
    assert.equal(browser.taskConfig().verifyDaily, false)
    field(option).checked = false
  }

  field('daily-dialog').close = () => {}
  field('notice').scrollIntoView = () => {}
  start.focus = () => {}
  field('offline').checked = field('only-retry').checked = true
  field('verify-daily').checked = false
  browser.fillDay('456', '2024-02-29')
  const config = browser.taskConfig()
  assert.equal(config.configList[0].uid, '456')
  assert.equal(config.fetchStartDate, '2024-02-29')
  assert.equal(config.fetchEndDate, config.fetchStartDate)
  assert.equal(config.isSkipFetch, false)
  assert.equal(config.onlyRetry, false)
  assert.equal(config.verifyDaily, true)
  assert.equal(field('daily-option').hidden, false)
})

test('task filter keeps recoverable failures and unfinished details under 需处理', async () => {
  const { browser } = await loadForm()
  const group = (status, pendingErrors = 0, isSkipFetch = false) =>
    browser.jobGroup({ status, pendingErrors, config: { isSkipFetch } })
  for (const state of ['waiting_login', 'waiting_network', 'needs_rescan', 'failed']) assert.equal(group(state), 'issue')
  assert.equal(group('complete', 2), 'issue')
  assert.equal(group('complete', 2, true), 'complete')
  assert.equal(group('paused'), 'paused')
  assert.equal(group('running', 2), 'active')
  assert.equal(group('queued'), 'active')
  assert.equal(group('complete'), 'complete')
})

test('archive anchors require a real user gesture and open safely outside the preview', async () => {
  const { browser } = await loadForm()
  const opened = []
  browser.window.parent = browser.window
  browser.window.open = (...args) => opened.push(args)
  browser.navigator = { userActivation: { isActive: true } }
  function click(href, overrides = {}) {
    let prevented = false
    browser.openArchiveLink({
      type: 'click', button: 0, isTrusted: true,
      target: { closest: selector => selector === 'a[href]' && { getAttribute: () => href } },
      preventDefault() { prevented = true }, ...overrides,
    })
    assert.equal(prevented, true)
  }
  const url = 'https://weibo.com/123/AbC?source=local#post'
  for (const link of ['javascript:alert(1)', 'file:///tmp', 'data:text/html,abc', '//example.com', '/api/state', 'https://user@host/', 'http://']) click(link)
  click(url, { isTrusted: false })
  click(url, { type: 'auxclick', button: 2 })
  browser.navigator.userActivation.isActive = false
  click(url)
  assert.deepEqual(opened, [])
  browser.navigator.userActivation.isActive = true
  click(url)
  assert.deepEqual(opened, [[url, '_blank', 'noopener,noreferrer']])
  const forwarded = []
  browser.location.ancestorOrigins = ['http://127.0.0.1:8989']
  browser.window.parent = { postMessage: (data, origin) => forwarded.push([{ ...data }, origin]) }
  click(url, { type: 'auxclick', button: 1 })
  assert.deepEqual(forwarded, [[{ type: 'stablog:open-link', url }, 'http://127.0.0.1:8989']])
  assert.equal(opened.length, 1)
})

test('archive preview becomes interactive before images load without attaching to about:blank', async () => {
  const { browser, field } = await loadForm()
  let tick, frame, resize
  browser.window.requestAnimationFrame = fn => { tick = fn; return 1 }
  browser.window.cancelAnimationFrame = () => { tick = undefined }
  browser.document.createElement = () => ({
    setAttribute() {}, addEventListener(event, fn) { this[event] = fn },
    removeEventListener(event, fn) { if (fn === this[event]) delete this[event] },
  })
  browser.getComputedStyle = () => ({ marginBottom: '0' })
  browser.ResizeObserver = class {
    constructor(fn) { resize = fn }
    observe() {}
    disconnect() {}
  }
  const list = field('archive-list')
  list.replaceChildren = () => {}
  list.append = element => { frame = element; frame.isConnected = true }
  const controller = new AbortController()
  browser.showArchivePreview('<body></body>', '123', controller.signal, '')
  frame.contentDocument = { URL: 'about:blank', readyState: 'complete', body: {} }
  frame.load()
  const listeners = []
  const body = {
    scrollHeight: 480, getBoundingClientRect: () => ({ top: 0, bottom: 480 }),
    addEventListener: name => listeners.push(name), querySelector: () => null,
  }
  frame.contentDocument = { URL: 'about:srcdoc', readyState: 'loading', body }
  tick()
  assert.deepEqual(listeners, [])
  frame.contentDocument.readyState = 'interactive'
  tick()
  assert.equal(frame.height, '480')
  assert.deepEqual(listeners, ['click', 'auxclick'])
  assert.equal(tick, undefined)
  assert.equal(frame.load, undefined)
  body.scrollHeight = 760
  resize()
  assert.equal(frame.height, '760')
  browser.showArchivePreview('<body></body>', '456', controller.signal, '')
  controller.abort()
  tick()
  assert.equal(tick, undefined)
})

test('archive changes only pending cards by ID, retries failed reads and ignores stale pages', async () => {
  const { browser } = await loadForm()
  const target = { uid: '123', stage: 'details', detailsCompleted: 0 }
  const other = { uid: '456', stage: 'details', detailsCompleted: 0 }
  browser.jobs = [{ id: 'example', status: 'running', config: {}, targets: [target, other] }]
  new Script('currentJobs = jobs').runInContext(browser)
  function card(id, missing) {
    return {
      dataset: { postId: id },
      querySelector: () => missing > 0,
      querySelectorAll: () => Array(missing),
      getBoundingClientRect: () => ({ bottom: 200, height: 200 }),
      replaceWith(next) { visible[visible.indexOf(this)] = next },
    }
  }
  const visible = [card('1', 2), card('2', 1), card('3', 0)]
  const original = visible.slice()
  const fresh = [card('3', 0), card('2', 1), card('1', 1)]
  const controller = new AbortController()
  const page = {
    uid: target.uid, progress: browser.detailProgress(target.uid), signal: controller.signal,
    frame: {
      isConnected: true, getBoundingClientRect: () => ({ top: 0 }),
      contentDocument: {
        querySelectorAll: () => visible,
        createElement: () => ({ content: { querySelectorAll: () => fresh } }),
      },
    },
  }
  const calls = []
  browser.fetch = async path => {
    calls.push(path)
    if (calls.length === 1) throw new Error('temporary local read failure')
    return Response.json({ html: 'updated cards' })
  }
  other.detailsCompleted++
  await browser.updateArchiveDetails(page)
  assert.equal(calls.length, 0)
  target.detailsCompleted++
  await browser.updateArchiveDetails(page)
  assert.equal(visible[0], original[0])
  await browser.updateArchiveDetails(page)
  assert.equal(visible[0], fresh[2])
  assert.equal(visible[1], original[1])
  assert.equal(visible[2], original[2])
  await browser.updateArchiveDetails(page)
  assert.deepEqual(calls, Array(2).fill('/api/archives/123/preview?ids=1%2C2'))

  fresh[1] = card('2', 0)
  target.detailsCompleted++
  await browser.updateArchiveDetails(page)
  assert.equal(visible[1], fresh[1])
  const partial = visible[0]
  fresh[2] = card('1', 0)
  target.stage = 'complete'
  const stale = browser.updateArchiveDetails(page)
  controller.abort()
  await stale
  assert.equal(calls.at(-1), '/api/archives/123/preview?ids=1')
  assert.equal(visible[0], partial)
})

function enableMarkup(browser) {
  function element() {
    return {
      dataset: {}, children: [], setAttribute(name, value) { this[name] = value },
      addEventListener(event, handler) { this[event] = handler },
      append(...children) { this.children.push(...children) },
    }
  }
  browser.document.createElement = element
  browser.document.createDocumentFragment = element
}

test('task tables show list differences only after retrieval, keeping incomplete details separate', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const target = {
    uid: '123', stage: 'complete', verifiedRanges: 6, plannedRanges: 6, pagesCommitted: 14,
    reportedPosts: 101, receivedPosts: 99, addedPosts: 2, pendingRanges: 0,
    longText: { completed: 3, total: 4, failed: 1 }, article: { completed: 2, total: 2, failed: 0 },
  }
  const [labels, values] = browser.progressTable(target, false).children.map(group => group.children[0].children)
  assert.deepEqual(labels.map(cell => cell.textContent), ['时段完成', '列表页数', '接口报告', '实际取得', '差额', '新增', '长文完成', '文章完成'])
  assert.deepEqual(values.map(cell => cell.textContent), ['6 / 6', '14', '101', '99', '2', '2', '3 / 4', '2 / 2'])
  assert.equal(values[6].children[0].textContent, '失败 1')
  const running = { ...target, stage: 'fetch', planning: true, rangeStart: '2024-01-01', rangeEnd: '2024-02-29' }
  const planning = browser.jobProgress(running, { targets: [running], status: 'running', config: {} })
  assert.match(planning.children[1].textContent, /正在规划日期范围/)
  assert.equal(planning.children[0].children[1].children[0].children[4].textContent, '—')
  assert.equal(browser.progressTable(target, true).children[0].children[0].children.length, 2)

  const config = { ...browser.taskConfig(), verifyDaily: true }
  const job = { id: 'example', status: 'complete', targets: [target], artifacts: [], config, pendingErrors: 1 }
  let retry
  browser.createBackup = async options => { retry = options }
  const card = browser.jobItem(job)
  assert.equal(card.dataset.group, 'issue')
  assert.equal(card.children.at(-1).children[0].textContent, '任务明细')
  card.children.at(-1).children.find(button => button.textContent === '只补抓详情').click()
  assert.deepEqual({ ...retry }, { ...config, onlyRetry: true, verifyDaily: false, isSkipFetch: false })
  assert.equal(config.onlyRetry, false)
  const resolved = browser.jobItem({ ...job, pendingErrors: 0 })
  assert.equal(resolved.dataset.group, 'complete')
  assert.equal(resolved.children.at(-1).children.some(button => button.textContent === '只补抓详情'), false)
})

test('range rows nest probes above their children and distinguish limited results from errors', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const range = { startDate: '2024-02-01', endDate: '2024-02-29', pages: 1, totalPages: 3, expected: 45, observed: 20 }
  const task = { jobId: 'backup', uid: '123', status: 'needs_rescan', expanded: new Map(), focusDate: '2024-02-20', ranges: [
    { ...range, id: 2, parentId: 1, kind: 'month', state: 'split' },
    { ...range, id: 3, parentId: 2, kind: 'segment', state: 'limited', pages: 3, issue: '本时段有差额' },
    { ...range, id: 1, parentId: null, kind: 'year', state: 'mismatch', startDate: '2024-01-01' },
    { ...range, id: 4, parentId: 1, kind: 'month', state: 'verified', startDate: '2024-01-01', endDate: '2024-01-31' },
  ] }
  const rows = browser.rangeEntries(task).children
  assert.deepEqual(rows.slice(0, 3).map(row => row.dataset.depth), ['0', '1', '2'])
  assert.equal(rows[0].children[0].children[0].textContent, '年探测')
  assert.equal(rows[0].children.at(-1).children.length, 0)
  assert.equal(rows[1].children[1].textContent, '1')
  assert.deepEqual(rows[2].children.slice(1, 5).map(cell => cell.textContent), ['3 / 3', '45', '20', '有差额'])
  assert.equal(rows[2].children.at(-1).children[0].textContent, '补查此段')
  assert.equal(rows[3].children[0].className, 'daily-difference')
  assert.equal(rows[4].dataset.key, '4')
  task.expanded.set(2, false)
  assert.deepEqual(browser.rangeEntries(task).children.map(row => row.dataset.key), ['1', '2', '4'])
  task.expanded.set(1, false)
  assert.equal(browser.rangeEntries(task).children.length, 1)
  const daily = browser.dailyEntries('123', [
    { date: '2024-02-01', status: 'limited', localCount: 6, observed: 3, expected: 5 },
    { date: '2024-02-02', status: 'grouped_limited', localCount: 6, observed: 3, expected: null },
  ]).children
  assert.deepEqual(daily.map(row => row.children.at(-1).textContent), ['单日有差额', '整段有差额'])
})

test('detail polling follows the selected account and keeps the same row focused through tree changes', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const target = { uid: '123', stage: 'fetch', pagesCommitted: 1 }
  const task = { jobId: 'task', uid: target.uid, expanded: new Map([[1, false]]), revision: '', daily: false }
  browser.task = task
  browser.jobs = [{ id: task.jobId, targets: [target], status: 'running' }]
  new Script('details = task; currentJobs = jobs').runInContext(browser)
  field('daily-dialog').open = true
  const scroll = field('daily-scroll')
  scroll.scrollTop = 180
  scroll.getBoundingClientRect = () => ({ top: 0, left: 0 })
  const body = field('range-rows')
  const anchor = { getAttribute: () => '1', getBoundingClientRect: () => ({ top: 40 }) }
  let focused = false
  browser.document.activeElement = { closest: () => anchor }
  browser.document.elementFromPoint = () => browser.document.activeElement
  body.contains = () => true
  body.replaceChildren = rows => { body.rows = rows.children }
  body.querySelector = key => {
    assert.equal(key, 'tr[data-key="1"]')
    return {
      getBoundingClientRect: () => ({ top: 52 }),
      querySelector: () => ({ focus: options => { focused = options.preventScroll } }),
    }
  }
  const calls = []
  const base = { startDate: '2024-01-01', endDate: '2024-02-29', pages: 1, expected: 40, observed: 20 }
  browser.fetch = async path => {
    calls.push(path)
    return Response.json({ ranges: [
      { ...base, id: 1, parentId: null, kind: 'year', state: 'split' },
      { ...base, id: 2, parentId: 1, kind: 'month', state: 'pending' },
    ] })
  }
  await browser.loadDetails()
  assert.equal(focused, true)
  assert.equal(scroll.scrollTop, 192)
  assert.equal(body.rows.length, 1)
  await browser.loadDetails(true)
  assert.deepEqual(calls, ['/api/jobs/task/ranges/123'])
  target.pagesCommitted++
  await browser.loadDetails(true)
  assert.equal(calls.length, 2)
  assert.equal(body.rows.length, 1)
  browser.expandRanges(true)
  assert.equal(body.rows.length, 2)
  assert.equal(body.rows[1].children.at(-1).children.length, 0)
  body.rows[0].children[0].children[0].click()
  assert.equal(body.rows.length, 1)

  const previous = Promise.withResolvers()
  browser.fetch = async () => previous.promise
  const old = browser.loadDetails()
  browser.fetch = async () => Response.json({ ranges: [] })
  await browser.loadDetails()
  previous.resolve(Response.json({ ranges: [base] }))
  await old
  assert.equal(body.rows.length, 0)
})

test('a range retry posts once with no body, preserves the original task and identifies the pending retry', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const range = { id: 7, parentId: null, kind: 'day', state: 'mismatch', startDate: '2024-02-01', endDate: '2024-02-01' }
  const task = { jobId: 'original', uid: '123', status: 'complete', expanded: new Map(), ranges: [range] }
  browser.task = task
  new Script('details = task').runInContext(browser)
  browser.renderRanges = () => {}
  browser.refreshState = async () => {
    new Script('currentJobs = [{ id: "new", status: "queued" }]').runInContext(browser)
  }
  const calls = []
  browser.fetch = async (path, options) => {
    calls.push([path, options.method, options.body])
    return Response.json({ id: 'new' }, { status: 201 })
  }
  await Promise.all([browser.retryRange(task, range), browser.retryRange(task, range)])
  assert.deepEqual(calls, [['/api/jobs/original/ranges/123/7/retry', 'POST', undefined]])
  assert.equal(range.state, 'mismatch')
  assert.equal(range.retryJobId, 'new')
  assert.match(field('retry-message').textContent, /已创建补查任务.*2024-02-01/)
  const button = browser.rangeEntries(task).children[0].children.at(-1).children[0]
  assert.equal(button['aria-disabled'], 'true')
})

test('daily rows distinguish a confirmed zero from a missing daily total and group repeated range errors', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const day = { localCount: 5, observed: 0, expected: null }
  const issue = '时段总数发生变化'
  const rows = browser.dailyEntries('123', [
    { ...day, date: '2024-02-26', status: 'verified', expected: 0 },
    { ...day, date: '2024-02-27', status: 'grouped' },
    { ...day, date: '2024-02-28', status: 'mismatch', issue },
    { ...day, date: '2024-02-29', status: 'mismatch', issue },
  ]).children
  const counts = row => row.children.slice(1).map(cell => cell.textContent)
  assert.deepEqual(counts(rows[0]), ['5', '0', '0', '确认无记录'])
  assert.deepEqual(counts(rows[1]), ['5', '0', '—', '整段通过'])
  assert.equal(rows.length, 5)
  assert.equal(rows[3].children[0].textContent, issue)
})

test('log switching ignores delayed reads and keeps analyses scoped to the selected task', async () => {
  const { browser, field } = await loadForm()
  const scope = field('log-scope')
  const oldLog = Promise.withResolvers()
  const diagnosis = Promise.withResolvers()
  const analysisCalls = []
  browser.fetch = async path => {
    if (path === '/api/log?jobId=old') return oldLog.promise
    if (path.startsWith('/api/diagnostics/')) {
      analysisCalls.push(path)
      return diagnosis.promise
    }
    const id = new URL(path, 'http://localhost').searchParams.get('jobId')
    return Response.json({ developer: true, text: id, analysis: id + ' 分析' })
  }

  scope.value = 'old'
  const previous = browser.selectLog()
  scope.value = 'current'
  await browser.selectLog()
  oldLog.resolve(Response.json({ text: '过期结果' }))
  await previous
  assert.equal(field('log').textContent, 'current')
  const running = browser.requestAnalysis()
  await browser.loadLog()
  assert.equal(field('analyze-log').disabled, true)
  await browser.requestAnalysis()
  assert.deepEqual(analysisCalls, ['/api/diagnostics/current/analyze'])
  scope.value = 'service'
  await browser.selectLog()
  diagnosis.resolve(Response.json({ text: '另一个任务的分析' }))
  await running
  assert.equal(field('analysis-text').textContent, 'service 分析')
  assert.equal(field('analyze-log').disabled, false)
})

test('developer controls require a specific log and offer manual copying without calling the model', async () => {
  const { browser, field } = await loadForm()
  const requests = []
  let enabled = false
  browser.fetch = async (path, options) => {
    requests.push(path)
    if (path === '/api/developer') {
      enabled = JSON.parse(options.body).enabled
      return Response.json({ enabled })
    }
    if (path.endsWith('/report')) return Response.json({ file: 'report.json', prompt: '原始排障提示词' })
    return Response.json({ developer: enabled, text: '本机日志' })
  }
  const scope = field('log-scope')
  scope.value = ''
  await browser.selectLog()
  field('developer-mode').checked = true
  await browser.changeDeveloperMode()
  assert.ok(enabled)
  assert.equal(field('diagnostics').hidden, true)
  scope.value = 'service'
  await browser.selectLog()
  assert.equal(field('diagnostics').hidden, false)
  field('report-prompt').focus = () => {}
  field('report-prompt').select = () => {}
  await browser.copyDiagnosticPrompt()
  assert.equal(field('manual-copy').hidden, false)
  assert.equal(field('report-prompt').value, '原始排障提示词')
  assert.ok(requests.includes('/api/diagnostics/service/report'))
  assert.ok(!requests.some(path => path.endsWith('/analyze')))
  browser.fetch = async () => Response.json({ text: '独立运行', developer: true, dshConnected: false })
  await browser.selectLog()
  assert.equal(field('analyze-log').hidden, true)
  assert.equal(field('diagnostics').hidden, false)
  scope.value = ''
  await browser.selectLog()
  assert.equal(field('manual-copy').hidden, true)
  assert.equal(field('report-prompt').value, '')
})
