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
    Headers, AbortController, AbortSignal,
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

test('daily rows distinguish a confirmed zero from a missing daily total and group repeated range errors', async () => {
  const { browser } = await loadForm()
  function element() {
    return {
      dataset: {}, children: [], setAttribute() {}, addEventListener() {},
      append(...children) { this.children.push(...children) },
    }
  }
  browser.document.createElement = element
  browser.document.createDocumentFragment = element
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
