import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createUpdater } from '../../packages/electron/updater.cjs'
import { desktopRelease, manifestUrl, targets } from '../../packages/electron/platform.cjs'

const release = {
  schemaVersion: 1, version: '4.3.0', publishedAt: '2026-12-14', changes: ['修复导出', '支持桌面版'],
  downloads: {
    'win-x64': 'https://cdn.example.org/download/stablog-4.3.0-win-x64.exe',
    'mac-arm64': 'https://pan.example.org/s/arm?pwd=AB12#mac',
    'mac-x64': 'https://cdn.example.org/stablog-4.3.0-mac-x64.dmg',
    dsh: 'https://example.org/plugin.tgz',
  },
}

async function fixture(t, target = targets[0], data = release, currentVersion = '4.2.1') {
  const dataDir = await mkdtemp(join(tmpdir(), 'stablog-updates-'))
  t.after(() => rm(dataDir, { force: true, recursive: true }))
  const requests = []
  const prompts = []
  const visits = []
  const state = { choice: 0 }
  const controls = createUpdater({
    dataDir, target, currentVersion,
    async fetcher(url, options) {
      requests.push([url, options.credentials, options.redirect])
      return Response.json(data, { status: state.status ?? 200 })
    },
    async show(message, detail, buttons, cancelId) {
      prompts.push({ message, detail, buttons, cancelId })
      return state.choice
    },
    async website() { visits.push('homepage') },
    async download(url) { visits.push(url) },
  })
  return { controls, requests, prompts, visits, state, dataDir }
}

test('三种桌面端只请求一次官网清单，用户确认后交给浏览器打开本站、第三方直链或分享页', async t => {
  for (const target of targets) {
    const { controls, requests, prompts, visits } = await fixture(t, target)
    await Promise.all([controls.check(), controls.check(true)])
    assert.deepEqual(requests, [[manifestUrl, 'omit', 'error']])
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].message, '发现稳部落 v4.3.0')
    assert.match(prompts[0].detail, /2026-12-14\n修复导出\n支持桌面版/)
    assert.match(prompts[0].detail, /手动安装/)
    assert.deepEqual(prompts[0].buttons, ['下载新版', '稍后'])
    assert.equal(prompts[0].cancelId, 1)
    assert.deepEqual(visits, [release.downloads[target.id]])
  }
})

test('Windows 网盘链接保留查询参数和片段，不要求文件名、大小、摘要或额外的服务器', async t => {
  const url = 'https://pan.example.org/share/123?code=A1#part'
  const { controls, requests, visits } = await fixture(t, targets[0], { ...release, downloads: { 'win-x64': url } })
  await controls.check()
  assert.deepEqual(requests, [[manifestUrl, 'omit', 'error']])
  assert.deepEqual(visits, [url])
})

test('点稍后不会下载，同版自动检查静默，手动检查可以重新打开', async t => {
  const { controls, prompts, visits, state, dataDir } = await fixture(t)
  state.choice = 1
  await controls.check()
  assert.equal(await readFile(join(dataDir, 'dismissed-version.txt'), 'utf8'), release.version)
  await controls.check()
  assert.equal(prompts.length, 1)
  assert.deepEqual(visits, [])
  state.choice = 0
  await controls.check(true)
  assert.deepEqual(visits, [release.downloads['win-x64']])
})

test('没有本平台安装包或版本不高于本机时，不主动打扰，也不推荐其他平台', async t => {
  for (const [data, message] of [
    [{ ...release, downloads: { ...release.downloads, 'win-x64': null } }, '官网尚未发布此平台的安装包'],
    [{ ...release, downloads: undefined }, '官网尚未发布此平台的安装包'],
    [release, '当前已是最新版本'],
  ]) {
    const { controls, prompts, visits } = await fixture(t, targets[0], data, release.version)
    await controls.check()
    assert.deepEqual(prompts, [])
    await controls.check(true)
    assert.equal(prompts[0].message, message)
    assert.deepEqual(visits, [])
  }
})

test('预发布版本按 SemVer 比较，旧 Beta 收到新版提醒', async t => {
  const data = { ...release, version: '4.3.0-beta.10', downloads: { 'win-x64': 'https://example.org/win' } }
  const { controls, visits } = await fixture(t, targets[0], data, '4.3.0-beta.2')
  await controls.check()
  assert.deepEqual(visits, ['https://example.org/win'])
})

test('拒绝非 HTTPS、带凭据、过期产物地址和明显不匹配的安装包', () => {
  for (const url of ['file:///tmp/program.exe', 'javascript:alert(1)', 'http://example.org/file.exe',
    'https://user:pw@example.org/abc', 'https://github.com/YaoZeyuan/stablog/actions/runs/1/artifacts/2',
    release.downloads['mac-x64'], release.downloads.dsh, 'https://example.org/stablog-4.2.1-win-x64.exe',
    { version: '9.0.0', downloadUrl: 'https://example.org' }]) {
    assert.throws(() => desktopRelease({ ...release, downloads: { 'win-x64': url } }, targets[0]), /win-x64/)
  }
  for (const patch of [{ changes: [] }, { version: 'bad' }, { publishedAt: '' }, { schemaVersion: 2 }]) {
    assert.throws(() => desktopRelease({ ...release, ...patch }, targets[0]))
  }
})

test('清单请求失败时，手动检查可去官网，退出应用后不再弹窗或打开链接', async t => {
  const { controls, prompts, state, visits } = await fixture(t)
  state.status = 503
  await controls.check()
  assert.equal(prompts.length, 0)
  await controls.check(true)
  assert.deepEqual(visits, ['homepage'])
  assert.deepEqual(prompts[0].buttons, ['前往官网下载', '关闭'])
  state.status = 200
  const check = controls.check(true)
  controls.dispose()
  await check
  await controls.check(true)
  assert.equal(prompts.length, 1)
  assert.deepEqual(visits, ['homepage'])
})
