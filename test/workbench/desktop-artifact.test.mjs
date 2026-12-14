import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { desktopTarget, installerName, targets } from '../../packages/electron/platform.cjs'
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

test('只填四个下载地址，首页和下载页共用同一份版本、日期和说明', async t => {
  const dir = await directory(t)
  const file = join(dir, 'version.json')
  const downloads = { 'win-x64': null, 'mac-arm64': null, 'mac-x64': null, dsh: null }
  const readSite = async () => {
    await writeFile(file, JSON.stringify({ schemaVersion: 1, ...common, downloads }))
    return siteRelease(file)
  }
  assert.deepEqual(await readSite(), { ...common, downloads })
  for (const target of targets) {
    const name = installerName(target, manifest.version)
    await writeFile(join(dir, name), 'synthetic installer')
    const built = await prepareArtifact(dir, manifest, target, {
      EXPECTED_TARGET: target.id, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'desktop-v4.3.0',
    })
    assert.deepEqual(built, { name, field: 'downloads.' + target.id })
    downloads[target.id] = 'https://example.org/' + name
    assert.deepEqual(await readSite(), { ...common, downloads })
  }
  for (const dsh of ['https://pan.example.org/s/123?key=1',
    'https://github.com/YaoZeyuan/stablog/releases/download/v4.3.0/dsh-plugin-stablog-4.3.0.tgz']) {
    downloads.dsh = dsh
    assert.deepEqual(await readSite(), { ...common, downloads })
  }
  for (const dsh of ['http://example.org/test.tgz', 'https://example.org/dsh-plugin-stablog-4.2.1.tgz',
    'https://github.com/example/repo/actions/runs/1/artifacts/2', downloads['win-x64']]) {
    downloads.dsh = dsh
    await assert.rejects(readSite(), /downloads.dsh/)
  }
  downloads.dsh = null
  downloads['mac-x64'] = downloads['mac-arm64']
  await assert.rejects(readSite(), /mac-x64/)
})

test('架构、根版本标签不符或安装包为空时，不能提交给 Actions 上传', async t => {
  const dir = await directory(t)
  const target = desktopTarget('win32', 'x64')
  const name = installerName(target, manifest.version)
  const prepare = env => prepareArtifact(dir, manifest, target, env)
  await assert.rejects(prepare({ EXPECTED_TARGET: 'mac-x64' }), /架构/)
  await assert.rejects(prepare({ GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'desktop-v4.1.0' }), /标签/)
  await assert.rejects(prepare(), /没有找到/)
  await writeFile(join(dir, name), '')
  await assert.rejects(prepare(), /没有找到/)
})
