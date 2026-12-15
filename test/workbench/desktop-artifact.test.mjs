import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { desktopRelease, desktopTarget, installerName, targets } from '../../packages/electron/platform.cjs'
import { siteRelease } from '../../script/electron-feed.mjs'
import { prepareArtifact } from '../../script/desktop-artifact.mjs'

const manifest = { name: 'dsh-plugin-stablog', version: '4.3.0' }
const common = { version: manifest.version, publishedAt: '2026-12-14', changes: ['修复导出问题'] }

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'stablog-artifact-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('三个构建平台根据本机架构确定安装包名称，未支持的平台不会误发 Windows 版', () => {
  assert.equal(installerName(desktopTarget('win32', 'x64'), '4.3.0'), 'stablog-4.3.0-win-x64.exe')
  assert.equal(installerName(desktopTarget('darwin', 'arm64'), '4.3.0'), 'stablog-4.3.0-mac-arm64.dmg')
  assert.equal(installerName(desktopTarget('darwin', 'x64'), '4.3.0'), 'stablog-4.3.0-mac-x64.dmg')
  assert.equal(installerName(targets[0], '4.3.0-beta.1'), 'stablog-4.3.0-beta.1-win-x64.exe')
  assert.throws(() => desktopTarget('linux', 'x64'))
  assert.throws(() => desktopTarget('win32', 'arm64'))
  assert.throws(() => installerName(targets[0], 'invalid'))
})

test('首页和下载页共用三份桌面地址，忽略旧清单中的插件链接', async t => {
  const dir = await directory(t)
  const file = join(dir, 'version.json')
  const downloads = { 'win-x64': null, 'mac-arm64': null, 'mac-x64': null }
  const readSite = async (links = downloads) => {
    await writeFile(file, JSON.stringify({ schemaVersion: 1, ...common, downloads: links }))
    return siteRelease(file)
  }
  assert.deepEqual(await readSite(), { ...common, downloads })
  for (const target of targets) {
    const name = installerName(target, manifest.version)
    await writeFile(join(dir, name), 'synthetic installer')
    const built = await prepareArtifact(dir, manifest, target, {
      EXPECTED_TARGET: target.id, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v4.3.0',
    })
    assert.deepEqual(built, { name, field: 'downloads.' + target.id })
    downloads[target.id] = 'https://example.org/' + name
    assert.deepEqual(await readSite(), { ...common, downloads })
  }
  for (const dsh of [null, 'https://example.org/plugin.tgz', 'invalid']) {
    assert.deepEqual(await readSite({ ...downloads, dsh }), { ...common, downloads })
  }
  downloads['mac-x64'] = downloads['mac-arm64']
  await assert.rejects(readSite(), /mac-x64/)
})

test('官网可下载上版安装包，客户端不提示升级，官网校验上版文件名且不混用两版', async t => {
  const file = join(await directory(t), 'version.json')
  const desktopVersion = '4.2.2'
  const downloads = Object.fromEntries(targets.map(({ id }) => [id, null]))
  const previousDesktop = {
    version: desktopVersion,
    downloads: Object.fromEntries(targets.map(target =>
      [target.id, 'https://example.org/' + installerName(target, desktopVersion)])),
  }
  const data = { schemaVersion: 1, ...common, downloads, previousDesktop }
  await writeFile(file, JSON.stringify(data))
  assert.deepEqual(siteRelease(file), { ...common, desktopVersion, downloads: previousDesktop.downloads })
  for (const target of targets) assert.equal(desktopRelease(data, target), null)

  downloads['win-x64'] = 'https://example.org/stablog-4.3.0-win-x64.exe'
  await writeFile(file, JSON.stringify(data))
  assert.deepEqual(siteRelease(file), { ...common, downloads })

  downloads['win-x64'] = null
  previousDesktop.downloads['mac-x64'] = 'https://example.org/stablog-4.2.1-mac-x64.dmg'
  await writeFile(file, JSON.stringify(data))
  assert.throws(() => siteRelease(file), /mac-x64/)
})

test('架构、根版本标签不符或安装包为空时，不能提交给 Actions 上传', async t => {
  const dir = await directory(t)
  const target = desktopTarget('win32', 'x64')
  const name = installerName(target, manifest.version)
  const prepare = env => prepareArtifact(dir, manifest, target, env)
  await assert.rejects(prepare({ EXPECTED_TARGET: 'mac-x64' }), /架构/)
  for (const ref of ['desktop-v4.3.0', 'v4.1.0', 'v4.3.0-beta.1', 'v']) {
    await assert.rejects(prepare({ GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: ref }), /标签 v4\.3\.0/)
  }
  await assert.rejects(prepare({ GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'v4.3.0' }), /标签/)
  await assert.rejects(prepare({ GITHUB_ACTIONS: 'true' }), /标签/)
  await assert.rejects(prepare(), /没有找到/)
  await writeFile(join(dir, name), '')
  await assert.rejects(prepare(), /没有找到/)
})
