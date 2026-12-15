// 在 Windows 或 macOS 构建本机架构的桌面版后，手动运行 node packages/electron/smoke.mjs。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { basename, dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { _electron } from 'playwright'
import { dshAnalytics } from '../../website/.vitepress/dsh-analytics/build.mjs'

const mac = process.platform === 'darwin'
const project = JSON.parse(await readFile(join(import.meta.dirname, '../../package.json'), 'utf8'))
assert.ok(mac ? ['x64', 'arm64'].includes(process.arch) : process.platform === 'win32' && process.arch === 'x64',
  '请在 Windows x64 或 macOS x64、arm64 上运行桌面版冒烟测试')

function desktopExecutable() {
  const release = join(import.meta.dirname, 'release')
  if (!mac) return join(release, 'win-unpacked/稳部落.exe')
  const contents = join(release, process.arch === 'arm64' ? 'mac-arm64' : 'mac', '稳部落.app/Contents')
  // 应用的可执行名由 Info.plist 决定，可能与 npm 包名不同。
  const name = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', join(contents, 'Info.plist')],
    { encoding: 'utf8' }).trim()
  assert.ok(name && name === basename(name) && name !== '.' && name !== '..')
  return join(contents, 'MacOS', name)
}

const executablePath = desktopExecutable()
await access(executablePath)
const tmp = join(await realpath(join(import.meta.dirname, '../..')), 'tmp')
await mkdir(tmp, { recursive: true })
assert.equal(await realpath(tmp), tmp)
const sandbox = await mkdtemp(join(tmp, 'electron-smoke-'))
const appData = mac ? join(sandbox, 'Library', 'Application Support') : sandbox
const data = join(appData, 'stablog-desktop')
const profile = join(data, 'browser')

async function checkExport(page) {
  // 只替换系统文件选择框，工作台实际导入、导出并流式写入隔离的浏览器文件系统。
  const user = { id: '1000000001', screen_name: '冒烟测试' }
  const post = { id: '5000000000000001', user, text: '离线导入导出测试', created_timestamp_at: 1709164800 }
  const archive = { version: '1.0.0', export_data: { [user.id]: { info: user, record_list: [post] } } }
  await page.locator('#archive-file').setInputFiles({
    name: 'test.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(archive)),
  })
  await page.locator('#export-json').click()
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    window.showSaveFilePicker = () => root.getFileHandle('output.json', { create: true })
  })
  await page.locator('#save-json').click()
  await page.locator('#export-json-dialog').waitFor({ state: 'hidden' })
  const output = await page.evaluate(async () => {
    const file = await (await navigator.storage.getDirectory()).getFileHandle('output.json')
    return JSON.parse(await (await file.getFile()).text())
  })
  assert.deepEqual(output.export_data[user.id].record_list.map(item => item.text), [post.text])
}

async function checkApp() {
  const env = { ...process.env, LOCALAPPDATA: sandbox, APPDATA: sandbox, TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox }
  if (mac) Object.assign(env, { HOME: sandbox, CFFIXED_USER_HOME: sandbox })
  delete env.ELECTRON_RUN_AS_NODE
  const desktop = await _electron.launch({
    executablePath, env, timeout: 45000,
    args: [`--user-data-dir=${profile}`, '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ...(mac ? ['--use-mock-keychain'] : [])],
  })
  try {
    // 出错时让测试报告启动错误，避免原生错误窗口阻止测试退出。
    await desktop.evaluate(({ dialog }) => {
      dialog.showErrorBox = (title, message) => { globalThis.startupError = { title, message } }
    })
    const page = await desktop.firstWindow({ timeout: 75000 })
    page.setDefaultTimeout(15000)
    const { userData, version } = await desktop.evaluate(({ app }) => ({ userData: app.getPath('userData'), version: app.getVersion() }))
    assert.equal(version, project.version)
    // macOS 可能分别返回 /var 和 /private/var 下的同一目录。
    assert.equal(await realpath(userData), await realpath(profile))
    await page.waitForFunction(expected => document.getElementById('current-version')?.textContent === expected, 'v' + project.version)
    const { hostname, port } = new URL(page.url())
    assert.equal(hostname, '127.0.0.1')
    const state = await page.evaluate(async () => {
      const headers = { 'x-stablog-session': location.hash.slice(1) }
      const { pageviews, jobs } = await (await fetch('/api/state', { headers })).json()
      return {
        jobs: jobs.length, stats: pageviews,
        bridge: [window.stablogUpdater?.checkForUpdates, window.showSaveFilePicker].every(fn => typeof fn === 'function'),
        node: 'require' in window || 'process' in window || 'Buffer' in window,
      }
    })
    assert.deepEqual(state, { jobs: 0, stats: true, bridge: true, node: false })
    const options = page.locator('#new-job details.options')
    const preference = options.locator('#pageviews')
    assert.equal(await options.getAttribute('open'), null)
    assert.equal(await preference.isChecked(), true)
    // 域名解析已禁用，手动检查必须走桌面版的离线回退。拦下原生对话框并选择关闭。
    await desktop.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (_win, options) => {
        globalThis.updatePrompt = { message: options.message, buttons: options.buttons }
        return { response: options.cancelId, checkboxChecked: false }
      }
    })
    await page.evaluate(() => window.stablogUpdater.checkForUpdates())
    assert.deepEqual(await desktop.evaluate(() => globalThis.updatePrompt), {
      message: '暂时无法检查更新', buttons: ['前往官网下载', '关闭'],
    })
    // 用官网的实际构建脚本生成统计页，在本地检查 Vercel 队列，不加载远端脚本。
    const plugin = dshAnalytics()
    const analytics = 'https://stablog.yaozeyuan.online/electron-analytics.html'
    plugin.configResolved({ build: { ssr: false }, isProduction: true, env: {} })
    let body
    plugin.generateBundle.call({ emitFile(file) {
      if (file.fileName === 'electron-analytics.html') body = file.source
    } })
    assert.ok(body)
    await page.route('https://**/*', route => route.request().url() === analytics
      ? route.fulfill({ contentType: 'text/html', body })
      : route.abort())
    // 首次启动时统计页已被离线规则拦截。安装本地路由后重载，确认无需操作就能记录首个标签。
    const [receiver] = await Promise.all([
      page.waitForEvent('framenavigated', { predicate: f => f.url() === analytics }),
      page.reload(),
    ])
    assert.equal(await receiver.evaluate(() => document.referrer), '')
    await receiver.waitForFunction(() => window.vaq?.length >= 1)
    const views = ['config', 'jobs', 'archives', 'logs']
    for (const view of views.slice(1)) {
      await page.locator(`nav [data-view="${view}"]`).click()
      await page.locator('#view-' + view).waitFor()
      if (view === 'archives') await checkExport(page)
    }
    await receiver.waitForFunction(() => window.vaq?.length >= 4)
    assert.deepEqual(await receiver.evaluate(() => window.vaq), views.map(view => {
      const path = '/electron/' + view
      return ['pageview', { path, route: path }]
    }))
    assert.equal(await page.locator('iframe[src*="dsh-analytics"]').count(), 0)
    await page.locator('nav [data-view="config"]').click()
    await options.locator('summary').click()
    await preference.uncheck()
    await page.locator('iframe[src*="-analytics.html"]').waitFor({ state: 'detached' })
    await page.locator('#pageviews:enabled').waitFor()
    assert.equal(await preference.isChecked(), false)
    await assert.rejects(access(join(appData, 'stablog', 'stablog.sqlite')), { code: 'ENOENT' })
    return Number(port)
  } catch (error) {
    const startupError = await desktop.evaluate(() => globalThis.startupError).catch(() => undefined)
    if (startupError) console.error(startupError)
    throw error
  } finally {
    await desktop.close()
  }
}

try {
  const port = await checkApp()
  const socket = createConnection(port, '127.0.0.1')
  try {
    await assert.rejects(once(socket, 'connect', { signal: AbortSignal.timeout(3000) }), { code: 'ECONNREFUSED' })
  } finally {
    socket.destroy()
  }
  const lock = new Database(join(data, 'workbench.lock.sqlite'), { fileMustExist: true, timeout: 0 })
  try { lock.exec('BEGIN EXCLUSIVE; ROLLBACK;') } finally { lock.close() }
} finally {
  assert.equal(dirname(await realpath(sandbox)), tmp)
  await rm(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
}
console.log('桌面版冒烟测试通过，工作台已退出，服务端口、数据目录锁和临时文件均已释放。')
