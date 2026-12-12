import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test from 'node:test'
import { chromium } from 'playwright'
import {
  hasPdfBrowser, launchLoginBrowser, launchPdfBrowser, PdfBrowserError, systemBrowserPaths,
} from '../../dist/workbench/system-browser.js'

test('系统浏览器路径覆盖 Windows 本机与用户安装、macOS 应用以及 Linux Chromium', () => {
  const windows = systemBrowserPaths('win32', {
    'ProgramFiles(x86)': 'D:\\Apps32', ProgramFiles: 'D:\\Apps64', LOCALAPPDATA: 'C:\\Users\\test\\Local',
  })
  assert.equal(windows[0], 'D:\\Apps32\\Microsoft\\Edge\\Application\\msedge.exe')
  assert.ok(windows.includes('D:\\Apps64\\Google\\Chrome\\Application\\chrome.exe'))
  assert.ok(windows.includes('C:\\Users\\test\\Local\\Google\\Chrome\\Application\\chrome.exe'))
  const mac = systemBrowserPaths('darwin', {}, '/Users/test')
  assert.ok(mac.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
  assert.ok(mac.includes('/Users/test/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'))
  const linux = systemBrowserPaths('linux')
  assert.ok(linux.includes('/usr/bin/chromium'))
  assert.ok(linux.includes('/snap/bin/chromium'))
})

test('PDF 可用性检查不启动浏览器，缺少浏览器和启动失败分别提示', async t => {
  const [first, second] = systemBrowserPaths()
  const installed = new Set()
  t.mock.method(fs, 'access', async path => {
    if (!installed.has(path)) throw new Error('not installed')
  })
  t.mock.method(fs, 'stat', async () => ({ isFile: () => true }))
  const calls = []
  const browser = {}
  t.mock.method(chromium, 'launch', async options => {
    calls.push(options)
    if (options.executablePath !== second) throw new Error('cannot start')
    return browser
  })
  assert.equal(await hasPdfBrowser(), false)
  await assert.rejects(launchPdfBrowser(), error => error instanceof PdfBrowserError && /找不到 Edge 或 Chrome/.test(error.message))
  installed.add(first)
  assert.equal(await hasPdfBrowser(), true)
  assert.deepEqual(calls, [])
  await assert.rejects(launchPdfBrowser(), error => error instanceof PdfBrowserError && /启动失败/.test(error.message))
  assert.equal(calls.length, 1)
  installed.add(second)
  assert.equal(await launchPdfBrowser(), browser)
  assert.deepEqual(calls.map(item => item.executablePath), [first, first, second])
  assert.ok(calls.every(item => item.headless === true))
})

test('登录继续使用可见的系统浏览器，保留原有的频道顺序与后备选项', async t => {
  const calls = []
  const browser = {}
  t.mock.method(fs, 'access', async () => { throw new Error('not installed') })
  t.mock.method(chromium, 'launch', async options => {
    calls.push(options)
    if (options.channel) throw new Error('not installed')
    return browser
  })
  assert.equal(await launchLoginBrowser(), browser)
  const channels = process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge']
  assert.deepEqual(calls.map(item => item.channel), [...channels, undefined])
  assert.ok(calls.every(item => item.headless === false))
})
