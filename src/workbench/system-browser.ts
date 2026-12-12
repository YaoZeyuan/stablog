import fs, { constants } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { Browser, LaunchOptions } from 'playwright'

export class PdfBrowserError extends Error {}

const linuxChromium = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/local/bin/chromium', '/snap/bin/chromium']

export function systemBrowserPaths(platform = process.platform, env = process.env, home = homedir()): string[] {
  if (platform === 'win32') {
    const drive = env.SystemDrive || 'C:'
    const roots = new Set([
      env['ProgramFiles(x86)'] || drive + '\\Program Files (x86)',
      env.ProgramFiles || drive + '\\Program Files',
      env.ProgramW6432, env.LOCALAPPDATA,
    ])
    return ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe']
      .flatMap(name => [...roots].filter(root => root && win32.isAbsolute(root)).map(root => win32.join(root, name)))
  }
  if (platform === 'darwin') {
    return ['Google Chrome', 'Microsoft Edge'].flatMap(name =>
      ['/Applications', posix.join(home, 'Applications')].map(root =>
        posix.join(root, name + '.app', 'Contents/MacOS', name)))
  }
  if (platform === 'linux') return [
    '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/opt/microsoft/msedge/msedge', '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
    ...linuxChromium,
  ]
  return []
}

async function installed(paths: string[]) {
  const available = await Promise.all(paths.map(async path => {
    try {
      await fs.access(path, constants.X_OK)
      return (await fs.stat(path)).isFile()
    } catch {
      return false
    }
  }))
  return paths.filter((_, index) => available[index])
}

// 勾选 PDF 时只检查本机文件，不打开窗口，也不加载或下载 Playwright 浏览器。
export async function hasPdfBrowser() {
  return (await installed(systemBrowserPaths())).length > 0
}

async function launchBrowser(mode: 'login' | 'pdf'): Promise<Browser> {
  const pdf = mode === 'pdf'
  const options: LaunchOptions[] = []
  if (pdf) {
    for (const executablePath of await installed(systemBrowserPaths())) options.push({ executablePath })
    if (!options.length) throw new PdfBrowserError('找不到 Edge 或 Chrome，请安装浏览器后继续导出 PDF。Linux 也支持 Chromium。')
  } else {
    // 登录沿用原有的系统浏览器优先级，并保留本机已安装的 Playwright Chromium 作为后备。
    const channels = process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge']
    for (const channel of channels) options.push({ channel })
    if (process.platform === 'linux') {
      for (const executablePath of await installed(linuxChromium)) options.push({ executablePath })
    }
    options.push({})
  }

  const Failure = pdf ? PdfBrowserError : Error
  const { chromium } = await import('playwright').catch(cause => {
    throw new Failure(`${pdf ? 'PDF 导出' : '微博登录'}所需的 Playwright 未安装，请重新安装稳部落`, { cause })
  })
  let cause: unknown
  for (const option of options) {
    try {
      return await chromium.launch({ ...option, headless: pdf, timeout: 15_000 })
    } catch (error) {
      cause = error
    }
  }
  if (pdf) throw new PdfBrowserError('已找到浏览器，但启动失败。请检查浏览器能否正常打开，再继续导出 PDF。', { cause })
  throw new Error(process.platform === 'linux'
    ? '无法在 Linux 桌面打开浏览器，请安装 Google Chrome、Microsoft Edge 或 Chromium 后重试'
    : '无法打开浏览器，请安装 Microsoft Edge 或 Google Chrome 后重试', { cause })
}

export function launchLoginBrowser(): Promise<Browser> {
  return launchBrowser('login')
}

export function launchPdfBrowser(): Promise<Browser> {
  return launchBrowser('pdf')
}
