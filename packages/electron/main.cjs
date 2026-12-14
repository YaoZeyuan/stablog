const { app, BrowserWindow, dialog, ipcMain, net, shell } = require('electron')
const { mkdirSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { createUpdater } = require('./updater.cjs')
const { desktopTarget } = require('./platform.cjs')

const target = desktopTarget()
const base = target.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
  : process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
const dataDir = join(base, 'stablog-desktop')
const profile = join(dataDir, 'browser')
mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)
if (target.platform === 'win32') app.setAppUserModelId('stablog')

let win
let service
let updates
let timer
let stopping

async function start() {
  const root = app.isPackaged ? __dirname : join(__dirname, '../..')
  const { WorkbenchService } = await import(pathToFileURL(join(root, 'dist/workbench/host.js')).href)
  service = new WorkbenchService(dataDir, undefined, undefined, 'electron')
  await service.start()
  if (stopping) return
  const address = new URL(service.status().url)
  win = new BrowserWindow({
    width: 1330, height: 920, minWidth: 820, minHeight: 580, show: false,
    title: '稳部落', backgroundColor: '#f5f6f1', autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
    },
  })
  win.setMenu(null)
  const contents = win.webContents
  contents.on('will-navigate', event => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    const target = URL.parse(url)
    if (target && ['https:', 'http:'].includes(target.protocol) && !target.username && !target.password &&
        target.origin !== address.origin && !url.includes(address.hash.slice(1))) {
      void shell.openExternal(target.href).catch(() => {})
    }
    return { action: 'deny' }
  })
  const trusted = event => !win.isDestroyed() && event.sender === contents &&
    event.senderFrame === contents.mainFrame && event.senderFrame.url === address.href
  const website = () => shell.openExternal('https://stablog.yaozeyuan.online/desktop.html')
  if (app.isPackaged) {
    updates = createUpdater({
      dataDir, website, target, currentVersion: app.getVersion(),
      fetcher: (url, options) => net.fetch(url, options),
      download: url => shell.openExternal(url),
      async show(message, detail, buttons, cancelId = 0) {
        if (win.isDestroyed()) return cancelId
        const { response } = await dialog.showMessageBox(win, {
          type: 'info', title: '稳部落更新', message, detail, buttons, cancelId, defaultId: cancelId, noLink: true,
        })
        return response
      },
    })
  }
  ipcMain.handle('stablog:check-update', event => {
    if (!trusted(event)) throw new Error('无效的更新请求')
    return updates ? updates.check(true) : website()
  })
  await win.loadURL(address.href)
  if (stopping || win.isDestroyed()) return
  win.show()
  if (updates) {
    const check = () => updates.check().catch(error => console.warn(error.message))
    void check()
    timer = setInterval(check, 6 * 60 * 60 * 1000)
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', event => {
    if (stopping || !service) return
    event.preventDefault()
    clearInterval(timer)
    updates?.dispose()
    stopping = service.dispose().finally(() => app.quit())
  })
  app.whenReady().then(start).catch(error => {
    if (stopping) return
    // loadURL 抛出的异常可能包含会话地址，不把它显示在对话框里。
    dialog.showErrorBox('无法启动稳部落', service?.status().message || '请检查安装是否完整，并确认可以写入桌面版的数据目录。')
    app.quit()
  })
}
