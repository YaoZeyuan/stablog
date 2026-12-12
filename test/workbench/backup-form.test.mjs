import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Script, createContext } from 'node:vm'

async function loadForm() {
  const app = await readFile(new URL('../../dist/workbench/web/app.js', import.meta.url), 'utf8')
  const fields = new Map()
  function field(id) {
    if (!fields.has(id)) fields.set(id, { dataset: {}, addEventListener(event, handler) { this[event] = handler }, querySelectorAll: () => [] })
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
  assert.deepEqual(listeners, ['click', 'auxclick', 'keydown'])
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
      closest() { return null },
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
  assert.deepEqual(labels.map(cell => cell.textContent), ['时段完成', '已读页数', '微博显示', '实际找到', '差额', '新增', '长文完成', '文章完成'])
  assert.deepEqual(values.map(cell => cell.textContent), ['6 / 6', '14', '101', '99', '2', '2', '3 / 4', '2 / 2'])
  assert.equal(values[6].children[0].textContent, '失败 1')
  const running = { ...target, stage: 'fetch', planning: true, rangeStart: '2024-01-01', rangeEnd: '2024-02-29' }
  const planning = browser.jobProgress(running, { targets: [running], status: 'running', config: {} })
  assert.match(planning.children[1].textContent, /正在规划日期范围/)
  assert.equal(planning.children[0].children[1].children[0].children[4].textContent, '—')
  assert.equal(browser.progressTable(target, true).children[0].children[0].children.length, 2)
  const cached = { ...target, reusedRanges: 6, pagesCommitted: 0 }
  const cells = browser.progressTable(cached, false).children[1].children[0].children
  assert.deepEqual(cells.slice(1, 5).map(cell => cell.textContent), ['0', '101', '99', '2'])
  const partial = browser.jobProgress({ ...cached, reportedIncomplete: true }, { targets: [cached], config: {} })
  assert.deepEqual(partial.children[0].children[1].children[0].children.slice(2, 5).map(c => c.textContent), ['—', '99', '—'])
  assert.match(partial.children[1].textContent, /微博未单独提供/)
  assert.equal(partial.children.some(c => c.className === 'count-difference'), false)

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
    { ...range, id: 4, parentId: 1, kind: 'month', state: 'verified', startDate: '2024-01-01', endDate: '2024-01-31',
      reused: true, pages: 0, totalPages: 0, checkedAt: Date.parse('2024-03-03T16:30:00Z') },
  ] }
  const rows = browser.rangeEntries(task).children
  assert.deepEqual(rows.slice(0, 3).map(row => row.dataset.depth), ['0', '1', '2'])
  assert.equal(rows[0].children[0].children[0].textContent, '2024 年')
  assert.equal(rows[0].children[0].children[1].textContent, '1 月 1 日至 2 月 29 日')
  assert.equal(rows[0].children.at(-1).children.length, 0)
  assert.equal(rows[1].children[1].textContent, '已读首批')
  assert.deepEqual(rows[2].children.slice(1, 5).map(cell => cell.textContent), ['已读 3 / 3 页', '45', '20', '有差额'])
  assert.equal(rows[2].children.at(-1).children[0].textContent, '补查此段')
  assert.equal(rows[3].children[0].className, 'daily-difference')
  assert.equal(rows[4].dataset.key, '4')
  assert.equal(rows[4].children[1].textContent, '沿用历史结果')
  assert.equal(rows[4].children[1].children[0].textContent, '2024-03-04 00:30')
  task.expanded.set(2, false)
  assert.deepEqual(browser.rangeEntries(task).children.map(row => row.dataset.key), ['1', '2', '4'])
  task.expanded.set(1, false)
  assert.equal(browser.rangeEntries(task).children.length, 1)
  const interrupted = browser.rangeEntries({ ...task, ranges: [
    { ...range, id: 8, parentId: null, kind: 'month', state: 'pending', failure: '请求超时' },
  ] }).children
  assert.equal(interrupted[0].dataset.status, 'failed')
  assert.equal(interrupted[0].children[4].textContent, '抓取失败')
  assert.equal(interrupted[1].children[0].textContent, '请求超时')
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

test('annual calendar places leap days Monday-first and separates failures, partial totals and unchecked days', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const calendar = field('year-calendar')
  calendar.replaceChildren = fragment => { calendar.months = fragment.children }
  field('daily-year').value = '2024'
  const task = { uid: '123', jobId: 'backup', daily: true }
  const counts = { localCount: 5, observed: 0, expected: null }
  const days = ['verified', 'limited', 'grouped_limited', 'pending', 'mismatch', 'failed', 'grouped'].map((status, i) => ({
    ...counts, date: '2024-02-' + (23 + i), status,
  }))
  days[0].expected = 0
  days[0].reused = true
  days[0].checkedAt = Date.parse('2025-05-30T18:00:00Z')
  days[5].issue = '长文补全失败 1 条'
  browser.renderCalendar(task, days)
  assert.equal(calendar.months.length, 12)
  const february = calendar.months[1].children[1].children
  assert.deepEqual(february.slice(0, 7).map(item => item.textContent), [...'一二三四五六日'])
  assert.equal(february[10].textContent, '1')
  assert.equal(february[10].className, 'outside')
  assert.equal(february.at(-1).dataset.date, '2024-02-29')
  assert.equal(task.buttons.size, 7)
  assert.equal(field('days-done').textContent, '4 天')
  assert.equal(field('days-pending').textContent, '1 天')
  assert.equal(field('days-failed').textContent, '2 天')
  assert.equal(task.selectedDate, '2024-02-27')
  assert.equal(field('day-detail').dataset.state, 'failed')
  assert.deepEqual([...task.buttons.values()].map(btn => btn.dataset.state),
    ['done', 'done', 'done', 'pending', 'failed', 'failed', 'done'])
  const original = task.buttons.get('2024-02-28')
  assert.match(original.title, /长文补全失败/)
  browser.selectDay(task, '2024-02-28')
  assert.equal(field('day-issue').textContent, days[5].issue)
  days[5].status = 'verified'
  days[5].issue = ''
  browser.renderCalendar(task, days)
  assert.equal(task.buttons.get('2024-02-28'), original)
  assert.equal(task.selectedDate, '2024-02-28')
  assert.equal(original.tabIndex, 0)
  assert.equal(field('day-issue').hidden, true)
  assert.equal(field('days-done').textContent, '5 天')
  browser.selectDay(task, '2024-02-23')
  assert.match(field('day-counts').textContent, /微博显示 0 条/)
  assert.match(field('day-source').textContent, /沿用历史结果.*2025-05-31 02:00/)
  browser.selectDay(task, '2024-02-24')
  assert.doesNotMatch(field('day-counts').textContent, /微博显示/)
})

test('year requests ignore late results, preserve keyboard selection and reflect failed detail downloads', async () => {
  const { browser, field, start } = await loadForm()
  enableMarkup(browser)
  const calendar = field('year-calendar')
  calendar.replaceChildren = () => {}
  field('daily-dialog').open = true
  field('daily-dialog').close = () => { field('daily-dialog').open = false }
  field('notice').scrollIntoView = () => {}
  start.focus = () => {}
  const year = field('daily-year')
  const task = { jobId: 'demo', uid: '456', daily: true }
  const target = { uid: task.uid, stage: 'details', pagesCommitted: 1, longText: { failed: 0 } }
  browser.jobs = [{ id: task.jobId, status: 'running', targets: [target] }]
  browser.task = task
  new Script('details = task; currentJobs = jobs').runInContext(browser)
  const old = Promise.withResolvers()
  const paths = []
  browser.fetch = async url => {
    paths.push(url)
    if (url.endsWith('=2023')) return old.promise
    const count = { localCount: 6, observed: 3, expected: null, status: 'grouped' }
    return Response.json({ days: [
      { ...count, date: '2024-02-29' },
      { ...count, date: '2024-03-01', status: target.longText.failed ? 'failed' : 'grouped' },
    ] })
  }
  year.value = '2023'
  const previous = browser.loadDetails()
  year.value = '2024'
  await browser.loadDetails()
  old.resolve(Response.json({ days: [] }))
  await previous
  assert.deepEqual(paths, ['/api/jobs/demo/daily/456?year=2023', '/api/jobs/demo/daily/456?year=2024'])
  const date = task.buttons.get('2024-03-01')
  date.focus = () => calendar.focusin({ target: date })
  calendar.keydown({ key: 'ArrowRight', target: task.buttons.get('2024-02-29'), preventDefault() {} })
  assert.equal(task.selectedDate, '2024-03-01')
  await browser.loadDetails(true)
  assert.equal(paths.length, 2)
  target.longText.failed++
  await browser.loadDetails(true)
  assert.equal(paths.length, 3)
  assert.equal(date.dataset.state, 'failed')
  assert.equal(task.selectedDate, date.dataset.date)
  field('fill-day').click()
  assert.equal(browser.taskConfig().configList[0].uid, '456')
  assert.equal(browser.taskConfig().fetchStartDate, '2024-03-01')
  assert.equal(browser.taskConfig().verifyDaily, true)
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

const responseJob = '11111111-1111-4111-8111-111111111111'
const responseName = '22222222-2222-4222-8222-222222222222.txt'

async function responseViewer() {
  const { browser, field } = await loadForm()
  const dialog = field('response-dialog')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  const body = field('response-body')
  body.focus = () => {}
  body.select = () => { body.selected = true }
  const scope = field('log-scope')
  scope.value = responseJob
  const copied = []
  browser.navigator = { clipboard: { writeText: async text => copied.push(text) } }
  return { browser, field, body, dialog, scope, copied }
}

test('opening the raw reply is scoped, authenticated and preserves large IDs, duplicate keys and untrusted text', async () => {
  const { browser, field, body, dialog, copied } = await responseViewer()
  const raw = '{"id":12345678999999999999,"id":2,"t":"</textarea><img src=x>","list":[1.00e-8,"a, b",{}]}\r\n'
  const requests = []
  browser.fetch = async (path, options) => {
    requests.push(path)
    assert.ok(options.headers.has('x-stablog-session'))
    assert.equal(options.redirect, 'error')
    return new Response(raw)
  }
  await browser.viewResponse('service', responseName)
  await browser.viewResponse(responseJob, '../' + responseName)
  await browser.viewResponse(responseJob, 'events.jsonl')
  assert.deepEqual(requests, [])
  await browser.viewResponse(responseJob, responseName)
  assert.deepEqual(requests, [`/api/diagnostics/${responseJob}/responses/${responseName}`])
  assert.equal(dialog.open, true)
  assert.equal(body.value, raw)
  assert.equal(field('format-response').hidden, false)
  field('format-response').click()
  assert.match(body.value, /\n  "id": 12345678999999999999,\n  "id": 2/)
  assert.match(body.value, /1\.00e-8,\n    "a, b"/)
  await browser.copyResponseText()
  assert.deepEqual(copied, [raw])
  browser.navigator = {}
  await browser.copyResponseText()
  assert.equal(body.value, raw)
  assert.equal(body.selected, true)
  assert.match(field('response-status').textContent, /手动复制/)
})

test('single-event reports include the complete unchanged raw reply, support manual copy and work without a body', async () => {
  const { browser, field, body, copied } = await responseViewer()
  const raw = '{"uid":12345678999999999999}\r\n'
  const context = { query: { uid: '123' }, error: { field: 'data.list' }, environment: { platform: 'win32' } }
  let requests = 0
  browser.fetch = async () => { requests++; return new Response(raw) }
  await browser.viewResponse(responseJob, responseName, JSON.stringify(context))
  assert.deepEqual(JSON.parse(copied[0]), { ...context, rawBody: raw })
  assert.match(field('response-status').textContent, /已复制排障信息.*微博正文/)
  assert.equal(field('format-response').hidden, true)
  browser.navigator = {}
  await browser.viewResponse(responseJob, '', JSON.stringify(context))
  assert.equal(requests, 1)
  assert.equal(body.selected, true)
  assert.deepEqual(JSON.parse(body.value), { ...context, rawBody: null })
  assert.match(field('response-status').textContent, /已选中排障信息/)
})

test('late response reads cannot overwrite another scope or copy anything after the dialog closes', async () => {
  const { browser, field, body, dialog, scope, copied } = await responseViewer()
  const previous = Promise.withResolvers()
  browser.fetch = async path => path.startsWith('/api/log') ? Response.json({ text: 'service' }) : previous.promise
  const loading = browser.viewResponse(responseJob, responseName, '{}')
  scope.value = 'service'
  await browser.selectLog()
  previous.resolve(new Response('late'))
  await loading
  assert.equal(body.value, '')
  assert.equal(dialog.open, false)
  assert.deepEqual(copied, [])
  browser.fetch = async () => Response.json({ error: '文件不存在' }, { status: 404 })
  await browser.viewResponse('service', responseName)
  assert.equal(field('response-status').textContent, '文件不存在')
  assert.equal(field('copy-response').disabled, true)
  assert.equal(body.hidden, true)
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
