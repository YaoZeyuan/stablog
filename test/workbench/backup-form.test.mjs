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
  field('fetch-rebuild').checked = false
  const presets = ['all', 'week', 'month', 'year'].map(range => Object.assign(field('preset-' + range), {
    dataset: { range }, setAttribute(name, value) { this[name] = value },
  }))
  field('new-job').querySelectorAll = selector => selector === 'button[data-range]' ? presets : []
  field('targets').value = '123'
  field('job-list').querySelector = () => null
  field('running-list').querySelector = () => null
  field('job-filter').value = 'all'
  field('pdf-hint').textContent = '使用本机 Edge 或 Chrome 排版，Linux 也支持 Chromium。'
  Object.assign(field('export-pdf'), { checked: true, setCustomValidity(value) { this.validationMessage = value } })
  field('export-html').checked = false
  field('image-mode').value = 'auto'
  Object.assign(field('pdf-limits'), { hidden: false, disabled: false })
  Object.assign(field('html-limits'), { hidden: true, disabled: true })
  field('volumeSplitCount').value = '5000'
  Object.assign(field('pdf-volume-size'), { value: '250', defaultValue: '250', max: '5000' })
  field('pdfVolumePostCount').value = ''
  const browser = createContext({
    Headers, AbortController, AbortSignal, URL, TransformStream, Response,
    window: { addEventListener(event, handler) { this[event] = handler } },
    location: { hash: '' },
    document: { getElementById: field, querySelectorAll: () => [] },
    Date: class extends Date {
      static now() { return Date.parse('2024-02-29T16:00:00Z') }
    },
    FormData: class extends Map {
      constructor() {
        super([
          ['targets', field('targets').value],
          ['order', field('order').value || 'asc'],
          ['outputFrom', '2024-02-29'], ['outputTo', '2024-02-29'],
        ])
        if (!field('fetch-settings').disabled && !start.disabled) this.set('fetchStartDate', start.value)
        if (!field('fetch-settings').disabled && !end.disabled) this.set('fetchEndDate', end.value)
        if (field('offline').checked) this.set('offline', 'on')
        if (field('export-pdf').checked) this.set('exportPdf', 'on')
        if (field('export-markdown').checked) this.set('exportMarkdown', 'on')
        if (field('export-html').checked) this.set('exportHtml', 'on')
        if (!field('image-mode').disabled) this.set('images', field('image-mode').value)
        if (field('split-year').checked) this.set('volumeSplitBy', 'year')
        if (!field('html-limits').disabled) this.set('volumeSplitCount', field('volumeSplitCount').value)
        if (!field('pdf-limits').disabled) {
          this.set('pdfVolumeSizeMb', field('pdf-volume-size').value)
          this.set('pdfVolumePostCount', field('pdfVolumePostCount').value)
        }
      }
    },
  })
  new Script(app).runInContext(browser)
  // Arco 的浏览器入口由 esbuild 单独打包，表单测试只记录提交给分页器的状态。
  browser.updateArchivePaging = async (disabled = false) => {
    const { page, pageSize, total } = new Script('archivePagingState').runInContext(browser)
    Object.assign(field('archive-paging'), { current: page, pageSize, total, disabled, onChange: browser.changeArchivePage })
  }
  return { browser, start, end, field }
}

test('统计只初始化一次，仅发送固定标签，离开页面后丢弃未发送的记录', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const frames = []
  const messages = []
  browser.document.body = { append(frame) {
    frames.push(frame)
    frame.remove = () => { frame.removed = true }
    frame.contentWindow = { postMessage: (data, origin) => messages.push([structuredClone(data), origin]) }
  } }
  browser.recordPageview('config')
  assert.equal(frames.length, 0)
  browser.startPageviews('dsh')
  const [frame] = frames
  const origin = 'https://stablog.yaozeyuan.online'
  assert.equal(frame.src, origin + '/dsh-analytics.html')
  assert.equal(frame.referrerPolicy, 'no-referrer')
  assert.equal(frame.sandbox, 'allow-scripts allow-same-origin')
  browser.recordPageview('jobs')
  assert.equal(messages.length, 0)
  frame.load()
  browser.startPageviews('dsh')
  browser.recordPageview('logs?uid=42')
  browser.recordPageview('logs')
  assert.equal(frames.length, 1)
  assert.deepEqual(messages, ['config', 'jobs', 'logs'].map(view => [{ type: 'stablog:pageview', view }, origin]))
  browser.stopPageviews()
  assert.equal(frame.removed, true)
  browser.startPageviews('electron')
  assert.equal(frames[1].src, origin + '/electron-analytics.html')
  browser.stopPageviews()
  frames[1].load()
  browser.recordPageview('archives')
  assert.equal(messages.length, 3)
  assert.equal(frames.length, 2)
})

test('浏览器可复制插件更新提示词，自动提示可关闭，同版只手动显示，网络失败不打扰备份', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  browser.window.parent = browser.window
  const copied = []
  browser.navigator = { clipboard: { writeText(text) { copied.push(text) } } }
  field('version-changes').replaceChildren = (...rows) => { field('version-changes').children = rows }
  const check = field('check-version')
  check.disabled = false
  const dialog = field('version-dialog')
  dialog.showModal = () => { dialog.open = true }
  browser.document.querySelector = () => null
  const calls = []
  const info = {
    current: '4.0.0', update: '4.0.1', changes: ['预览 <b>更清楚</b>', '支持跳页'],
    publishedAt: '2026-12-05', homepageUrl: 'https://stablog.yaozeyuan.online/',
  }
  browser.read = async path => { calls.push(path); return info }
  browser.post = async (path, body) => { calls.push([path, body.version]) }
  await browser.checkUpdates()
  assert.equal(dialog.open, true)
  assert.deepEqual(field('version-changes').children.map(item => item.textContent), info.changes)
  assert.match(field('version-heading').textContent, /v4\.0\.1/)
  assert.equal(field('version-message').textContent, '当前版本 v4.0.0 · 2026-12-05 发布')
  assert.equal(field('update-guide').hidden, true)
  assert.equal(field('copy-update').hidden, false)
  await field('copy-update').click()
  assert.match(copied[0], /plugin_manager.*dsh-plugin-stablog.*目标版本为 4\.0\.1/)
  assert.match(copied[0], /不要卸载、降级/)
  assert.doesNotMatch(copied[0], /预览|跳页|https?:|install_bundle/)
  assert.match(field('update-status').textContent, /已复制更新提示词/)
  dialog.open = false
  dialog.close()
  info.dismissed = true
  await browser.checkUpdates()
  assert.equal(dialog.open, false)
  info.downloadUrl = 'https://github.com/YaoZeyuan/stablog/releases/download/v4.0.1/dsh-plugin-stablog-4.0.1.tgz'
  await browser.checkUpdates(true)
  assert.equal(dialog.open, true)
  assert.equal(field('update-guide').hidden, true)
  assert.equal(field('copy-update').hidden, false)
  assert.deepEqual(calls, ['/api/version', ['/api/version/dismiss', '4.0.1'], '/api/version', '/api/version?refresh=1'])
  dialog.open = false
  browser.read = async () => ({ current: '4.0.1' })
  await browser.checkUpdates()
  assert.equal(dialog.open, false)
  await browser.checkUpdates(true)
  assert.equal(field('version-heading').textContent, '暂未发现新版本')
  assert.equal(field('update-guide').hidden, true)
  assert.equal(field('update-guide').dataset.url, '')
  assert.equal(field('copy-update').hidden, true)
  assert.equal(field('update-prompt').value, '')
  assert.equal(field('version-notes').hidden, true)
  dialog.open = false
  browser.read = async () => { throw new Error('offline') }
  await browser.checkUpdates()
  assert.equal(dialog.open, false)
  await browser.checkUpdates(true)
  assert.equal(field('version-heading').textContent, '暂时无法检查更新')
  assert.equal(check.disabled, false)
})

test('内嵌工作台只请求打开插件详情，权限不足时提示手动更新并允许手动复制', async () => {
  const { browser, field } = await loadForm()
  const messages = []
  const origin = 'https://dsh.example'
  browser.location.ancestorOrigins = [origin]
  browser.window.parent = { postMessage(data, target) { messages.push([structuredClone(data), target]) } }
  const dialog = field('version-dialog')
  dialog.showModal = () => { dialog.open = true }
  field('version-changes').replaceChildren = () => {}
  browser.showVersion({ current: '4.2.1', update: '4.2.2-beta.1', distribution: 'dsh' })
  assert.equal(field('update-guide').hidden, false)
  assert.equal(field('copy-update').hidden, false)
  assert.equal(field('update-action').textContent, '去 DSH 更新')
  assert.deepEqual(messages, [])
  field('update-guide').click()
  assert.deepEqual(messages, [[{ type: 'stablog:open-plugin' }, origin]])
  const data = { type: 'stablog:plugin-unavailable' }
  browser.window.message({ source: {}, data })
  assert.doesNotMatch(field('update-status').textContent, /无法打开/)
  browser.window.message({ source: browser.window.parent, origin, data })
  assert.match(field('update-status').textContent, /无法打开.*复制/)
  const prompt = field('update-prompt')
  let selected = false
  prompt.focus = () => {}
  prompt.select = () => { selected = true }
  await field('copy-update').click()
  assert.equal(prompt.hidden, false)
  assert.equal(selected, true)
  assert.match(prompt.value, /dsh-plugin-stablog.*4\.2\.2-beta\.1/)
  assert.equal(dialog.open, true)
})

test('桌面版由主进程检查更新，浏览器打开桌面服务时只链接官网', async () => {
  const { browser, field } = await loadForm()
  const links = []
  const homepageUrl = 'https://stablog.yaozeyuan.online/windows.html'
  browser.openExternalLink = url => links.push(url.href)
  field('version-changes').replaceChildren = () => {}
  field('version-dialog').showModal = () => {}
  browser.showVersion({ distribution: 'electron', current: '4.2.1', update: '4.2.2', homepageUrl, downloadUrl: 'https://example.org/file.tgz' })
  assert.equal(field('copy-update').hidden, true)
  assert.equal(field('update-status').hidden, true)
  assert.equal(field('update-action').textContent, '前往官网下载')
  field('update-guide').click()
  assert.deepEqual(links, [homepageUrl])
  let checks = 0, requests = 0
  browser.window.stablogUpdater = { checkForUpdates: async () => { checks++ } }
  browser.read = async () => { requests++ }
  field('check-version').disabled = false
  await browser.checkUpdates()
  assert.equal(checks, 0)
  await browser.checkUpdates(true)
  assert.equal(checks, 1)
  browser.window.stablogUpdater.checkForUpdates = async () => { throw new Error('offline') }
  await browser.checkUpdates(true)
  assert.equal(requests, 0)
  assert.equal(field('check-version').disabled, false)
  assert.match(field('notice').textContent, /暂时无法检查桌面版更新/)
})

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

test('默认仅导出 PDF，首次提交时检测浏览器，缺少时可打开 Chrome 官网并重新检测', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  const checkbox = markup.match(/<input\b[^>]*name="exportPdf"[^>]*>/)[0]
  assert.match(checkbox, /type="checkbox"/)
  assert.match(checkbox, /\bchecked\b/)
  const html = markup.match(/<input\b[^>]*name="exportHtml"[^>]*>/)[0]
  assert.match(html, /type="checkbox"/)
  assert.doesNotMatch(html, /\bchecked\b/)
  const { browser, field } = await loadForm()
  const dialog = field('pdf-browser-dialog')
  const checkboxField = field('export-pdf')
  const calls = [], links = [], posted = []
  const settle = () => new Promise(resolve => setImmediate(resolve))
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  browser.window.matchMedia = () => ({ matches: false })
  browser.openExternalLink = url => links.push(url.href)
  browser.refreshState = async () => {}
  browser.post = async (path, config) => posted.push([path, config.exportPdf, config.exportHtml])
  browser.fetch = async path => {
    calls.push(path)
    return Response.json({ available: calls.length === 2 })
  }
  const submit = () => browser.createBackup(browser.taskConfig())
  assert.deepEqual(calls, [])
  await submit()
  assert.equal(dialog.open, true)
  assert.match(field('pdf-browser-message').textContent, /Chrome/)
  assert.equal(posted.length, 0)
  assert.deepEqual(links, [])
  field('download-chrome').click()
  assert.deepEqual(links, ['https://www.google.cn/intl/zh-CN/chrome/'])
  field('retry-pdf-browser').click()
  await settle()
  assert.equal(dialog.open, false)
  assert.equal(checkboxField.checked, true)
  await submit()
  assert.deepEqual(calls, ['/api/pdf/browser', '/api/pdf/browser'])
  assert.deepEqual(posted.at(-1), ['/api/jobs', true, false])
})

function changeBackupOption(field, id, checked) {
  const target = field(id)
  target.checked = checked
  target.change?.({ target })
  field('new-job').change({ target })
}

test('分卷表单使用共用的年份开关，HTML 和 PDF 分别限制条数，PDF 大小为必填整数', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  assert.doesNotMatch(markup, /每卷范围|<select\b[^>]*name="split"/)
  const input = name => markup.match(new RegExp('<input\\b[^>]*name="' + name + '"[^>]*>'))[0]
  assert.match(input('volumeSplitBy'), /type="checkbox"/)
  assert.doesNotMatch(input('volumeSplitBy'), /\bchecked\b/)
  const pdf = markup.match(/<fieldset\b[^>]*id="pdf-limits"[^>]*>/)[0]
  assert.doesNotMatch(pdf, /\bhidden\b|\bdisabled\b/)
  const html = markup.match(/<fieldset\b[^>]*id="html-limits"[^>]*>/)[0]
  assert.match(html, /\bhidden\b/)
  assert.match(html, /\bdisabled\b/)
  for (const [name, min, max, value] of [
    ['volumeSplitCount', 1, undefined, 5000], ['pdfVolumeSizeMb', 100, 5000, 250], ['pdfVolumePostCount', 1, 500000, undefined],
  ]) {
    const tag = input(name)
    for (const [attr, expected] of Object.entries({ type: 'number', step: 1, min, max })) {
      assert.equal(tag.match(new RegExp(`\\b${attr}="([^"]*)"`))?.[1], expected?.toString(), name + ' ' + attr)
    }
    assert.equal(/\brequired\b/.test(tag), value !== undefined)
    assert.equal(tag.match(/\bvalue="([^"]*)"/)?.[1] ?? '', String(value ?? ''))
  }
})

test('默认整卷按发布时间升序，单独勾选纯文本不检测浏览器', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  assert.match(markup, /导出 PDF[\s\S]*导出纯文本[\s\S]*导出 HTML[\s\S]*按年分卷/)
  assert.match(markup, /高级选项[\s\S]*发布时间排序<\/span>\s*<select name="order"><option value="asc">从旧到新/)
  assert.match(markup, /仅原创微博[\s\S]*仅微博文章/)
  assert.doesNotMatch(markup.split('</form>')[0], /同日排序|填入抓取日期/)
  const { browser, field } = await loadForm()
  browser.window.matchMedia = () => ({ matches: false })
  browser.refreshState = async () => {}
  browser.fetch = () => assert.fail('导出纯文本不应检查浏览器')
  let posted
  browser.post = async (path, config) => { posted = config }
  assert.equal(browser.taskConfig().postAtOrderBy, 'asc')
  changeBackupOption(field, 'offline', true)
  changeBackupOption(field, 'export-pdf', false)
  changeBackupOption(field, 'export-markdown', true)
  field('order').value = 'desc'
  assert.equal(field('markdown-hint').hidden, false)
  assert.equal(field('image-quality').hidden, true)
  await browser.createBackup(browser.taskConfig())
  assert.equal(posted.exportMarkdown, true)
  assert.equal(posted.exportPdf || posted.exportHtml, false)
  assert.equal(posted.imageQuilty, 'none')
  assert.equal(posted.postAtOrderBy, 'desc')
})

test('PDF 和 HTML 共用自动、原图、无图，纯文本禁用图片设置且不改变已选模式', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  const select = markup.match(/<select name="images"[^>]+>([\s\S]*?)<\/select>/)[1]
  assert.deepEqual([...select.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].map(m => m.slice(1)), [
    ['auto', '自动'], ['raw', '原图'], ['none', '无图'],
  ])
  const { browser, field } = await loadForm()
  const mode = field('image-mode')
  const hint = field('image-hint')
  assert.equal(browser.taskConfig().imageQuilty, 'auto')
  assert.match(hint.textContent, /300 KB.*JPEG 质量 90.*2048.*GIF.*首帧.*保留原图缓存/)
  for (const [value, text] of [['none', /不下载/], ['raw', /原图.*GIF.*首帧/]]) {
    mode.value = value
    mode.change()
    assert.equal(browser.taskConfig().imageQuilty, value)
    assert.match(hint.textContent, text)
  }
  changeBackupOption(field, 'export-html', true)
  assert.equal(browser.taskConfig().imageQuilty, 'raw')
  changeBackupOption(field, 'export-pdf', false)
  assert.equal(browser.taskConfig().imageQuilty, 'raw')
  changeBackupOption(field, 'export-markdown', true)
  changeBackupOption(field, 'export-html', false)
  assert.equal(mode.disabled, true)
  assert.equal(hint.hidden, true)
  assert.equal(browser.taskConfig().imageQuilty, 'none')
  changeBackupOption(field, 'export-html', true)
  assert.equal(mode.disabled, false)
  assert.equal(hint.hidden, false)
  assert.equal(browser.taskConfig().imageQuilty, 'raw')
})

test('按年分卷在 250 和 5000 MB 之间切换默认值，保留自定义上限', async () => {
  const { browser, field } = await loadForm()
  const size = field('pdf-volume-size')
  for (const [byYear, expected] of [[true, 5000], [false, 250]]) {
    changeBackupOption(field, 'split-year', byYear)
    assert.equal(size.value, String(expected))
    assert.equal(browser.taskConfig().pdfVolumeSizeMb, expected)
  }
  for (const custom of [500, 2800]) {
    size.value = String(custom)
    for (const byYear of [true, false]) {
      changeBackupOption(field, 'split-year', byYear)
      assert.equal(size.value, String(custom))
      assert.equal(browser.taskConfig().pdfVolumeSizeMb, custom)
    }
  }
  size.value = ''
  changeBackupOption(field, 'split-year', true)
  assert.equal(size.value, '5000')
})

test('按年开关独立于条数，PDF 额度随导出方式切换，空白条数不继承 HTML 上限', async () => {
  const { browser, field } = await loadForm()
  browser.fetch = async () => Response.json({ available: true })
  const snapshot = () => {
    const config = browser.taskConfig()
    return [config.volumeSplitBy, config.volumeSplitCount, config.pdfVolumeSizeMb, config.pdfVolumePostCount]
  }
  const limits = field('pdf-limits')
  const htmlLimits = field('html-limits')
  assert.deepEqual(snapshot(), ['single', undefined, 250, undefined])
  changeBackupOption(field, 'export-html', true)
  assert.equal(htmlLimits.hidden, false)
  assert.equal(htmlLimits.disabled, false)
  assert.deepEqual(snapshot(), ['single', 5000, 250, undefined])
  field('volumeSplitCount').value = '10000'
  assert.deepEqual(snapshot(), ['single', 10000, 250, undefined])
  changeBackupOption(field, 'split-year', true)
  field('volumeSplitCount').value = '10'
  changeBackupOption(field, 'offline', true)
  assert.equal(limits.hidden, false)
  assert.equal(limits.disabled, false)
  assert.deepEqual(snapshot(), ['year', 10, 5000, undefined])
  field('pdf-volume-size').value = '1000'
  field('pdfVolumePostCount').value = '500000'
  assert.deepEqual(snapshot(), ['year', 10, 1000, 500000])
  changeBackupOption(field, 'offline', false)
  assert.deepEqual(snapshot(), ['year', 10, 1000, 500000])
  changeBackupOption(field, 'export-pdf', false)
  assert.equal(limits.hidden, true)
  assert.equal(limits.disabled, true)
  assert.deepEqual(snapshot(), ['year', 10, undefined, undefined])
  changeBackupOption(field, 'export-pdf', true)
  changeBackupOption(field, 'split-year', false)
  assert.deepEqual(snapshot(), ['single', 10, 1000, 500000])
  changeBackupOption(field, 'export-html', false)
  assert.equal(htmlLimits.hidden, true)
  assert.equal(htmlLimits.disabled, true)
  assert.deepEqual(snapshot(), ['single', undefined, 1000, 500000])
  changeBackupOption(field, 'export-html', true)
  field('pdf-volume-size').value = ''
  changeBackupOption(field, 'export-pdf', false)
  assert.equal(limits.disabled, true)
  assert.deepEqual(snapshot(), ['single', 10, undefined, undefined])
})

test('跳过抓取默认仅导出 PDF，提交时等待检测，支持同时导出两种格式和仅导出 HTML', async () => {
  const { browser, field } = await loadForm()
  const pending = Promise.withResolvers()
  const calls = [], posted = []
  browser.window.matchMedia = () => ({ matches: false })
  browser.refreshState = async () => {}
  browser.post = async (path, config) => posted.push([path, config.isSkipFetch, config.exportPdf, config.exportHtml])
  browser.fetch = path => { calls.push(path); return pending.promise }
  changeBackupOption(field, 'offline', true)
  assert.equal(field('export-pdf').checked, true)
  assert.equal(field('export-html').checked, false)
  assert.deepEqual(calls, [])
  const submitted = browser.createBackup(browser.taskConfig())
  assert.deepEqual(calls, ['/api/pdf/browser'])
  assert.deepEqual(posted, [])
  pending.resolve(Response.json({ available: true }))
  await submitted
  assert.deepEqual(posted, [['/api/jobs', true, true, false]])

  changeBackupOption(field, 'export-html', true)
  await browser.createBackup(browser.taskConfig())
  assert.deepEqual(posted.at(-1), ['/api/jobs', true, true, true])
  changeBackupOption(field, 'export-pdf', false)
  field('new-job').change({ target: { name: 'order', value: 'asc' } })
  assert.equal(field('export-pdf').checked, false)
  await browser.createBackup(browser.taskConfig())
  assert.deepEqual(posted.at(-1), ['/api/jobs', true, false, true])
  assert.deepEqual(calls, ['/api/pdf/browser'])
})

test('不能提交空格式，仅选择 HTML 时无需检测浏览器，切换跳过抓取保留选择', async () => {
  const { browser, field } = await loadForm()
  const calls = []
  browser.fetch = async path => { calls.push(path); return Response.json({ available: false }) }
  browser.window.matchMedia = () => ({ matches: false })
  browser.refreshState = async () => {}
  changeBackupOption(field, 'export-pdf', false)
  assert.match(field('export-pdf').validationMessage, /至少选择一种/)
  assert.throws(() => browser.taskConfig(), /至少选择一种/)
  changeBackupOption(field, 'export-html', true)
  assert.equal(field('export-pdf').validationMessage, '')
  changeBackupOption(field, 'offline', true)
  assert.equal(field('export-pdf').checked, false)
  assert.equal(field('export-html').checked, true)
  changeBackupOption(field, 'offline', false)
  assert.equal(browser.taskConfig().isSkipFetch, false)
  assert.equal(browser.taskConfig().exportPdf, false)
  assert.equal(browser.taskConfig().exportHtml, true)
  await browser.createBackup(browser.taskConfig())
  assert.deepEqual(calls, ['/api/jobs'])
})

test('浏览器检测失败可显式切换为仅导出 HTML，过期结果不会重新弹窗，Esc 保留选择', async () => {
  const { browser, field } = await loadForm()
  const option = field('export-pdf')
  const dialog = field('pdf-browser-dialog')
  const pending = Promise.withResolvers()
  let opens = 0
  dialog.showModal = () => { opens++; dialog.open = true }
  dialog.close = () => { dialog.open = false }
  browser.fetch = async () => { throw new Error('offline') }
  option.checked = true
  option.change()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(field('pdf-browser-message').textContent, /暂时无法检测/)
  let retrySignal
  browser.fetch = (path, { signal }) => { retrySignal = signal; return pending.promise }
  field('retry-pdf-browser').click()
  field('cancel-pdf').click()
  assert.equal(dialog.open, false)
  assert.equal(browser.taskConfig().exportPdf, false)
  assert.equal(browser.taskConfig().exportHtml, true)
  assert.equal(field('html-limits').disabled, false)
  assert.equal(field('html-limits').hidden, false)
  assert.equal(field('pdf-limits').hidden, true)
  assert.equal(field('pdf-limits').disabled, true)
  assert.equal(retrySignal.aborted, true)
  pending.resolve(Response.json({ available: false }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(opens, 1)
  browser.fetch = async () => Response.json({ available: false })
  option.checked = true
  option.change()
  changeBackupOption(field, 'export-html', false)
  await new Promise(resolve => setImmediate(resolve))
  dialog.cancel()
  assert.equal(browser.taskConfig().exportPdf, true)
  assert.equal(browser.taskConfig().exportHtml, false)
  dialog.open = false
  await browser.createBackup(browser.taskConfig())
  assert.equal(opens, 3)
})

test('默认在所选日期内自动续抓，只有清空重抓锁定全部日期，退出后还原之前选择', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  assert.doesNotMatch(markup, /逐日核对|只补抓已记录的失败项|自定义导出设置|fetch-resume|resume-hint|断点续传/)
  assert.match(markup, /id="fetch-rebuild"[^]*?清空缓存，重新抓取[^]*?永久删除[^]*?图片缓存/)
  const { browser, start, end, field } = await loadForm()
  browser.updateDateRange('week')
  const standard = browser.taskConfig()
  assert.equal('fetchMode' in standard, false)
  assert.equal(standard.verifyDaily, false)
  const hint = field('fetch-hint').textContent
  assert.match(hint, /所选日期[^]*?本地记录[^]*?自动续抓[^]*?往前一个月/)
  changeBackupOption(field, 'fetch-rebuild', true)
  assert.equal(field('rebuild-hint').hidden, false)
  assert.ok(start.disabled && end.disabled && field('preset-week').disabled)
  assert.equal(field('preset-all')['aria-pressed'], 'true')
  assert.equal(start.value, '2009-09-01')
  assert.equal(end.value, '2024-03-01')
  const config = browser.taskConfig()
  assert.equal(config.fetchMode, 'rebuild')
  assert.equal(config.fetchStartDate, start.value)
  assert.equal(config.fetchEndDate, end.value)
  assert.equal(config.verifyDaily || config.onlyRetry || config.isSkipFetch, false)
  assert.equal(config.outputStartAtMs, standard.outputStartAtMs)
  assert.equal(config.outputEndAtMs, standard.outputEndAtMs)
  assert.equal('rebuildConfirmed' in config, false)
  changeBackupOption(field, 'fetch-rebuild', false)
  assert.equal(field('rebuild-hint').hidden, true)
  assert.equal(field('fetch-hint').textContent, hint)
  assert.equal(start.disabled || end.disabled || field('preset-week').disabled, false)
  assert.deepEqual(browser.taskConfig(), standard)
  changeBackupOption(field, 'fetch-rebuild', true)
  changeBackupOption(field, 'offline', true)
  assert.equal(field('fetch-settings').disabled, true)
  assert.equal(field('fetch-rebuild').checked, false)
  assert.equal(browser.taskConfig().fetchMode, undefined)
  changeBackupOption(field, 'offline', false)
  assert.deepEqual(browser.taskConfig(), standard)
})

test('查看缓存单列电子书占用，打开上一级目录不清理，每次确认都要主动勾选才会删除电子书', async () => {
  const { browser, field } = await loadForm()
  const calls = []
  const dialog = field('cache-dialog')
  dialog.showModal = () => { dialog.open = true }
  field('cancel-cache').focus = field('clear-cache').focus = field('open-cache').focus = () => {}
  browser.resetLog = () => calls.push('reset')
  browser.post = async (url, data) => {
    calls.push([url, structuredClone(data)])
    return Response.json({ cacheBytes: 0, logBytes: 0, bookCount: data?.includeBooks ? 0 : 5, outputBytes: data?.includeBooks ? 0 : 2 * 1024 ** 3 })
  }
  const path = 'C:\\Test User\\stablog\\缓存文件'
  browser.displayCache({ cacheBytes: null, cachePath: path })
  assert.match(field('cache-usage').textContent, /正在统计/)
  browser.displayCache({ cacheBytes: 1.25 * 1024 ** 3, logBytes: 0.25 * 1024 ** 3, outputBytes: 2 * 1024 ** 3, bookCount: 5 })
  assert.equal(field('cache-usage').textContent, '（当前占用 1.25 GB）')
  assert.equal(field('cache-files-size').textContent, '1.00 GB')
  assert.equal(field('cache-logs-size').textContent, '0.25 GB')
  assert.equal(field('cache-output-size').textContent, '2.00 GB')
  assert.equal(field('cache-book-count').textContent, '（5 本）')
  field('view-cache').click()
  assert.equal(dialog.open, true)
  const directory = field('cache-path')
  const copy = field('copy-cache-path')
  assert.equal(directory.value, path)
  assert.equal(copy.disabled, false)
  let copied
  browser.navigator = { clipboard: { async writeText(value) { copied = value } } }
  await copy.click()
  assert.equal(copied, path)
  assert.match(field('cache-message').textContent, /已复制/)
  browser.navigator = {}
  directory.focus = () => {}
  directory.select = () => { directory.selected = true }
  await copy.click()
  assert.equal(directory.selected, true)
  assert.match(field('cache-message').textContent, /手动复制/)
  assert.equal(field('cache-confirmation').hidden, true)
  assert.equal(field('cache-books-option').hidden, true)
  await field('open-cache').click()
  assert.match(field('cache-message').textContent, /数据目录.*缓存和电子书/)
  field('clear-cache').click()
  const books = field('cache-include-books')
  assert.equal(field('cache-confirmation').hidden, false)
  assert.equal(field('cache-books-option').hidden, false)
  assert.equal(books.checked, false)
  books.checked = true
  books.change()
  assert.equal(field('cache-books-warning').hidden, false)
  assert.match(field('confirm-cache').textContent, /缓存、日志和电子书/)
  field('cancel-cache').click()
  await field('confirm-cache').click()
  assert.deepEqual(calls, [['/api/cache/open', undefined]])
  field('clear-cache').click()
  assert.equal(books.checked, false)
  assert.equal(field('cache-books-warning').hidden, true)
  assert.equal(field('confirm-cache').textContent, '确认清空缓存和日志')
  await field('confirm-cache').click()
  assert.deepEqual(calls.slice(1), [['/api/cache/clear', { confirmed: true }], 'reset'])
  assert.equal(field('cache-usage').textContent, '（当前占用 0 GB）')
  assert.equal(field('cache-book-count').textContent, '（5 本）')
  assert.equal(directory.value, path)
  assert.match(field('cache-message').textContent, /已清空.*电子书已保留/)
  field('clear-cache').click()
  books.checked = true
  books.change()
  await field('confirm-cache').click()
  assert.deepEqual(calls.slice(3), [['/api/cache/clear', { confirmed: true, includeBooks: true }], 'reset'])
  assert.equal(field('cache-book-count').textContent, '（0 本）')
  assert.equal(field('cache-output-size').textContent, '0 GB')
  assert.match(field('cache-message').textContent, /已清空缓存、日志和电子书/)
  field('clear-cache').click()
  assert.equal(books.checked, false)
  browser.post = async () => { throw new Error('缓存正在使用中') }
  await field('confirm-cache').click()
  assert.match(field('cache-message').textContent, /缓存正在使用中/)
  assert.equal(field('cache-message').dataset.error, 'true')
})

test('任务卡明确提示异常时段，保留原任务的重新抓取入口', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const job = {
    id: 'task', config: browser.taskConfig(), phase: 'html', status: 'needs_rescan',
    targets: [{ uid: '123', stage: 'complete', pendingRanges: 3, failedListItems: 2 }], artifacts: [],
  }
  const card = browser.jobItem(job)
  assert.equal(browser.jobStatus(job), '部分时段抓取异常')
  const texts = element => [element.textContent, ...(element.children ?? []).flatMap(texts)]
  assert.ok(texts(card).some(text => text?.includes('2 条微博抓取失败，已跳过')))
  assert.ok(card.children.at(-1).children.some(button => button.textContent === '重新抓取异常时段'))
})

test('等待网络时可重试并继续原任务，暂停和等待登录仍显示继续', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const calls = []
  browser.post = async path => { calls.push(path) }
  browser.refreshState = async () => {}
  const actions = status => browser.jobItem({
    id: 'backup', status, phase: 'fetch', config: browser.taskConfig(), artifacts: [],
    targets: [{ uid: '123', stage: 'fetch' }],
  }).children.at(-1).children
  for (const status of ['paused', 'interrupted', 'waiting_login']) {
    assert.ok(actions(status).some(button => button.textContent === '继续'))
  }
  const waiting = actions('waiting_network')
  assert.ok(!waiting.some(button => button.textContent === '继续'))
  waiting.find(button => button.textContent === '重试并继续').click()
  assert.deepEqual(calls, ['/api/jobs/backup/resume'])
})

test('自动重试只提示对应账号和列表页，可暂停，暂停或开始导出后不再提示', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const pageRetry = {
    uid: '456', startDate: '2021-01-01', endDate: '2021-01-31', page: 6, retry: 2, maxRetries: 3,
    retryAt: Date.parse('2024-03-01T00:00:10+08:00'),
  }
  const card = (status, phase = 'fetch') => browser.jobItem({
    id: 'backup', status, phase, config: browser.taskConfig(), pageRetry, artifacts: [],
    targets: [{ uid: '123', stage: 'complete' }, { uid: '456', stage: 'fetch' }],
  })
  const text = el => [el.textContent, ...(el.children ?? []).map(text)].join(' ')
  for (const status of ['running', 'queued']) {
    const item = card(status)
    const [first, second] = item.children.find(el => el.className === 'job-targets').children
    if (status === 'queued') assert.match(text(item), /等待重试/)
    assert.doesNotMatch(text(first), /自动重试/)
    assert.match(text(second), /2021-01-01 至 2021-01-31 第 6 页.*00:00:10 后自动重试（2 \/ 3）/)
    assert.match(text(item), /暂停/)
    assert.doesNotMatch(text(item), /重试并继续/)
  }
  assert.doesNotMatch(text(card('paused')), /自动重试/)
  assert.doesNotMatch(text(card('running', 'html')), /自动重试/)
})

test('任务卡仍能显示旧版断点续传和清空重抓任务', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  for (const [fetchMode, label] of [['rebuild', '清空缓存，重新抓取'], ['resume', '断点续传']]) {
    const card = browser.jobItem({
      id: 'task', config: { ...browser.taskConfig(), fetchMode }, phase: 'fetch', status: 'queued',
      targets: [{ uid: '123', stage: 'pending' }], artifacts: [],
    })
    assert.ok(card.children[0].children[1].children[1].textContent.startsWith(label))
    assert.ok(card.children.at(-1).children.some(button => button.textContent === '任务明细'))
  }
})

test('清库确认只对本次所列目标生效，取消和 Esc 不提交，普通抓取无需确认', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  assert.match(markup, /<dialog id="rebuild-dialog"[^]*?旧任务和下载入口[^]*?导入[^]*?不可见[^]*?图片缓存、导出文件和日志[^]*?value="cancel"[^>]*autofocus[^]*?value="confirm"/)
  const { browser, field } = await loadForm()
  const calls = []
  browser.post = async (path, config) => { calls.push([path, config]) }
  browser.refreshState = async () => {}
  changeBackupOption(field, 'export-pdf', false)
  changeBackupOption(field, 'export-html', true)
  const dialog = field('rebuild-dialog')
  let opens = 0
  dialog.showModal = () => { opens++ }
  field('targets').value = '123\nhttps://weibo.com/u/456'
  for (const choice of ['cancel', 'confirm', '']) {
    changeBackupOption(field, 'fetch-rebuild', true)
    const config = browser.taskConfig()
    const before = calls.length
    const submission = browser.createBackup(config)
    assert.equal(field('rebuild-targets').textContent, '123\nhttps://weibo.com/u/456')
    assert.equal(calls.length, before)
    assert.equal(dialog.returnValue, '')
    if (choice) dialog.returnValue = choice
    dialog.close()
    await submission
    assert.equal(calls.length, before + Number(choice === 'confirm'))
    assert.equal('rebuildConfirmed' in config, false)
    assert.equal(field('fetch-rebuild').checked, false)
  }
  assert.equal(calls[0][0], '/api/jobs')
  assert.equal(calls[0][1].fetchMode, 'rebuild')
  assert.equal(calls[0][1].rebuildConfirmed, true)
  await browser.createBackup(browser.taskConfig())
  assert.equal(opens, 3)
  assert.equal('fetchMode' in calls[1][1], false)
  assert.equal('rebuildConfirmed' in calls[1][1], false)
})

test('继续重建只确认尚未清理的账号，已开始抓取的账号直接接续', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const calls = []
  browser.post = async path => { calls.push(path) }
  browser.refreshState = async () => {}
  const dialog = field('rebuild-dialog')
  let opens = 0
  dialog.showModal = () => { opens++ }
  const next = { uid: '456', stage: 'pending' }
  const job = {
    id: 'rebuild', phase: 'fetch', status: 'paused', artifacts: [],
    config: { ...browser.taskConfig(), fetchMode: 'rebuild' },
    targets: [{ uid: '123', stage: 'complete' }, next],
  }
  const resume = () => browser.jobItem(job).children.at(-1).children.find(b => b.textContent === '继续').click()
  resume()
  assert.equal(field('rebuild-targets').textContent, '456')
  dialog.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 0)
  next.stage = 'fetch'
  resume()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(opens, 1)
  assert.deepEqual(calls, ['/api/jobs/rebuild/resume'])
})

test('日历回填始终只重查所选一天，修改目标和日期后取消强制查询', async () => {
  const { browser, start, field } = await loadForm()
  field('daily-dialog').close = () => {}
  field('notice').scrollIntoView = () => {}
  start.focus = () => {}
  changeBackupOption(field, 'fetch-rebuild', true)
  browser.fillDay('456', '2024-02-29')
  const config = browser.taskConfig()
  assert.equal(config.configList[0].uid, '456')
  assert.equal(config.fetchStartDate, '2024-02-29')
  assert.equal(config.fetchEndDate, config.fetchStartDate)
  assert.equal(config.isSkipFetch, false)
  assert.equal(config.fetchMode, undefined)
  assert.equal(config.onlyRetry, false)
  assert.equal(config.verifyDaily, true)
  field('targets').value = '789'
  field('targets').input()
  assert.equal(browser.taskConfig().verifyDaily, false)
  changeBackupOption(field, 'offline', true)
  browser.fillDay('456', '2024-02-29')
  assert.equal(browser.taskConfig().verifyDaily, true)
  browser.updateDateRange('week')
  assert.equal(browser.taskConfig().verifyDaily, false)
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

test('备份配置只显示两项执行中的任务，任务中心只显示筛选页内的记录', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const running = field('running-list')
  const list = field('job-list')
  list.append = item => list.children.push(item)
  running.replaceChildren = list.replaceChildren = field('log-jobs').replaceChildren = function (...items) { this.children = items }
  const make = (id, status, phase = 'html') => ({
    id, status, phase, targets: [{ uid: id }], config: { isSkipFetch: true }, artifacts: [],
  })
  const queue = [make('wait', 'queued'), make('fetch', 'running', 'fetch'), make('export', 'running')]
  const page = Array.from({ length: 10 }, (_, i) => make(String(i + 11), 'complete'))
  const jobs = [...queue, ...page]
  browser.updateJobs([...jobs, make('extra', 'running')])
  assert.equal(field('running-jobs').hidden, false)
  assert.deepEqual(running.children.map(card => card.children[0].children[1].children[0].textContent), ['fetch', 'export'])
  browser.updateJobs([queue[0], ...page])
  assert.equal(field('running-jobs').hidden, true)
  new Script("view = 'jobs'").runInContext(browser)
  browser.updateJobs(jobs, { page: 2, matched: 21, total: 21, ids: page.map(job => job.id) })
  assert.equal(list.children.length, 10)
  assert.equal(list.children[0].children[0].children[1].children[0].textContent, '11')
  assert.equal(field('job-current-page').textContent, '2 / 3')
  assert.equal(field('job-page').value, '2')
  assert.equal(field('next-jobs-top').disabled, false)
  assert.equal(field('prev-jobs').disabled, false)
  const requests = []
  browser.read = async path => {
    requests.push(path)
    if (path.endsWith('jobFilter=paused')) {
      return { auth: { state: 'authenticated' }, jobs: queue, jobPage: { page: 1, matched: 0, total: 21, ids: [] } }
    }
    return { auth: { state: 'authenticated' }, jobs, jobPage: { page: 3, matched: 21, total: 21, ids: ['11'] } }
  }
  field('job-heading').focus = field('job-heading').scrollIntoView = () => {}
  field('next-jobs-top').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests[0], '/api/state?jobPage=3&jobFilter=all')
  assert.equal(field('next-jobs').disabled, true)
  assert.equal(list.children.length, 1)
  field('job-page').valueAsNumber = 2
  field('job-paging').submit({ preventDefault() {} })
  assert.equal(requests[1], '/api/state?jobPage=2&jobFilter=all')
  field('job-filter').value = 'paused'
  field('job-filter').change()
  assert.equal(requests[2], '/api/state?jobPage=1&jobFilter=paused')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(list.children[0].textContent, '当前状态下没有任务')
  assert.equal(field('job-paging').hidden, true)
  assert.equal(field('job-page-switch').hidden, true)
})

test('任务卡和日志选择器分别显示抓取、导出和各自排队的任务', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const make = (id, phase, status, stage) => ({
    id, phase, status, config: { ...browser.taskConfig(), isSkipFetch: phase === 'html' },
    targets: [{ uid: '42', stage: phase === 'fetch' ? 'pending' : 'complete' }], artifacts: [],
    exportProgress: stage && { stage, total: 3, downloaded: 1, cached: 1, failed: 0, volumes: 1, completedVolumes: 0 },
  })
  const jobs = [
    make('fetch-1', 'fetch', 'running'), make('fetch-2', 'fetch', 'queued'),
    make('zip-1', 'html', 'running', 'packing'), make('pdf-2', 'html', 'running', 'pdf'),
    make('image-3', 'html', 'queued', 'images'), make('paused', 'html', 'paused', 'packing'),
  ]
  browser.jobs = jobs
  new Script("view = 'jobs'; currentJobs = jobs").runInContext(browser)
  const list = field('job-list')
  const summary = field('job-queue')
  const options = field('log-jobs')
  list.replaceChildren = options.replaceChildren = function (...items) { this.children = items }
  field('job-filter').value = 'all'
  browser.displayJobs()
  assert.equal(summary.hidden, false)
  assert.equal(summary.textContent, '抓取中 1 项 · 等待抓取 1 项 · 导出中 2 项 · 等待导出 1 项')
  const labels = ['正在抓取', '等待抓取', '正在生成 HTML', '正在生成 PDF', '等待导出', '已暂停']
  assert.deepEqual(list.children.map(card => card.children[0].children.at(-1).textContent), labels)
  assert.equal(list.children[4].children.some(node => node.className === 'export-progress'), false)
  browser.updateLogJobs(jobs)
  assert.deepEqual(options.children.map(option => option.textContent.split(' · ')[0]), labels)
  assert.equal(browser.jobStatus(make('images', 'html', 'running', 'images')), '正在处理图片')
  assert.equal(browser.jobStatus(make('pages', 'html', 'running', 'preparing')), '正在整理微博')
  field('job-filter').value = 'paused'
  browser.displayJobs()
  assert.equal(summary.hidden, true)
  assert.equal(list.children.length, 1)
})

function jobMenu(card) {
  return card.children.at(-1).children.find(item => item.className === 'job-menu')
}

test('任务卡的更多菜单默认折叠，轮询后仍对应原任务，切换卡片、点击外部和 Esc 可收起', async () => {
  const { browser, field } = await loadForm()
  new Script("view = 'jobs'").runInContext(browser)
  enableMarkup(browser)
  const list = field('job-list')
  list.children = []
  list.replaceChildren = field('log-jobs').replaceChildren = function (...items) { this.children = items }
  list.querySelectorAll = () => list.children.map(jobMenu)
  list.querySelector = selector => list.querySelectorAll().find(menu => selector === '.job-menu[open]'
    ? menu.open : menu.contains(browser.document.activeElement))
  field('job-filter').value = 'all'
  const job = { id: 'one', status: 'running', phase: 'html', config: { isSkipFetch: true }, targets: [{ uid: '42' }], artifacts: [] }
  const other = { ...job, id: 'two' }
  browser.updateJobs([job, other])
  const [first, second] = list.querySelectorAll()
  assert.equal(first.localName, 'details')
  assert.ok(!first.open)
  assert.ok(first.name && first.name === second.name)
  assert.equal(first.children[0].localName, 'summary')
  assert.equal(first.children[0].textContent, '更多')
  assert.equal(first.children[1].textContent, '删除任务')
  assert.equal(list.children[0].children.at(-1).children.some(button => button.textContent === '删除任务'), false)

  first.open = true
  browser.window.click({ target: second.children[0] })
  assert.equal(first.open, false)
  second.open = true
  browser.window.click({ target: list })
  assert.equal(second.open, false)
  first.open = true
  first.children[1].focus()
  browser.updateJobs([other, { ...job, status: 'complete' }])
  const [closed, active] = list.querySelectorAll()
  assert.ok(!closed.open)
  assert.equal(active.open, true)
  assert.equal(browser.document.activeElement, active.children[1])
  browser.window.keydown({ key: 'Escape' })
  assert.equal(active.open, false)
  assert.equal(browser.document.activeElement, active.children[0])
})

test('任意状态的任务都可删除，确认前不发送请求，成功后移除任务和日志筛选，过期轮询不会恢复任务', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  assert.match(markup, /<dialog id="delete-job-dialog"[^]*?正在执行[^]*?停止[^]*?已保存的微博、图片和导出文件都会保留。[^]*?<\/dialog>/)
  const { browser, field } = await loadForm()
  new Script("view = 'jobs'").runInContext(browser)
  enableMarkup(browser)
  const list = field('job-list')
  const options = field('log-jobs')
  list.replaceChildren = options.replaceChildren = function (...items) { this.children = items }
  field('job-filter').value = 'all'
  const dialog = field('delete-job-dialog')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  const confirm = field('confirm-delete-job')
  const job = {
    id: 'job-1', phase: 'fetch', status: 'running', config: browser.taskConfig(),
    targets: [{ uid: '42', screenName: '测试账号', stage: 'pending' }], artifacts: [],
  }
  const other = { ...job, id: 'job-2', phase: 'html', status: 'complete' }
  const remove = card => jobMenu(card).children.find(button => button.textContent === '删除任务')
  for (const status of ['queued', 'running', 'paused', 'interrupted', 'waiting_network', 'waiting_login', 'needs_rescan', 'failed', 'complete']) {
    assert.ok(remove(browser.jobItem({ ...job, status })), status)
  }
  browser.updateJobs([job, other])
  field('log-scope').value = job.id
  const posts = []
  const stale = Promise.withResolvers()
  const state = { auth: { state: 'authenticated' }, jobs: [other] }
  let polls = 0
  browser.fetch = async (path, options) => {
    if (path.startsWith('/api/state?')) return ++polls === 1 ? stale.promise : Response.json(state)
    posts.push([path, options.method, options.body])
    return posts.length === 1 ? Response.json({ error: '请稍后再试' }, { status: 409 }) : Response.json({ deleted: true })
  }
  jobMenu(list.children[0]).open = true
  remove(list.children[0]).click()
  assert.equal(jobMenu(list.children[0]).open, false)
  assert.equal(dialog.open, true)
  assert.match(field('delete-job-summary').textContent, /测试账号\(42\)/)
  field('cancel-delete-job').click()
  assert.equal(dialog.open, false)
  assert.equal(posts.length, 0)
  jobMenu(list.children[0]).open = true
  remove(list.children[0]).click()
  await confirm.click()
  assert.equal(dialog.open, true)
  assert.match(field('delete-job-error').textContent, /请稍后再试/)
  assert.equal(list.children.length, 2)
  assert.equal(field('log-scope').value, job.id)
  const pending = browser.refreshState()
  await Promise.all([confirm.click(), confirm.click()])
  assert.deepEqual(posts, Array(2).fill(['/api/jobs/job-1/delete', 'POST', '{}']))
  assert.equal(dialog.open, false)
  assert.equal(polls, 2)
  stale.resolve(Response.json({ ...state, jobs: [job, other] }))
  await pending
  assert.equal(list.children.length, 1)
  assert.equal(field('log-scope').value, '')
  assert.deepEqual(options.children.map(option => option.value), [other.id])
  assert.match(field('notice').textContent, /任务已删除/)
})

test('本地档案默认从旧到新，切换排序回到首页，翻页和换账号保留当前顺序', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  const radios = markup.match(/<input\b[^>]*name="archiveOrder"[^>]*>/g)
  assert.equal(radios.length, 2)
  assert.ok(radios.every(input => input.includes('type="radio"')))
  assert.match(radios.find(input => input.includes('value="asc"')), /\bchecked\b/)
  const desc = radios.find(input => input.includes('value="desc"'))
  assert.match(desc, /id="archive-desc"/)
  assert.doesNotMatch(desc, /\bchecked\b/)

  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const account = field('archive-user')
  const order = field('archive-order')
  const page = field('archive-paging')
  account.replaceChildren = (...options) => { account.options = options; account.value = options[0].value }
  field('archive-list').replaceChildren = field('archive-list').append = () => {}
  browser.showArchivePreview = () => {}
  const calls = []
  browser.fetch = async path => {
    if (path === '/api/archives') return Response.json({ users: [{ id: '123' }, { id: '456' }] })
    calls.push(path)
    const params = new URL(path, 'http://localhost').searchParams
    return Response.json({ html: 'preview', total: 155, page: Number(params.get('page')), pageSize: Number(params.get('pageSize')) })
  }
  await browser.listArchives()
  assert.equal(order.disabled, false)
  assert.equal(page.current, 1)
  async function act(handler, expectedPage) {
    handler()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(page.disabled, false)
    assert.equal(page.current, expectedPage)
  }
  await act(() => page.onChange(2, page.pageSize), 2)
  field('archive-desc').checked = true
  await act(order.change, 1)
  await act(() => page.onChange(2, page.pageSize), 2)
  await act(() => page.onChange(1, 100), 1)
  await act(() => page.onChange(2, page.pageSize), 2)
  account.value = '456'
  await act(account.change, 1)
  field('archive-desc').checked = false
  await act(order.change, 1)
  assert.deepEqual(calls, [
    '/api/archives/123/preview?page=1&pageSize=20&order=asc',
    '/api/archives/123/preview?page=2&pageSize=20&order=asc',
    '/api/archives/123/preview?page=1&pageSize=20&order=desc',
    '/api/archives/123/preview?page=2&pageSize=20&order=desc',
    '/api/archives/123/preview?page=1&pageSize=100&order=desc',
    '/api/archives/123/preview?page=2&pageSize=100&order=desc',
    '/api/archives/456/preview?page=1&pageSize=100&order=desc',
    '/api/archives/456/preview?page=1&pageSize=100&order=asc',
  ])
})

async function loadArchiveSearch() {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const create = browser.document.createElement
  browser.document.createElement = tag => ({ ...create(), tag })
  const account = field('archive-user')
  account.value = '123'
  browser.enableArchiveControls(true)
  field('archive-list').replaceChildren = field('archive-list').append = () => {}
  const results = field('archive-results')
  results.replaceChildren = (...items) => { results.children = items }
  results.querySelector = () => null
  const toggle = field('archive-search-toggle')
  toggle.setAttribute = (name, value) => { toggle[name] = value }
  return {
    browser, field, account, results, toggle, query: field('archive-query'),
    submit: field('archive-search-submit'), status: field('archive-search-status'),
  }
}

test('档案改词和切换账号会取消请求，迟到的结果不能覆盖新搜索', async () => {
  const { browser, account, results, toggle, query, submit, status } = await loadArchiveSearch()
  const calls = []
  browser.fetch = (path, { signal }) => {
    if (path.includes('/preview?')) return Response.json({ html: '', total: 0, page: 1, pageSize: 20 })
    const { promise, resolve } = Promise.withResolvers()
    calls.push({ path, signal, finish: results => resolve(Response.json({ results })) })
    return promise // 模拟后端已发出响应，即使前端取消请求仍可能返回。
  }
  query.value = 'one'
  const first = browser.searchPosts()
  assert.equal(submit.disabled, true)
  query.value = 'two'
  query.input()
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(query.value, 'two')
  assert.equal(submit.disabled, false)
  const second = browser.searchPosts()
  calls[0].finish([])
  await first
  assert.equal(submit.disabled, true)
  assert.match(status.textContent, /正在搜索/)
  account.value = '456'
  account.change()
  assert.equal(calls[1].signal.aborted, true)
  assert.equal(query.value, '')
  assert.equal(status.textContent, '')
  assert.equal(submit.disabled, false)
  assert.equal(results.hidden, true)
  assert.equal(toggle.hidden, true)
  query.value = 'three'
  const third = browser.searchPosts()
  calls[2].finish([])
  await third
  calls[1].finish([{ id: '10', createdAt: 1, matches: [{ source: '正文', snippet: 'two' }] }])
  await second
  assert.match(status.textContent, /未找到/)
  assert.equal(results.hidden, true)
  assert.deepEqual(calls.map(call => call.path), [
    '/api/archives/123/search?q=one&order=asc',
    '/api/archives/123/search?q=two&order=asc',
    '/api/archives/456/search?q=three&order=asc',
  ])
})

test('档案按字面高亮多个关键词，切换排序重新搜索，点击按原始微博 ID 定位', async () => {
  const { browser, field, results, toggle, query, status } = await loadArchiveSearch()
  const id = '5148096201041967123'
  const hit = {
    id, createdAt: 1704067200,
    matches: [{ source: '转发原文', snippet: '<img src=x> a.b+ C++ AXB a.b' }],
  }
  const paths = []
  let location
  browser.fetch = async path => {
    paths.push(path)
    if (path.includes('/search?')) return Response.json({ results: [hit] })
    return Response.json({ html: 'preview', total: 55, page: path.includes('anchor=') ? 3 : 1, pageSize: 20 })
  }
  browser.showArchivePreview = (data, signal, anchor) => { location = { page: data.page, anchor } }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  query.value = '  A.B C++ A.B+  '
  field('archive-search').submit({ preventDefault() {} })
  await settle()
  assert.match(status.textContent, /从旧到新/)
  const line = results.children[0].children[1]
  assert.deepEqual(line.children.map(item => typeof item === 'string' ? item : [item.tag, item.textContent]), [
    ['strong', '转发原文'], '<img src=x> ', ['mark', 'a.b+'], ' ', ['mark', 'C++'], ' AXB ', ['mark', 'a.b'], '',
  ])
  field('archive-desc').checked = true
  field('archive-order').change()
  await settle()
  assert.match(status.textContent, /从新到旧/)
  assert.equal(results.hidden, false)
  const button = results.children[0]
  button.click()
  await settle()
  assert.equal(button['aria-current'], 'true')
  assert.equal(results.hidden, true)
  assert.equal(toggle['aria-expanded'], 'false')
  assert.deepEqual(location, { page: 3, anchor: id })
  assert.equal(field('archive-paging').current, 3)
  toggle.click()
  assert.equal(results.hidden, false)
  assert.deepEqual(paths, [
    '/api/archives/123/search?q=A.B%20C%2B%2B%20A.B%2B&order=asc',
    '/api/archives/123/preview?page=1&pageSize=20&order=desc',
    '/api/archives/123/search?q=A.B%20C%2B%2B%20A.B%2B&order=desc',
    '/api/archives/123/preview?anchor=' + id + '&pageSize=20&order=desc',
  ])
})

test('空档案可直接导入 JSON，自动打开导入账号，按日期保存该账号', async () => {
  const { browser, field } = await loadForm()
  const settle = () => new Promise(resolve => setImmediate(resolve))
  enableMarkup(browser)
  new Script("view = 'archives'").runInContext(browser)
  const account = field('archive-user')
  account.replaceChildren = (...options) => { account.options = options; account.value = options[0]?.value || '' }
  account.append = () => {}
  field('archive-list').replaceChildren = field('archive-list').append = () => {}
  const file = new File(['{}'], '旧版档案.json', { type: 'application/json' })
  const scope = field('archive-file')
  const dialog = field('export-json-dialog')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  let users = []
  const saves = []
  browser.saveArchive = async request => saves.push({ ...request })
  browser.fetch = async (path, options) => {
    if (path === '/api/archives') return Response.json({ users })
    if (path === '/api/archives/import') {
      assert.equal(options.body, file)
      assert.equal(options.method, 'POST')
      users = [{ id: '123' }, { id: '456', screen_name: '档案甲' }]
      return Response.json({ accounts: 1, firstUid: '456', imported: 5, skipped: 2 })
    }
    if (path === '/api/archives/456/export-count?from=&to=') return Response.json({ total: 5 })
    if (path === '/api/archives/456/export-count?from=2024-02-29&to=2024-02-29') return Response.json({ total: 2 })
    assert.match(path, /^\/api\/archives\/456\/preview\?page=1&/)
    return Response.json({ html: '', total: 5, page: 1, pageSize: 20 })
  }
  await browser.listArchives()
  assert.equal(field('export-json').disabled, true)
  scope.files = [file]
  scope.change()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(field('notice').textContent, /新增 5 条微博，跳过 2 条/)
  assert.equal(scope.value, '')
  assert.equal(account.value, '456')
  assert.equal(field('export-json').disabled, false)
  account.selectedOptions = [account.options[1]]
  field('export-json').click()
  await settle()
  assert.ok(dialog.open)
  assert.equal(field('export-json-account').textContent, '档案甲 · 456')
  assert.equal(field('export-json-count').textContent, '共 5 条')
  assert.equal(field('json-advanced').checked, false)
  assert.equal(field('json-options').hidden, true)
  assert.equal(field('json-options').disabled, true)
  field('json-advanced').checked = true
  await field('json-advanced').change()
  assert.equal(field('json-options').hidden, false)
  assert.equal(field('json-options').disabled, false)
  field('json-from').value = '2024-03-01'
  field('json-to').value = '2024-02-29'
  await field('json-to').input()
  await browser.exportArchiveFile()
  assert.equal(saves.length, 0)
  assert.equal(field('export-json-error').hidden, false)
  field('json-from').value = '2024-02-29'
  await field('json-from').input()
  assert.equal(field('export-json-error').hidden, true)
  assert.equal(field('export-json-count').textContent, '共 2 条')
  await browser.exportArchiveFile()
  assert.equal(dialog.open, false)
  assert.deepEqual(saves, [{
    type: 'stablog:save-json', uid: '456', from: '2024-02-29', to: '2024-02-29', total: 2,
  }])
})

test('JSON 导出只显示最新范围的条数，取消高级选项和重新打开时都导出全部', async () => {
  const { browser, field } = await loadForm()
  const dialog = field('export-json-dialog')
  dialog.showModal = () => { dialog.open = true }
  const onClose = dialog.close
  dialog.close = () => { dialog.open = false; onClose() }
  const advanced = field('json-advanced')
  const start = field('json-from')
  const count = field('export-json-count')
  const save = field('save-json')
  const saves = []
  const settle = () => new Promise(resolve => setImmediate(resolve))
  Object.assign(field('archive-user'), { value: '456', selectedOptions: [{ textContent: '档案甲 · 456' }] })
  browser.saveArchive = async request => saves.push({ ...request })
  let release, staleSignal
  browser.fetch = async (path, { signal }) => {
    if (path.endsWith('from=&to=')) return Response.json({ total: 61199 })
    if (path.endsWith('from=2024-01-01&to=')) {
      staleSignal = signal
      return new Promise(resolve => { release = resolve })
    }
    if (path.endsWith('from=2024-02-01&to=')) return Response.json({ total: 0 })
    return Response.json({ error: '无法读取档案' }, { status: 500 })
  }
  field('export-json').click()
  await settle()
  assert.equal(save.textContent, '保存文件')
  assert.equal(count.textContent, '共 61,199 条')
  advanced.checked = true
  await advanced.change()
  start.value = '2024-01-01'
  const stale = start.input()
  assert.equal(save.disabled, true)
  start.value = '2024-02-01'
  await start.input()
  assert.equal(staleSignal.aborted, true)
  release(Response.json({ total: 300 }))
  await stale
  assert.equal(count.textContent, '共 0 条')
  assert.equal(save.disabled, true)
  assert.match(field('export-json-error').textContent, /没有微博/)
  start.value = '2024-03-01'
  await start.input()
  assert.equal(save.disabled, true)
  assert.equal(field('export-json-error').textContent, '无法读取档案')
  advanced.checked = false
  await advanced.change()
  assert.equal(field('json-options').hidden, true)
  assert.equal(count.textContent, '共 61,199 条')
  assert.equal(save.disabled, false)
  await browser.exportArchiveFile()
  assert.deepEqual(saves, [{ type: 'stablog:save-json', uid: '456', from: '', to: '', total: 61199 }])
  field('export-json').click()
  advanced.checked = true
  start.value = '2024-02-01'
  await start.input()
  field('cancel-export-json').click()
  field('export-json').click()
  await settle()
  assert.equal(advanced.checked, false)
  assert.equal(start.value, '')
  assert.equal(count.textContent, '共 61,199 条')
  assert.equal(save.disabled, false)
})

test('DSH 导出 JSON 隔离每次进度，关闭弹窗中止传输，重新导出可继续', async () => {
  const { browser, field } = await loadForm()
  const requests = []
  const parent = { postMessage: request => requests.push({ ...request }) }
  Object.assign(browser.window, { parent, setTimeout, clearTimeout })
  browser.crypto = crypto
  const dialog = field('export-json-dialog')
  dialog.showModal = () => {}
  const status = field('export-json-progress')
  const panel = field('json-progress-panel')
  const bar = field('json-progress-bar')
  const save = field('save-json')
  Object.assign(field('archive-user'), { value: '456', selectedOptions: [{ textContent: '档案甲 · 456' }] })
  browser.fetch = async () => Response.json({ total: 23597, filename: '档案甲-456.json' })
  const open = async () => {
    field('export-json').click()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(panel.hidden, true)
    assert.equal(save.disabled, false)
  }
  const send = (requestId, stage, source = parent) => browser.window.message({
    source, data: { requestId, type: 'stablog:save-progress', stage, processed: stage === 'saving' ? 23597 : 1000, total: 23597 },
  })
  await open()
  const first = browser.exportArchiveFile()
  const { requestId, filename } = requests[0]
  assert.equal(requests[0].total, 23597)
  assert.equal(filename, '档案甲-456.json')
  assert.equal(save.disabled, true)
  assert.match(status.textContent, /准备本地档案/)
  send(requestId, 'choosing', {})
  assert.match(status.textContent, /准备本地档案/)
  send(requestId, 'choosing')
  assert.match(status.textContent, /选择保存位置/)
  send(requestId, 'writing')
  assert.equal(status.textContent, '已读取 1,000 / 23,597 条')
  assert.equal(bar.value, 1000)
  assert.equal(bar.max, 23597)
  assert.equal(panel.hidden, false)
  field('cancel-export-json').click()
  await first
  assert.deepEqual(requests[1], { type: 'stablog:cancel-save', requestId })
  await open()
  const second = browser.exportArchiveFile()
  const current = requests[2].requestId
  send(requestId, 'writing')
  assert.match(status.textContent, /准备本地档案/)
  send(current, 'saving')
  assert.match(status.textContent, /DSH 的保存对话框/)
  assert.match(status.textContent, /已读取 23,597 \/ 23,597 条/)
  assert.equal(bar.value, 23597)
  browser.window.message({ source: parent, data: { type: 'stablog:save-result', requestId: current, status: 'saved' } })
  await second
  assert.equal(requests.length, 3)
  assert.equal(panel.hidden, true)
})

test('独立工作台按统计结果选择 JSON 保存位置，取消时不读正文，确认后流式写入', async () => {
  const { browser, field } = await loadForm()
  const request = { type: 'stablog:save-json', uid: '456', from: '', to: '', filename: '档案甲-456.json' }
  browser.window.parent = browser.window
  const calls = []
  const progress = []
  const bar = field('json-progress-bar')
  Object.defineProperty(bar, 'value', { set(value) { progress.push(value) } })
  const input = Buffer.from('{"export_data":{"456":{"record_list":[\n' + Array.from({ length: 2357 }, (_, id) =>
    JSON.stringify({ id, text: '换行\n😀测试' })).join(',\n') + '\n]}}}\n')
  const chunks = []
  browser.fetch = async path => {
    calls.push(path)
    const response = new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < input.length; i += 231) controller.enqueue(input.subarray(i, i + 231))
        controller.close()
      },
    }), { headers: { 'x-stablog-record-count': '2357' } })
    response.blob = () => assert.fail('流式导出不能先读成 Blob')
    return response
  }
  browser.window.showSaveFilePicker = async () => { throw new DOMException('取消', 'AbortError') }
  await browser.saveArchive(request)
  assert.deepEqual(calls, [])
  browser.window.showSaveFilePicker = async ({ suggestedName }) => {
    calls.push(suggestedName)
    return { createWritable: () => new WritableStream({ write(chunk) { chunks.push(chunk) } }) }
  }
  await browser.saveArchive(request)
  assert.deepEqual(calls, [request.filename, '/api/archives/456/export?from=&to='])
  assert.deepEqual(progress, [0, 1000, 2000, 2357])
  assert.equal(bar.max, 2357)
  assert.deepEqual(Buffer.concat(chunks), input)
  assert.match(field('export-json-progress').textContent, /已读取 2,357 \/ 2,357 条，正在保存文件/)
  browser.fetch = async () => new Response(input.subarray(0, -3), { headers: { 'x-stablog-record-count': '2357' } })
  await assert.rejects(browser.saveArchive(request), /传输不完整/)
})

test('桌面版仅在选好保存位置后流式下载，取消或文件选择器不可用时不下载', async () => {
  const { browser } = await loadForm()
  const request = { type: 'stablog:save', jobId: 'test', id: '1-1-pdf', filename: '测试.pdf' }
  browser.window.stablogUpdater = { checkForUpdates: async () => {} }
  browser.window.parent = browser.window
  const calls = []
  browser.fetch = async path => { calls.push(path); return new Response('stream') }
  await assert.rejects(browser.saveArchive(request), /无法打开保存对话框/)
  browser.window.showSaveFilePicker = async () => { throw new DOMException('无权限', 'NotAllowedError') }
  await assert.rejects(browser.saveArchive(request), /无法打开保存对话框/)
  browser.window.showSaveFilePicker = async () => { throw new DOMException('取消', 'AbortError') }
  await browser.saveArchive(request)
  assert.deepEqual(calls, [])
  const chunks = []
  browser.window.showSaveFilePicker = async () => ({
    createWritable: () => new WritableStream({ write(chunk) { chunks.push(chunk) } }),
  })
  await browser.saveArchive(request)
  assert.equal(calls.length, 1)
  assert.equal(Buffer.concat(chunks).toString(), 'stream')
})

test('浏览器直接下载 JSON 使用本次导出响应中的完整文件名，只读取一次档案', async () => {
  const { browser } = await loadForm()
  const filename = '档案甲-456-从2024-02-29_00-00-00到2024-03-01_00-00-00-共5条-v1.0.0-稳部落数据导出记录.json'
  const requests = [], saved = []
  browser.window.parent = browser.window
  browser.window.setTimeout = callback => callback()
  browser.document.body = { append() {} }
  browser.document.createElement = () => ({ click() { saved.push(this.download) }, remove() {} })
  browser.fetch = async path => {
    requests.push(path)
    return Response.json({}, { headers: { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(filename) } })
  }
  await browser.saveArchive({ type: 'stablog:save-json', uid: '456', from: '', to: '' })
  assert.deepEqual(requests, ['/api/archives/456/export?from=&to='])
  assert.deepEqual(saved, [filename])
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

test('Markdown 仅响应用户点击复制原文，剪贴板不可用时切换并选中原文', async () => {
  const { browser } = await loadForm()
  const copied = []
  let selected, reset
  browser.window.setTimeout = handler => { reset = handler }
  browser.navigator = { userActivation: { isActive: true }, clipboard: { writeText: async text => copied.push(text) } }
  const toggle = { checked: false }
  const source = {
    textContent: '# 标题\n\n> 引用',
    ownerDocument: { getSelection: () => ({ selectAllChildren: node => { selected = node } }) },
  }
  const card = { querySelector: selector => ({ '.weibo-markdown-source': source, '.weibo-markdown-switch': toggle })[selector] }
  const button = { isConnected: true, closest: selector => selector === '.weibo-markdown' && card }
  const target = { closest: selector => selector === 'button.weibo-markdown-copy' && button }
  const click = isTrusted => browser.openArchiveLink({ type: 'click', isTrusted, target })
  click(false)
  assert.deepEqual(copied, [])
  click(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(copied, [source.textContent])
  assert.equal(button.textContent, '已复制')
  assert.equal(toggle.checked, false)
  reset()
  delete browser.navigator.clipboard
  click(true)
  assert.equal(toggle.checked, true)
  assert.equal(selected, source)
  assert.equal(button.textContent, '请手动复制')
})

test('档案等沙箱样式加载完再挂载卡片，忽略 about:blank 和已离开的页面', async () => {
  const { browser, field } = await loadForm()
  let frame
  browser.document.createElement = () => ({
    setAttribute() {}, addEventListener(event, fn) { this[event] = fn },
    removeEventListener(event, fn) { if (fn === this[event]) delete this[event] },
  })
  const mounted = []
  browser.mountArchiveList = (preview, signal, anchor) => { mounted.push({ preview, anchor }); return () => {} }
  const list = field('archive-list')
  list.replaceChildren = () => {}
  list.append = element => { frame = element; frame.isConnected = true }
  const controller = new AbortController()
  browser.showArchivePreview({ html: '<body></body>' }, controller.signal, '5148096201041967123')
  frame.contentDocument = { URL: 'about:blank', readyState: 'complete', body: {} }
  frame.load()
  const listeners = []
  const body = { addEventListener: name => listeners.push(name) }
  frame.contentDocument = { URL: 'about:srcdoc', readyState: 'interactive', body }
  assert.deepEqual(listeners, [])
  frame.load()
  assert.deepEqual(listeners, ['click', 'auxclick', 'keydown'])
  assert.deepEqual(mounted, [{ preview: frame.contentDocument, anchor: '5148096201041967123' }])
  assert.equal(frame.height, undefined, '预览不再随整页内容撑高')
  assert.equal(frame.load, undefined)
  browser.showArchivePreview({ html: '<body></body>' }, controller.signal)
  frame.contentDocument = { URL: 'about:srcdoc', body }
  controller.abort()
  frame.load()
  assert.equal(mounted.length, 1)
})

test('预览只挂载附近卡片，保持离屏行高，正文更新覆盖已挂载和未挂载的卡片', async () => {
  const { browser } = await loadForm()
  let notify, disconnected
  const observed = []
  browser.IntersectionObserver = class {
    constructor(change, options) {
      notify = change
      assert.equal(options.root, preview)
    }
    observe(row) { observed.push(row) }
    disconnect() { disconnected = true }
  }
  function slot() {
    return {
      offsetTop: 1300, style: {},
      append(item) {
        if (item.parent) item.parent.firstChild = null
        item.parent = this
        this.firstChild = item
      },
    }
  }
  function card(id) {
    return {
      dataset: { postId: String(id) }, classList: { add(value) { this.value = value } },
      focus(options) { this.focused = options.preventScroll },
      replaceWith(next) { this.parent.append(next) },
    }
  }
  const cards = Array.from({ length: 100 }, (_, i) => card(i + 1))
  for (const item of cards) slot().append(item)
  const template = {
    content: { ...slot(), querySelectorAll: () => cards },
    replaceWith(...rows) { assert.deepEqual(rows, observed) },
  }
  const changes = [card(50), card(51), card(100)]
  const preview = {
    scrollingElement: { scrollTop: 0 },
    querySelector: () => template,
    createElement: tag => tag === 'div' ? slot() : { content: { querySelectorAll: () => changes } },
  }
  const controller = new AbortController()
  const update = browser.mountArchiveList(preview, controller.signal, '50')
  assert.equal(observed.length, 100)
  assert.equal(observed.filter(row => row.firstChild).length, 1)
  assert.equal(observed[49].firstChild, cards[49])
  assert.equal(cards[49].classList.value, 'archive-target')
  assert.equal(cards[49].focused, true)
  assert.equal(preview.scrollingElement.scrollTop, 1288)
  const intersect = (number, isIntersecting) => notify([{
    target: observed[number - 1], isIntersecting, boundingClientRect: { height: 812 },
  }])
  preview.scrollingElement.scrollTop = 3000
  intersect(50, false)
  intersect(51, true)
  assert.equal(observed[49].style.height, '812px')
  assert.equal(observed[49].firstChild, null)
  update('服务器已排版的卡片')
  assert.equal(observed[50].firstChild, changes[1])
  assert.ok(!observed[99].firstChild)
  intersect(100, true)
  intersect(50, true)
  assert.equal(observed[99].firstChild, changes[2])
  assert.equal(observed[49].firstChild, changes[0])
  assert.equal(observed[49].style.height, '')
  assert.equal(preview.scrollingElement.scrollTop, 3000)
  controller.abort()
  assert.ok(disconnected)
  intersect(2, true)
  assert.ok(!observed[1].firstChild)
})

test('任务头像使用首个账号的本地图片，缺图和加载失败时保留首字', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const first = { uid: '42', screenName: '小林' }
  const second = { uid: '43', screenName: '阿梨', avatarUrl: '/archive-images/' + 'b'.repeat(64) }
  const render = target => browser.jobItem({
    id: 'job-avatar', phase: 'html', status: 'complete', config: { isSkipFetch: true, exportPdf: true },
    targets: [target, second], artifacts: [],
  }).children[0].children[0]
  assert.equal(render(first).children.length, 0)
  const avatarUrl = '/archive-images/' + 'a'.repeat(64)
  const avatar = render({ ...first, avatarUrl })
  const image = avatar.querySelector('img')
  assert.equal(image.src, avatarUrl)
  image.remove = () => avatar.children.pop()
  image.error()
  assert.equal(avatar.children.length, 0)
  assert.equal(avatar.textContent, '小')
})

function enableMarkup(browser) {
  function element(localName) {
    return {
      localName,
      focus() { browser.document.activeElement = this },
      contains(target) { return this === target || this.children.includes(target) },
      querySelector(name) { return this.children.find(item => item.localName === name) },
      style: { setProperty(key, value) { this[key] = value } },
      dataset: {}, children: [], setAttribute(name, value) { this[name] = value },
      addEventListener(event, handler) { this[event] = handler },
      append(...children) { this.children.push(...children) },
      prepend(...children) { this.children.unshift(...children) },
      closest() { return null },
    }
  }
  browser.document.createElement = element
  browser.document.createDocumentFragment = element
}

function fileButtons(container, kind) {
  return container.children.filter(row => row.className === 'download')
    .flatMap(row => row.children[1].children)
    .filter(button => !kind || button.className.includes('download-' + kind))
}

test('HTML 目录单卷只打开，含 HTML 的多卷任务可打开任务文件夹，无需重新打包', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const html = { id: '42-1', filename: '电子书-HTML-第001卷' }
  const pdf = { id: '42-1-pdf', filename: '电子书.pdf' }
  const md = { id: '42-1-md', filename: '电子书.md' }
  const card = artifacts => browser.jobItem({
    id: 'mixed', phase: 'html', status: 'complete', targets: [{ uid: '42' }], config: { isSkipFetch: true }, artifacts,
  })
  const folder = item => item.children.find(button => button.textContent === '打开任务文件夹')
  const calls = []
  browser.fetch = async (path, options) => {
    calls.push([path, options.method, options.body, options.headers.has('x-stablog-session')])
    return Response.json({ opened: true })
  }
  const single = card([html])
  assert.equal(folder(single), undefined)
  assert.deepEqual(fileButtons(single).map(button => button.textContent), ['打开'])
  fileButtons(single)[0].click()
  await new Promise(resolve => setImmediate(resolve))
  assert.match(field('notice').textContent, /index\.html/)
  const mixed = card([html, md, pdf])
  assert.deepEqual(fileButtons(mixed).map(button => button.textContent), ['打开', '保存文件', '打开', '保存文件', '打开'])
  assert.equal(mixed.children.some(button => button.textContent === '保存全部'), false)
  folder(mixed).click()
  assert.deepEqual(calls, [
    ['/api/artifacts/mixed/42-1/open', 'POST', undefined, true],
    ['/api/artifacts/mixed/all/folder', 'POST', undefined, true],
  ])
  assert.ok(folder(card([{ ...html, filename: '旧版.zip' }, pdf])))
  assert.ok(card([pdf, md]).children.some(button => button.textContent === '保存全部'))
})

test('单卷打开只提交任务和文件 ID，轮询保留焦点和忙碌状态，文件移走后仍可重试', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  new Script("view = 'jobs'").runInContext(browser)
  const list = field('job-list')
  list.replaceChildren = field('log-jobs').replaceChildren = function (...items) { this.children = items }
  list.querySelectorAll = () => fileButtons(list.children[0])
  const artifacts = [
    { id: '42-1', filename: '电子书.zip' },
    { id: '42-1-md', filename: '纯文本.md' },
    { id: '42-1-pdf', filename: '电子书.pdf' },
  ]
  const job = { id: 'export', phase: 'html', status: 'complete', targets: [{ uid: '42' }], config: { isSkipFetch: true }, artifacts }
  const calls = []
  const pending = Promise.withResolvers()
  browser.fetch = async (path, options) => {
    calls.push([path, options.method, options.body, options.headers.has('x-stablog-session')])
    if (calls.length === 1) return pending.promise
    return Response.json({ opened: true })
  }
  browser.updateJobs([job])
  const controls = () => fileButtons(list.children[0], 'open')
  assert.deepEqual(fileButtons(list.children[0]).map(button => button.textContent),
    ['保存文件', '打开', '保存文件', '打开', '保存文件', '打开'])
  assert.deepEqual(controls().map(button => button['aria-label']), artifacts.map(file => '打开 ' + file.filename))
  assert.ok(controls().every(button => button.type === 'button' && button.textContent === '打开'))
  controls()[1].focus()
  browser.updateJobs([{ ...job, status: 'needs_rescan' }])
  assert.equal(browser.document.activeElement, controls()[1])
  controls()[0].click()
  browser.updateJobs([job])
  assert.equal(controls()[0].disabled, true)
  assert.ok(!fileButtons(list.children[0], 'save')[0].disabled)
  controls()[0].click()
  assert.equal(calls.length, 1)
  pending.resolve(Response.json({ error: '导出文件已移走' }, { status: 404 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controls()[0].disabled, false)
  assert.match(field('notice').textContent, /导出文件已移走/)
  for (const button of controls()) button.click()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [artifacts[0], ...artifacts].map(file => [
    '/api/artifacts/export/' + file.id + '/open', 'POST', undefined, true,
  ]))
  assert.equal(field('notice').dataset.error, 'false')
})

test('备份配置和任务中心可以提前打开或保存最新 PDF，剩余文件可展开，不重复展示当前卷', async () => {
  const { browser, field } = await loadForm()
  enableMarkup(browser)
  const running = field('running-list')
  running.replaceChildren = field('log-jobs').replaceChildren = function (...items) { this.children = items }
  const artifacts = [1, 2, 3, 4].map(n => ({ id: '42-' + n + '-pdf', filename: `已生成第${n}卷.pdf` }))
  artifacts.push({ id: '42-1-md', filename: '纯文本.md' })
  const job = {
    id: 'active', phase: 'html', status: 'running', targets: [{ uid: '42' }],
    config: { isSkipFetch: true, exportPdf: true, exportMarkdown: true, pdfVolumeSizeMb: 500 },
    artifacts, exportProgress: { stage: 'pdf', pdfProcessed: 19140, pdfTotal: 61199, pdfVolumes: 4,
      latestPdfId: '42-4-pdf', pdfPart: { number: 5, posts: 1200, estimatedBytes: 123456789, writing: false } },
  }
  const saved = []
  browser.saveArchive = async request => saved.push(request.id)
  browser.updateJobs([job])
  const card = running.children[0]
  const direct = fileButtons(card, 'save')
  assert.deepEqual(fileButtons(card, 'open').map(button => button['aria-label']), ['打开 已生成第4卷.pdf'])
  assert.deepEqual(direct.map(button => button['aria-label']), ['保存文件 已生成第4卷.pdf'])
  direct[0].click()
  assert.deepEqual(saved, ['42-4-pdf'])
  const list = card.children.find(child => child.className === 'download-list')
  assert.equal(list.children[0].textContent, '其他已生成文件（4 个）')
  list.open = true
  list.toggle()
  assert.deepEqual(fileButtons(list, 'save').map(btn => btn.dataset.filename), ['纯文本.md', '已生成第1卷.pdf', '已生成第2卷.pdf', '已生成第3卷.pdf'])
  new Script("view = 'jobs'").runInContext(browser)
  assert.ok(fileButtons(browser.jobItem(job), 'save').some(button => button['aria-label'] === '保存文件 已生成第4卷.pdf'))
})

test('导出结束后可一次保存全部，多卷列表按卷号排序并记住展开状态', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const artifacts = [12, 1, 5, 2, 10].map(n => ({ id: '42-' + n + '-pdf', filename: `第${n}卷-50条-2026-01-03.pdf` }))
  const job = {
    id: 'export', phase: 'html', status: 'complete', createdAt: Date.parse('2026-12-12T09:07:00+08:00'),
    targets: [{ uid: '42', screenName: '测试/账号', stage: 'complete' }], config: { isSkipFetch: true }, artifacts,
  }
  const render = overrides => browser.jobItem({ ...job, ...overrides }).children
  const all = overrides => render(overrides).find(button => button['aria-label']?.startsWith('保存全部'))
  const list = () => render().find(node => node.className === 'download-list')
  const calls = []
  browser.saveArchive = async request => calls.push({ ...request })
  for (const status of ['running', 'paused', 'failed']) assert.equal(all({ status }), undefined)
  assert.equal(all({ artifacts: artifacts.slice(0, 1) }), undefined)
  assert.ok(all({ status: 'needs_rescan' }))
  assert.ok(all({ artifacts: artifacts.slice(0, 2) }))
  all().click()
  assert.deepEqual(calls, [{
    type: 'stablog:save', jobId: 'export', id: 'all', filename: '测试_账号-全部分卷-2026-12-12_0907.zip',
  }])
  const collapsed = list()
  assert.equal(collapsed.open, false)
  assert.equal(collapsed.children.length, 1)
  collapsed.open = true
  collapsed.toggle()
  const refreshed = list()
  assert.equal(refreshed.open, true)
  assert.deepEqual(refreshed.children.slice(1).map(button => button.children[0].textContent),
    [1, 2, 5, 10, 12].map(n => `第${n}卷-50条-2026-01-03.pdf`))
  assert.equal(fileButtons(refreshed, 'open').length, 5)
  fileButtons(refreshed, 'save')[1].click()
  assert.equal(calls.at(-1).id, '42-2-pdf')
  refreshed.open = false
  refreshed.toggle()
  assert.equal(list().open, false)
})

test('保存期间更新卷名时保持按钮禁用，下一次保存采用含 UID 和总卷数的完整新名称', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const first = 'petriv(1401902522)-微博整理-第001卷-908条-(2019-05-28~2022-09-08)_推荐使用多看阅读打开.pdf'
  const final = 'petriv(1401902522)-微博整理-第001卷(共003卷)-908条-(2019-05-28~2022-09-08)_推荐使用多看阅读打开.pdf'
  const render = (status, filename) => fileButtons(browser.jobItem({
    id: 'export', phase: 'html', status, targets: [{ uid: '1401902522', screenName: 'petriv' }],
    config: { isSkipFetch: true, exportPdf: true, exportHtml: false },
    artifacts: [{ id: '1401902522-1-pdf', filename }],
  }), 'save')[0]
  const pending = Promise.withResolvers()
  const saved = []
  browser.saveArchive = async request => { saved.push(request.filename); await pending.promise }
  const running = render('running', first)
  running.click()
  const completed = render('complete', final)
  assert.equal(completed.disabled, true)
  assert.equal(completed.dataset.filename, final)
  assert.equal(completed['aria-label'], '保存文件 ' + final)
  completed.click()
  assert.deepEqual(saved, [first])
  pending.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(completed.disabled, false)
  completed.click()
  assert.deepEqual(saved, [first, final])
})

test('独立工作台保存全部时流式写入系统所选文件，用户取消时不请求下载', async () => {
  const { browser } = await loadForm()
  browser.window.parent = browser.window
  const request = { type: 'stablog:save', jobId: 'job', id: 'all', filename: '整套.zip' }
  const reads = [], chunks = []
  browser.fetch = async path => {
    reads.push(path)
    const response = new Response('packed')
    response.blob = () => assert.fail('不应先将整包读成 Blob')
    return response
  }
  browser.window.showSaveFilePicker = async () => { throw new DOMException('取消', 'AbortError') }
  await browser.saveArchive(request)
  assert.deepEqual(reads, [])
  browser.window.showSaveFilePicker = async ({ suggestedName }) => {
    assert.equal(suggestedName, request.filename)
    return { createWritable: () => new WritableStream({ write(chunk) { chunks.push(Buffer.from(chunk)) } }) }
  }
  await browser.saveArchive(request)
  assert.deepEqual(reads, ['/api/artifacts/job/all'])
  assert.equal(Buffer.concat(chunks).toString(), 'packed')
})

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
  assert.equal(values[6].children[0].textContent, '本次失败 1')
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
  const job = { id: 'example', phase: 'html', status: 'complete', targets: [target], artifacts: [], config, pendingErrors: 1 }
  const actions = entry => browser.jobItem(entry).children.at(-1).children
  const retry = entry => actions(entry).find(button => button.textContent === '重试失败详情（1 条）')
  const calls = []
  browser.post = async (...args) => { calls.push(args) }
  browser.refreshState = async () => {}
  const card = browser.jobItem(job)
  assert.equal(card.dataset.group, 'issue')
  assert.equal(card.children.at(-1).children[0].textContent, '任务明细')
  assert.ok(retry(job))
  assert.ok(retry({ ...job, status: 'needs_rescan' }))
  assert.ok(!retry({ ...job, status: 'running', phase: 'fetch' }))
  const generating = { ...job, status: 'running' }
  const button = retry(generating)
  assert.match(button.title, /抓取任务依次执行，无需等待/)
  assert.ok(retry({ ...job, status: 'queued' }))
  button.click()
  button.click()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [['/api/jobs/example/retry-details']])
  new Script("currentJobs = [{ config: { retryDetailOf: 'example' }, status: 'queued' }]").runInContext(browser)
  assert.ok(actions(generating).find(button => button.textContent === '详情重试已排队').disabled)
  new Script("currentJobs[0].status = 'running'").runInContext(browser)
  assert.ok(actions(job).find(button => button.textContent === '正在重试详情').disabled)
  new Script("currentJobs[0].phase = 'html'").runInContext(browser)
  assert.ok(actions(job).find(button => button.textContent === '重试任务导出中').disabled)
  new Script("currentJobs[0].status = 'queued'").runInContext(browser)
  assert.ok(actions(job).find(button => button.textContent === '重试任务等待导出').disabled)
  new Script('currentJobs = []').runInContext(browser)
  assert.ok(actions({ ...job, status: 'failed' }).some(button => button.textContent === '重试任务'))
  assert.equal(config.onlyRetry, false)
  const resolved = browser.jobItem({ ...job, pendingErrors: 0 })
  assert.equal(resolved.dataset.group, 'complete')
  assert.ok(!retry({ ...job, pendingErrors: 0 }))
  assert.ok(resolved.children.some(child => child.textContent?.includes('后续任务已处理这些详情')))
})

test('HTML 和 PDF 分阶段展示进度，暂停、失败和完成时保留真实统计', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const create = browser.document.createElement
  browser.document.createElement = tag => ({ ...create(), tag, classList: { add() {} } })
  const job = {
    id: 'export', phase: 'html', status: 'running', targets: [{ uid: '42', stage: 'complete' }],
    config: { isSkipFetch: true, exportHtml: true, exportPdf: false }, artifacts: [], pendingErrors: 0,
  }
  const progress = {
    stage: 'preparing', pages: 7, total: 100, downloaded: 0, cached: 0, failed: 0,
    volumes: 3, completedVolumes: 1, reusedVolumes: 1,
  }
  function render(delta, overrides = {}) {
    const card = browser.jobItem({ ...job, exportProgress: { ...progress, ...delta }, ...overrides })
    const section = card.children.find(child => child.className === 'export-progress')
    const texts = node => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean)
    return {
      text: section ? texts(section).join(' ') : '',
      bar: section?.children.find(child => child.tag === 'progress'),
      card: texts(card).join(' '),
      downloads: fileButtons(card, 'save'),
    }
  }
  const preparing = render({})
  assert.match(preparing.text, /整理微博.*已整理 7 页/)
  assert.doesNotMatch(preparing.text, /%|\/ 100/)
  assert.equal(preparing.bar.value, undefined)
  assert.equal(render({}, { status: 'paused' }).bar, undefined)

  const images = { stage: 'images', downloaded: 30, cached: 12, failed: 2 }
  for (const status of ['running', 'paused', 'failed']) {
    const result = render(images, { status })
    assert.equal(result.bar['aria-label'], '处理图片')
    assert.equal(result.bar.value, 44)
    assert.equal(result.bar.max, 100)
    assert.match(result.text, /已处理 44 \/ 100 张 · 44%/)
    assert.match(result.text, /新下载 30 张.*使用缓存 12 张.*失败 2 张/)
    assert.match(result.text, /HTML 已完成 1 \/ 3 卷（复用 1 卷）/)
    if (status !== 'running') assert.doesNotMatch(result.card, /正在/)
  }
  const packing = render({ ...images, stage: 'packing', downloaded: 86, completedVolumes: 2 })
  assert.equal(packing.bar['aria-label'], '生成 HTML')
  assert.equal(packing.bar.value, 2)
  assert.equal(packing.bar.max, 3)
  assert.match(packing.text, /已完成 2 \/ 3 卷.*图片已处理 100 \/ 100 张/)
  assert.doesNotMatch(packing.text, /正在下载后续图片/)
  for (const stage of ['packing', 'pdf']) {
    assert.match(render({ ...images, stage }).text, /图片已处理 44 \/ 100 张.*正在下载后续图片/)
    assert.doesNotMatch(render({ ...images, stage }, { status: 'paused' }).text, /正在下载后续图片/)
  }
  const noImages = render({ stage: 'packing', total: 0 })
  assert.equal(noImages.bar.max, 3)
  assert.doesNotMatch(noImages.text, /图片|下载|NaN|Infinity/)

  const finished = { status: 'complete', artifacts: [1, 2, 3].map(n => ({ filename: '微博-HTML-' + n, id: '42-' + n })) }
  const completed = { ...images, stage: 'complete', downloaded: 86, completedVolumes: 3 }
  const summary = render(completed, finished)
  assert.equal(summary.bar, undefined)
  assert.match(summary.text, /HTML 共 3 卷（复用 1 卷）.*图片 100 张.*新下载 86 张.*使用缓存 12 张.*失败 2 张/)
  assert.match(summary.card, /从本地数据导出 HTML.*打开任务文件夹.*微博-HTML-1 打开/)
  assert.doesNotMatch(summary.card, /PDF|保存全部|保存文件/)
  const reused = render({ stage: 'complete', total: 0, completedVolumes: 3, reusedVolumes: 3 }, finished)
  assert.equal(reused.text, 'HTML 共 3 卷（复用 3 卷）')
  const empty = render({ stage: 'complete', total: 0, volumes: 0, completedVolumes: 0, reusedVolumes: 0 }, { status: 'complete' })
  assert.equal(empty.text, '')
  assert.match(empty.card, /未生成文件/)
  assert.equal(render(images, { phase: 'fetch' }).text, '')

  const pdfConfig = { config: { ...job.config, exportPdf: true } }
  const pdf = { ...images, stage: 'pdf', pdfTotal: 123, pdfProcessed: 50, reusedPdfs: 2 }
  const typesetting = render(pdf, pdfConfig)
  assert.match(typesetting.card, /正在生成 PDF/)
  assert.match(typesetting.text, /已排版 50 \/ 123 条微博/)
  assert.doesNotMatch(typesetting.text, /页/)
  assert.match(typesetting.text, /已导出 1 \/ 3 卷.*复用 HTML 1 卷.*复用 PDF 2 卷/)
  assert.equal(typesetting.bar.value, 50)
  assert.equal(typesetting.bar.max, 123)
  const part = { number: 3, posts: 50, estimatedBytes: 123456789, writing: false }
  assert.match(render({ ...pdf, pdfPart: part }, pdfConfig).text, /第 3 卷 · 50 条 · 预估 123.5 MB（上限 250 MB）/)
  const yearConfig = { ...pdfConfig.config, volumeSplitBy: 'year' }
  assert.match(render({ ...pdf, pdfPart: part }, { config: yearConfig }).text, /上限 5000 MB/)
  assert.match(render({ ...pdf, pdfPart: part }, { config: { ...yearConfig, pdfVolumeSizeMb: 500 } }).text, /上限 500 MB/)
  assert.match(render({ ...pdf, pdfPart: { ...part, writing: true } }, pdfConfig).text, /正在写入第 3 卷，完成后即可保存/)
  assert.equal(render({ ...pdf, stage: 'packing' }, pdfConfig).bar.max, 3)
  const downloads = render({ ...pdf, stage: 'complete', pdfProcessed: 123, completedVolumes: 1, reusedPdfs: 1, pdfVolumes: 1 }, {
    ...pdfConfig, status: 'complete', artifacts: [{ filename: '微博.zip', id: '42-1' }, { filename: '微博.pdf', id: '42-1-pdf' }],
  })
  assert.match(downloads.text, /PDF 共 1 卷（复用 1 卷）.*HTML 共 1 卷（复用 1 卷）/)
  assert.match(downloads.card, /从本地数据导出 PDF 和 HTML/)
  assert.match(downloads.card, /微博\.zip 保存文件 打开.*微博\.pdf 保存文件 打开/)
  const historical = render({ ...pdf, stage: 'complete', reusedVolumes: 0, reusedPdfs: 0 }, {
    status: 'complete', config: { isSkipFetch: true, exportPdf: true },
    artifacts: [finished.artifacts[0], ...[1, 2, 3, 4].map(n => ({ id: '42-' + n + '-pdf', filename: n + '.pdf' }))],
  })
  assert.match(historical.card, /从本地数据导出 PDF 和 HTML.*PDF 共 4 卷 HTML 共 1 卷.*打开任务文件夹.*分卷列表/)
  assert.doesNotMatch(historical.card, /打包为|ZIP/)
  const saved = []
  browser.saveArchive = async request => saved.push([request.type, request.jobId, request.id, request.filename])
  for (const button of downloads.downloads) button.click()
  assert.deepEqual(saved, [
    ['stablog:save', 'export', '42-1', '微博.zip'],
    ['stablog:save', 'export', '42-1-pdf', '微博.pdf'],
  ])

  const pdfOnly = { config: { ...job.config, exportHtml: false, exportPdf: true } }
  const single = { ...pdf, volumes: 0, completedVolumes: 0, reusedVolumes: 0, reusedPdfs: 0 }
  for (const stage of ['preparing', 'images', 'pdf']) {
    const preview = render({ ...single, stage, total: 0 }, pdfOnly)
    assert.match(preview.card, /从本地数据导出 PDF/)
    assert.doesNotMatch(preview.card, /HTML|ZIP|NaN|Infinity/)
  }
  const printed = render({ ...single, stage: 'complete', pdfVolumes: 1, reusedPdfs: 1 }, {
    ...pdfOnly, status: 'complete', artifacts: [{ filename: '微博.pdf', id: '42-1-pdf' }],
  })
  assert.match(printed.text, /PDF 共 1 卷（复用 1 卷）/)
  assert.match(printed.card, /微博\.pdf 保存文件 打开/)
  assert.doesNotMatch(printed.card, /HTML|ZIP|未生成文件/)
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

test('months covered by the parent first page show actual counts without claiming a new request or history hit', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const checkedAt = Date.parse('2025-02-01T16:20:00Z')
  const covered = {
    parentId: 1, kind: 'month', state: 'verified', fromParent: true, checkedAt, pages: 0, totalPages: 0, expected: null,
  }
  const task = { jobId: 'covered', uid: '123', status: 'running', expanded: new Map(), expandAll: true, ranges: [
    { id: 1, parentId: null, kind: 'year', startDate: '2024-01-01', endDate: '2024-12-31',
      state: 'split', pages: 1, expected: 60, observed: 20, checkedAt },
    { ...covered, id: 2, startDate: '2024-11-01', endDate: '2024-11-30', observed: 7 },
    { ...covered, id: 3, startDate: '2024-12-01', endDate: '2024-12-31', observed: 0 },
  ] }
  const [parent, november, december] = browser.rangeEntries(task).children
  assert.equal(parent.children[1].textContent, '已读首批')
  assert.deepEqual(november.children.slice(1, 5).map(cell => cell.textContent), ['首批已覆盖', '—', '7', '已完成'])
  assert.match(november.children[1].title, /上一级时段.*无需单独查询.*2025-02-02 00:20/)
  assert.equal(december.children[3].textContent, '0')
})

test('multi-year range trees use actual clipped dates and preserve the year when a split skips levels', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const range = (id, parentId, kind, startDate, endDate) => ({
    id, parentId, kind, startDate, endDate, state: 'merged', pages: 1, expected: 32, observed: 32,
  })
  const task = { jobId: 'multi', uid: '123', status: 'complete', expanded: new Map(), expandAll: true, ranges: [
    range(1, null, 'decade', '2015-09-16', '2024-09-25'),
    range(2, 1, 'threeYear', '2015-09-16', '2017-12-31'),
    range(3, 1, 'threeYear', '2018-01-01', '2020-12-31'),
    range(4, 1, 'threeYear', '2021-01-01', '2023-12-31'),
    range(5, 1, 'threeYear', '2024-01-01', '2024-09-25'),
    range(6, 2, 'quarter', '2015-09-16', '2015-09-30'),
    range(7, 2, 'quarter', '2015-10-01', '2015-12-31'),
    range(8, 2, 'month', '2016-02-01', '2016-02-29'),
    range(9, 3, 'year', '2018-01-01', '2018-12-31'),
    range(10, 9, 'halfYear', '2018-01-01', '2018-06-30'),
    range(11, 10, 'quarter', '2018-04-01', '2018-06-30'),
    range(12, 11, 'month', '2018-06-01', '2018-06-30'),
    range(13, 12, 'segment', '2018-06-22', '2018-06-28'),
    range(14, 13, 'day', '2018-06-25', '2018-06-25'),
  ] }
  const rows = browser.rangeEntries(task).children
  const row = id => rows.find(item => item.dataset.key === String(id))
  const dates = id => row(id).children[0].children.map(part => part.textContent)
  assert.deepEqual(dates(1), ['2015–2024 年', '2015-09-16 至 2024-09-25'])
  assert.deepEqual(dates(2), ['2015–2017 年', '2015-09-16 至 2017-12-31'])
  assert.deepEqual(dates(3), ['2018–2020 年'])
  assert.deepEqual(dates(5), ['2024 年 1–9 月', '1 月 1 日至 9 月 25 日'])
  assert.deepEqual(dates(6), ['2015 年 9 月 16–30 日'])
  assert.deepEqual(dates(7), ['2015 年 10–12 月'])
  assert.deepEqual(dates(8), ['2016 年 2 月'])
  assert.deepEqual(dates(9), ['2018 年'])
  assert.deepEqual(dates(10), ['1–6 月'])
  assert.deepEqual(dates(11), ['4–6 月'])
  assert.deepEqual(dates(12), ['6 月'])
  assert.deepEqual(dates(13), ['6 月 22–28 日'])
  assert.deepEqual(dates(14), ['6 月 25 日'])
  assert.equal(row(1).children[1].textContent, '4 段汇总')
  assert.equal(row(2).children[1].textContent, '3 段汇总')
  assert.equal(row(3).children[1].textContent, '按年汇总')
  assert.equal(row(11).children[1].textContent, '按月汇总')
  assert.equal(row(12).children[1].textContent, '按周汇总')
  assert.equal(row(13).children[1].textContent, '按天汇总')
  for (const id of [12, 13]) Object.assign(task.ranges[id - 1], { state: 'split', issue: '重复的微博 ID' })
  const pending = browser.rangeEntries(task).children
  assert.equal(pending.find(item => item.dataset.key === '12').children[1].textContent, '按周补查')
  assert.equal(pending.find(item => item.dataset.key === '13').children[1].textContent, '按天补查')
  assert.equal(row(14).style['--range-depth'], '7')
  assert.equal(row(14).children[0].title, '2018-06-25')
})

test('a merged parent with a count discrepancy stays complete and explains the difference even when collapsed', async () => {
  const { browser } = await loadForm()
  enableMarkup(browser)
  const base = { startDate: '2024-01-01', endDate: '2024-12-31', pages: 1, expected: 51, observed: 50 }
  const issue = '年度总数和各月合计不同，首批微博均已找到。'
  const task = { jobId: 'multi', uid: '123', status: 'complete', expanded: new Map(), expandAll: false, ranges: [
    { ...base, id: 1, parentId: null, kind: 'year', state: 'merged', issue },
    { ...base, id: 2, parentId: 1, kind: 'month', state: 'verified', endDate: '2024-01-31' },
  ] }
  const rows = browser.rangeEntries(task).children
  assert.equal(rows.length, 2)
  assert.equal(rows[0].children[4].textContent, '已完成')
  assert.equal(rows[0].children.at(-1).children.length, 0)
  assert.equal(rows[1].children[0].className, 'daily-difference')
  assert.equal(rows[1].children[0].textContent, issue)
  assert.equal(rows[1].children[0].colSpan, 6)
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
  assert.equal(field('days-details').textContent, '0 天')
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
  days[3].pendingDetails = 3
  browser.renderCalendar(task, days)
  assert.equal(field('days-pending').textContent, '0 天')
  assert.equal(field('days-details').textContent, '1 天')
  assert.equal(task.buttons.get('2024-02-26').dataset.state, 'details')
  assert.match(task.buttons.get('2024-02-26').title, /待补全 3 条微博/)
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

test('日志默认每 3 秒刷新，关闭后手动刷新可用且迟到的自动响应不会覆盖新内容', async () => {
  const markup = await readFile(new URL('../../dist/workbench/web/index.html', import.meta.url), 'utf8')
  const input = markup.match(/<input\b[^>]*id="auto-refresh-log"[^>]*>/)?.[0]
  assert.match(input, /\bchecked\b/)

  const { browser, field } = await loadForm()
  const toggle = field('auto-refresh-log')
  const refresh = field('refresh-log')
  toggle.checked = true
  toggle.disabled = refresh.disabled = false
  const timers = new Map()
  let serial = 0
  browser.window.setInterval = (tick, delay) => {
    timers.set(++serial, { tick, delay })
    return serial
  }
  browser.window.clearInterval = id => timers.delete(id)
  function advance() {
    assert.equal(timers.size, 1)
    const [timer] = timers.values()
    assert.equal(timer.delay, 3000)
    timer.tick()
  }
  const requests = []
  browser.read = (path, signal) => {
    const pending = Promise.withResolvers()
    requests.push({ path, signal, resolve: pending.resolve })
    return pending.promise
  }
  const enter = new Script("view = 'logs'; updateLogPolling()")
  const leave = new Script("view = 'jobs'; updateLogPolling()")
  enter.runInContext(browser)
  browser.document.hidden = true
  advance()
  assert.equal(requests.length, 0)
  browser.document.hidden = false
  advance()
  advance()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].path, '/api/log')

  toggle.checked = false
  toggle.change()
  assert.equal(timers.size, 0)
  assert.equal(requests[0].signal.aborted, true)
  refresh.click()
  assert.equal(requests.length, 2)
  requests[1].resolve({ text: '手动刷新结果' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(field('log').textContent, '手动刷新结果')
  requests[0].resolve({ text: '迟到的自动刷新结果' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(field('log').textContent, '手动刷新结果')
  assert.equal(timers.size, 0)

  leave.runInContext(browser)
  enter.runInContext(browser)
  assert.equal(timers.size, 0)
  toggle.checked = true
  toggle.change()
  enter.runInContext(browser)
  advance()
  assert.equal(requests.length, 3)
  leave.runInContext(browser)
  assert.equal(requests[2].signal.aborted, true)
  assert.equal(timers.size, 0)
  enter.runInContext(browser)
  assert.equal(timers.size, 1)
  leave.runInContext(browser)
  assert.equal(timers.size, 0)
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
  const timers = new Map()
  browser.window.setTimeout = handler => { timers.set(handler, handler); return handler }
  browser.window.clearTimeout = id => timers.delete(id)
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
  return { browser, field, body, dialog, scope, copied, timers }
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
  const folder = 'C:\\本地数据\\diagnostics\\' + responseJob
  browser.fetch = async () => Response.json({ text: '事件', folder })
  await browser.selectLog()
  const raw = '{"uid":12345678999999999999}\r\n'
  const context = { requestId: 'sample', query: { uid: '123' }, error: { field: 'data.list' }, environment: { platform: 'win32' } }
  let requests = 0
  browser.fetch = async () => { requests++; return new Response(raw) }
  await browser.viewResponse(responseJob, responseName, JSON.stringify(context))
  assert.equal(copied[0], body.value)
  assert.match(copied[0], /^请在 DSH 中新建对话，粘贴.*发送。/)
  assert.ok(copied[0].includes('诊断目录 · ' + folder + '\n请求编号 · sample\n'))
  assert.deepEqual(JSON.parse(copied[0].split('\n').at(-1)), { ...context, rawBody: raw })
  assert.match(field('response-status').textContent, /已复制排障信息.*DSH.*微博正文/)
  assert.equal(field('format-response').hidden, true)
  browser.navigator = {}
  await browser.viewResponse(responseJob, '', JSON.stringify(context))
  assert.equal(requests, 1)
  assert.equal(body.selected, true)
  assert.ok(body.value.includes('诊断目录 · ' + folder + '\n'))
  assert.deepEqual(JSON.parse(body.value.split('\n').at(-1)), { ...context, rawBody: null })
  assert.match(field('response-status').textContent, /已选中排障信息/)
})

test('全部日志里的排障信息使用事件所属目录，保留本机的路径分隔符', async () => {
  const { browser, scope, copied } = await responseViewer()
  scope.value = ''
  for (const [root, sep, id] of [['C:\\稳部落\\diagnostics', '\\', responseJob], ['/data/diagnostics', '/', 'service']]) {
    browser.fetch = async () => Response.json({ text: '事件', folder: root })
    await browser.selectLog()
    await browser.viewResponse(id, '', '{}')
    assert.ok(copied.at(-1).includes('诊断目录 · ' + root + sep + id + '\n'))
  }
})

test('弹窗每次复制都提示结果，关闭时清掉提示，拒绝写入时只在复制选区成功后提示成功', async () => {
  const { browser, field, copied, timers, body } = await responseViewer()
  await browser.viewResponse(responseJob, '', '{}')
  const toast = field('response-copy-toast')
  assert.equal(toast.hidden, false)
  assert.match(toast.textContent, /已复制排障信息/)
  const [hide] = timers.values()
  hide()
  assert.equal(toast.hidden, true)
  await field('copy-response').click()
  assert.equal(copied.length, 2)
  assert.equal(toast.hidden, false)
  browser.navigator.clipboard.writeText = async () => { throw new Error('denied') }
  browser.document.execCommand = command => command === 'copy' && body.selected
  await browser.copyResponseText()
  assert.equal(toast.dataset.error, 'false')
  browser.document.execCommand = () => false
  await browser.copyResponseText()
  assert.equal(toast.dataset.error, 'true')
  assert.match(toast.textContent, /请手动复制/)
  browser.clearResponse()
  assert.equal(toast.hidden, true)
  assert.equal(timers.size, 0)
})

test('复制完成前关闭弹窗，不将旧结果展示在下一条排障信息里', async () => {
  const { browser, field } = await responseViewer()
  const pending = Promise.withResolvers()
  browser.navigator.clipboard.writeText = () => pending.promise
  const old = browser.viewResponse(responseJob, '', '{}')
  browser.fetch = async () => new Response('新的返回原文')
  await browser.viewResponse(responseJob, responseName)
  pending.resolve()
  await old
  assert.equal(field('response-copy-toast').hidden, true)
  assert.equal(field('response-body').value, '新的返回原文')
  assert.doesNotMatch(field('response-status').textContent, /已复制/)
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
    return Response.json({ developer: enabled, text: '本机日志', folder: '/tmp/diagnostics/service' })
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
  assert.match(field('report-prompt').value, /^请在 DSH 中新建对话.*\n\n诊断目录 · \/tmp\/diagnostics\/service\n原始排障提示词$/)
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
