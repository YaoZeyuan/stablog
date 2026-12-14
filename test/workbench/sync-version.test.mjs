import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareChangelog, readRegistry, syncPublishedVersion, syncVersion, versionManifest } from '../../script/sync-version.mjs'

const integrity = 'sha512-' + createHash('sha512').update('mock tarball').digest('base64')
const metadata = { dist: { integrity } }
const stamp = '2026-12-12T18:02:03+08:00'
const oneVersion = { versions: { '4.0.0': metadata }, time: { '4.0.0': stamp } }
const change = '# 4.0.0\n\n- 优化微博备份。'

function tempFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'stablog-version-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'version.json')
}

test('从完整 npm 元数据选择最高 SemVer，预发布版参与比较，不按标签或发布时间挑选', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, 'https://registry.npmjs.org/dsh-plugin-stablog')
    assert.equal(options.headers.Accept, 'application/json')
    return Response.json({
      'dist-tags': { latest: '4.9.0', beta: '4.10.0-beta.11' },
      versions: {
        '4.9.0': {}, '4.10.0-beta.11': {}, '4.10.0-rc.2': {}, '4.10.0-rc.10': metadata,
        'v10.0.0': {}, '6.00.0': {}, 'no-version': {},
      },
      time: { '4.9.0': '2026-12-13T00:00:00Z', '4.10.0-rc.10': stamp },
    })
  })
  const data = await readRegistry('dsh-plugin-stablog')
  const log = '# Unreleased\n- 后续工作\n# 4.10.0-rc.10\n\n- 增加更新提示\n1.  允许关闭  \n# 4.10.0-rc.2\n- 旧说明'
  assert.deepEqual(versionManifest(data, log), {
    schemaVersion: 1, version: '4.10.0-rc.10', publishedAt: '2026-12-12',
    changes: ['增加更新提示', '允许关闭'],
    homepageUrl: 'https://stablog.yaozeyuan.online/',
    downloads: { 'win-x64': null, 'mac-arm64': null, 'mac-x64': null, dsh: null },
  })
})

test('同一基础版本优先正式版，允许同版本重新同步变更文案', t => {
  const file = tempFile(t)
  const data = { ...oneVersion, versions: { '4.0.0-beta.99': {}, ...oneVersion.versions } }
  const manifest = versionManifest(data, change)
  assert.equal(manifest.version, '4.0.0')
  assert.equal(syncVersion(manifest, file), true)
  assert.equal(syncVersion(manifest, file), false)
  const revised = versionManifest(data, change.replace('优化', '改进'))
  assert.equal(syncVersion(revised, file), true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...manifest, changes: ['改进微博备份。'] })
})

test('清单按北京时间记录发布日期，跨年时也只输出 YYYY-MM-DD', () => {
  const data = { ...oneVersion, time: { '4.0.0': '2026-12-31T16:00:00.000Z' } }
  assert.equal(versionManifest(data, change).publishedAt, '2027-01-01')
})

test('同一版本保留三个桌面下载链接，更新版本时清空过期链接', async t => {
  const file = tempFile(t)
  const downloads = {
    'win-x64': 'https://example.com/windows.exe',
    'mac-arm64': 'https://example.com/apple.dmg',
    'mac-x64': 'https://example.com/intel.dmg',
    dsh: null,
  }
  writeFileSync(file, JSON.stringify({ version: '4.0.0', downloads }))
  const options = { file, text: change, lookup: async () => undefined }
  assert.equal(await syncPublishedVersion(oneVersion, options), true)
  assert.deepEqual(JSON.parse(readFileSync(file)), { ...versionManifest(oneVersion, change), downloads })
  assert.equal(await syncPublishedVersion(oneVersion, options), false)
  const newer = { versions: { '4.0.1': metadata }, time: { '4.0.1': stamp } }
  options.text = '# 4.0.1\n- 新版本'
  assert.equal(await syncPublishedVersion(newer, options), true)
  assert.deepEqual(JSON.parse(readFileSync(file)), versionManifest(newer, options.text))
})

test('官网另填的同版本插件下载地址不会被 GitHub 覆盖', async t => {
  const file = tempFile(t)
  const dsh = 'https://pan.example.org/s/abcd?code=123'
  writeFileSync(file, JSON.stringify({ version: '4.0.0', downloads: { dsh } }))
  const options = { file, text: change, lookup: async () => assert.fail('已有手填地址') }
  assert.equal(await syncPublishedVersion(oneVersion, options), true)
  assert.equal(JSON.parse(readFileSync(file)).downloads.dsh, dsh)
  assert.equal(await syncPublishedVersion(oneVersion, options), false)
})

test('旧清单升级时移除 desktop 和顶层 downloadUrl，仅保留新版本允许的字段', async t => {
  const file = tempFile(t)
  writeFileSync(file, JSON.stringify({
    version: '4.0.0', desktop: { 'win-x64': { version: '4.0.0', downloadUrl: 'https://example.com/old.exe' } },
    downloadUrl: 'https://example.com/old.tgz',
  }))
  await syncPublishedVersion(oneVersion, { file, text: change, lookup: async () => undefined })
  assert.deepEqual(JSON.parse(readFileSync(file)), versionManifest(oneVersion, change))
})

test('最高版本缺少可信元数据、说明缺失或留空时禁止沿用其他版本', () => {
  assert.throws(() => versionManifest({ versions: {} }, change), /没有有效版本/)
  assert.throws(() => versionManifest({ ...oneVersion, time: {} }, change), /发布时间/)
  assert.throws(() => versionManifest(oneVersion, '# Unreleased\n- 草稿\n# 4.0.0-beta.1\n- 旧说明'), /4\.0\.0/)
  assert.throws(() => versionManifest(oneVersion, '# 4.0.0\n\n# 3.9.0\n- 旧说明'), /用列表/)
})

test('发布按实际递增的版本归档 Unreleased，重试保留原有标题和换行', () => {
  const log = '# Unreleased\r\n\r\n- 新功能\r\n# 4.0.0-beta.1\r\n1.  旧功能'
  const version = '4.0.0-beta.2'
  const prepared = prepareChangelog(log, version)
  assert.equal(prepared, log.replace('Unreleased', version))
  assert.equal(prepareChangelog(prepared, version), prepared)
  assert.equal(prepareChangelog(log, '4.0.0-beta.1'), log)
  assert.throws(() => prepareChangelog(prepared, '4.0.0-beta.3'), /Unreleased/)
  assert.throws(() => prepareChangelog('# Unreleased\n\n' + prepared, '4.0.0-beta.3'), /用列表/)
})

test('文档站的二级标题可归档草稿，更新弹窗只收录该版本的列表', () => {
  const log = [
    '---', 'title: 更新日志', '---', '# 更新日志', '## Unreleased',
    '- 支持导出 PDF', '- 修复抓取失败', '### 使用说明', '- 请查看帮助。',
    '| 格式 | 说明 |', '| --- | --- |', '| PDF | 可搜索 |',
    '## 3.9.0', '- 上一版说明',
  ].join('\r\n')
  const prepared = prepareChangelog(log, '4.0.0')
  assert.equal(prepareChangelog(log.replace('Unreleased', '尚未发布'), '4.0.0'), prepared)
  assert.equal(prepared, log.replace('## Unreleased', '## 4.0.0'))
  assert.equal(prepareChangelog(prepared, '4.0.0'), prepared)
  assert.deepEqual(versionManifest(oneVersion, prepared).changes, ['支持导出 PDF', '修复抓取失败'])
  assert.throws(() => prepareChangelog('# 更新日志\n## Unreleased\n## 3.9.0\n- 旧说明', '4.0.0'), /用列表/)
})

test('默认从文档站读取历史版本，根目录只保留更新日志链接', () => {
  const root = readFileSync(new URL('../../changelog.md', import.meta.url), 'utf8').trim()
  assert.match(root, /^\[[^\n]+\]\(https:\/\/stablog\.yaozeyuan\.online\/changelog\.html\)$/)
  const { changes } = versionManifest(oneVersion)
  assert.ok(changes.some(item => item.includes('DSH 工作台')))
  assert.ok(changes.every(item => !item.includes('导出离线 HTML 电子书')))
})

test('仅核验通过的 GitHub 安装包提供链接，未提供安装包也能同步，后续可以补上', async t => {
  const file = tempFile(t)
  const manifest = versionManifest(oneVersion, change)
  const downloadUrl = 'https://github.com/YaoZeyuan/stablog/releases/download/v4.0.0/dsh-plugin-stablog-4.0.0.tgz'
  const options = { file, text: change, lookup: async () => undefined }
  assert.equal(await syncPublishedVersion(oneVersion, options), true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), manifest)
  assert.equal(await syncPublishedVersion(oneVersion, options), false)
  options.lookup = async (...args) => {
    assert.deepEqual(args, ['4.0.0', integrity])
    return downloadUrl
  }
  assert.equal(await syncPublishedVersion(oneVersion, options), true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...manifest, downloads: { ...manifest.downloads, dsh: downloadUrl } })
  // 即使同版，重新同步时也不能继续提供这次未核验的插件包。
  options.lookup = async () => undefined
  assert.equal(await syncPublishedVersion(oneVersion, options), true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), manifest)
})

test('未查到对应安装包时不保留上一版链接，缺少校验值也可发布版本信息', async t => {
  const file = tempFile(t)
  writeFileSync(file, JSON.stringify({ version: '3.0.0', downloadUrl: 'old' }))
  const published = { ...oneVersion, versions: { '4.0.0': {} } }
  await syncPublishedVersion(published, {
    file, text: change, lookup: async (...args) => {
      assert.deepEqual(args, ['4.0.0', undefined])
    },
  })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), versionManifest(published, change))
})

test('同步期间有本地改动时不写清单', async t => {
  const file = tempFile(t)
  await assert.rejects(syncPublishedVersion(oneVersion, {
    file, text: change, lookup: async () => {}, beforeWrite: () => { throw new Error('工作区变化') },
  }), /工作区变化/)
  assert.equal(existsSync(file), false)
  await assert.rejects(syncPublishedVersion(oneVersion, {
    file, text: change, lookup: async () => writeFileSync(file, 'local edit'),
  }), /本地改动/)
  assert.equal(readFileSync(file, 'utf8'), 'local edit')
})
