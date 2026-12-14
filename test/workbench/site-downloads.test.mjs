import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { detectPlatform, downloadOptions } from '../../website/.vitepress/theme/downloads.mjs'

const mac = {
  platform: 'MacIntel',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
}
const win = { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
const downloads = {
  'win-x64': 'https://example.org/windows.exe',
  'mac-arm64': 'https://example.org/apple.dmg',
  'mac-x64': 'https://example.org/intel.dmg',
  dsh: 'https://example.org/plugin.tgz',
}
const desktopIds = ['win-x64', 'mac-arm64', 'mac-x64']

test('浏览器仅请求 CPU 架构与位数，优先使用 Client Hints 为各平台选择下载链接', async () => {
  for (const [browser, platform, architecture, target] of [
    [mac, 'macOS', 'arm', 'mac-arm64'],
    [mac, 'macOS', 'x86', 'mac-x64'],
    [win, 'Windows', 'x86', 'win-x64'],
  ]) {
    const requested = []
    const userAgentData = {
      platform,
      async getHighEntropyValues(fields) {
        requested.push(fields)
        return { architecture, bitness: '64' }
      },
    }
    const detected = await detectPlatform({ ...browser, userAgentData })
    assert.deepEqual(requested, [['architecture', 'bitness']])
    assert.equal(detected, target)
    const { primary, more } = downloadOptions(detected, downloads)
    assert.deepEqual(primary.map(pkg => pkg.url), [downloads[target]])
    assert.deepEqual(more.map(pkg => pkg.id), desktopIds.filter(id => id !== target))
  }
})

test('常见 Intel Mac 标识不能区分 Apple 芯片，浏览器拒绝或省略架构时保留两种手选入口', async () => {
  for (const userAgentData of [
    undefined,
    { platform: 'macOS', getHighEntropyValues: async () => ({}) },
    { platform: 'macOS', getHighEntropyValues: async () => { throw new Error('denied') } },
  ]) {
    assert.equal(await detectPlatform({ ...mac, userAgentData }), 'mac')
  }
  const { primary, hint } = downloadOptions('mac', downloads)
  assert.deepEqual(primary.map(pkg => pkg.url), [downloads['mac-arm64'], downloads['mac-x64']])
  assert.match(hint, /关于本机/)
  const partial = downloadOptions('mac', { 'mac-x64': downloads['mac-x64'] })
  assert.deepEqual(partial.primary.map(pkg => pkg.url), [null, downloads['mac-x64']])
})

test('Windows 可以按明确的 x64 标识回退，ARM 和 32 位不能误选 x64 安装包', async () => {
  assert.equal(await detectPlatform(win), 'win-x64')
  assert.equal(await detectPlatform({ platform: 'Win32' }), 'unknown')
  for (const cpu of [{ architecture: 'arm', bitness: '64' }, { architecture: 'x86', bitness: '32' }]) {
    const userAgentData = { platform: 'Windows', getHighEntropyValues: async () => cpu }
    assert.equal(await detectPlatform({ ...win, userAgentData }), 'unknown')
  }
})

test('手机、平板、未知环境不自动推荐桌面安装包，Linux 优先展示 DSH 插件', async () => {
  for (const browser of [
    { userAgent: 'Mozilla/5.0 (Linux; Android 12)' },
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18 like Mac OS X)' },
    { ...mac, maxTouchPoints: 5 },
    { userAgentData: { mobile: true, platform: 'Linux' } },
  ]) {
    assert.equal(await detectPlatform(browser), 'mobile')
  }
  assert.equal(await detectPlatform(), 'unknown')
  assert.equal(await detectPlatform({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }), 'linux')
  assert.equal(downloadOptions('linux', downloads).guide, 'dsh')
  for (const target of ['mobile', 'unknown']) {
    const { primary, more, guide } = downloadOptions(target, downloads)
    assert.deepEqual(primary, [])
    assert.equal(guide, 'desktop')
    assert.deepEqual(more.map(pkg => pkg.id), desktopIds)
  }
})

test('无论是否有 TGZ，DSH 首选提示词，安装包列表只包含桌面版', () => {
  for (const dsh of [undefined, null, downloads.dsh]) {
    const { primary, guide, more } = downloadOptions('linux', { ...downloads, dsh })
    assert.deepEqual(primary, [])
    assert.equal(guide, 'dsh')
    assert.deepEqual(more.map(pkg => pkg.id), desktopIds)
  }
  const prompt = readFileSync(new URL('../../website/.vitepress/theme/dsh-install.txt', import.meta.url), 'utf8')
  const request = JSON.parse(prompt.split(/\r?\n/).find(line => line.startsWith('{')))
  assert.deepEqual(request, {
    action: 'install_bundle', target: 'dsh-plugin-stablog@latest',
    enabled: true, registry: 'https://registry.npmmirror.com',
  })
  assert.match(prompt, /plugin_manager/)
  assert.match(prompt, /already-installed.*set_bundle/)
  assert.doesNotMatch(prompt, /\.tgz|list_bundles/)
})

test('未发布时提供安装指引，缺少对应架构时不拿其他安装包代替', () => {
  for (const target of ['linux', 'win-x64', 'mac-arm64', 'mac-x64', 'mac', 'unknown']) {
    const empty = downloadOptions(target, { dsh: null, 'mac-arm64': '  ' })
    assert.deepEqual(empty.primary, [])
    assert.equal(empty.guide, 'dsh')
    assert.ok(empty.more.every(pkg => pkg.url === null))
  }
  const { primary, more, hint } = downloadOptions('mac-arm64', { ...downloads, 'mac-arm64': null })
  assert.deepEqual(primary, [])
  assert.match(hint, /暂未提供/)
  assert.ok(more.some(pkg => pkg.url === downloads['mac-x64']))
})
