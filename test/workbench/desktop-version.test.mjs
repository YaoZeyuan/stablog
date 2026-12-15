import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { syncDesktopVersion } from '../../script/sync-version.mjs'
import { siteRelease } from '../../script/electron-feed.mjs'

const version = '4.3.0-beta.1'
const timestamp = 1797266438519 // 北京时间 12 月 15 日，UTC 仍是 14 日
const cdn = 'https://cdn-stablog.bookflaneur.cn'
const homepageUrl = 'https://example.com/'
const dsh = 'https://example.com/plugin.tgz'
const original = JSON.stringify({
  schemaVersion: 1, version, publishedAt: '2026-12-01', changes: ['旧说明'], homepageUrl,
  downloads: { 'win-x64': 'https://example.com/old.exe', dsh },
})

function fixture(t, text = `## 尚未发布\n- 草稿\n## ${version}\n- 本次构建\n### 详情\n- 详细说明`) {
  const cwd = mkdtempSync(join(tmpdir(), 'stablog-desktop-version-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const file = join(cwd, 'website/version.json')
  const log = join(cwd, 'website/changelog.md')
  const pkg = join(cwd, 'package.json')
  mkdirSync(join(cwd, 'website'))
  git('init', '-q')
  writeFileSync(log, text)
  writeFileSync(pkg, JSON.stringify({ version }))
  git('-c', 'core.autocrlf=false', 'add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'build')
  const commit = git('rev-parse', 'HEAD')
  writeFileSync(file, original)
  writeFileSync(log, `## ${version}\n- 未提交的修改`)
  writeFileSync(pkg, JSON.stringify({ version: '9.9.9' }))
  return { cwd, file, commit, index: { commit, version, timestamp } }
}

function installer(length = '123') {
  return new Response(null, { headers: { 'content-length': length } })
}

test('按短哈希预览和完整哈希同步使用同一提交的源码，丢弃旧插件链接，重跑可替换桌面目录', async t => {
  const { file, cwd, commit, index } = fixture(t)
  const heads = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error')
    if (options.method === 'GET') {
      assert.equal(url, `${cdn}/builds/${commit}.json`)
      return Response.json(index)
    }
    assert.equal(options.method, 'HEAD')
    heads.push(url)
    return installer()
  })
  const preview = await syncDesktopVersion(commit.slice(0, 7).toUpperCase(), { file, cwd, dryRun: true })
  assert.equal(readFileSync(file, 'utf8'), original)
  const prefix = `${cdn}/${version}-${timestamp}/stablog-${version}-`
  const downloads = {
    'win-x64': prefix + 'win-x64.exe', 'mac-arm64': prefix + 'mac-arm64.dmg', 'mac-x64': prefix + 'mac-x64.dmg',
  }
  assert.deepEqual(heads, Object.values(downloads))
  const expected = { version, publishedAt: '2026-12-15', changes: ['本次构建'], downloads }
  assert.deepEqual(preview, { commit, changed: true, manifest: { schemaVersion: 1, homepageUrl, ...expected } })
  assert.deepEqual(await syncDesktopVersion(commit, { file, cwd }), preview)
  assert.deepEqual(siteRelease(file), expected)
  assert.equal((await syncDesktopVersion(commit, { file, cwd })).changed, false)
  index.timestamp++
  assert.equal((await syncDesktopVersion(commit, { file, cwd })).changed, true)
  assert.ok(siteRelease(file).downloads['mac-x64'].includes(String(index.timestamp)))
})

test('新构建目录和发布日期使用同一上海日期，拒绝日期错误或包含其他路径的索引', async t => {
  const { file, cwd, commit, index } = fixture(t)
  const folder = `${version}-2026-12-15-${timestamp}`
  const heads = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'GET') return Response.json(index)
    heads.push(url)
    return installer()
  })
  for (const invalid of [folder.replace('12-15', '12-14'), '../' + folder, folder + '/other', null]) {
    index.folder = invalid
    await assert.rejects(syncDesktopVersion(commit, { file, cwd }), /构建索引中的目录名/)
  }
  assert.deepEqual(heads, [])
  assert.equal(readFileSync(file, 'utf8'), original)
  index.folder = folder
  const { manifest } = await syncDesktopVersion(commit, { file, cwd })
  assert.equal(manifest.publishedAt, '2026-12-15')
  assert.equal(heads.length, 3)
  assert.deepEqual(heads, Object.values(manifest.downloads))
  for (const url of heads) assert.ok(url.startsWith(`${cdn}/${folder}/stablog-${version}-`))
})

test('按提交同步完整桌面构建后移除官网回退信息，预览保留原文件', async t => {
  const { file, cwd, commit, index } = fixture(t)
  const downloads = { 'win-x64': null, 'mac-arm64': null, 'mac-x64': null }
  const previousDesktop = { version: '4.2.2', downloads: { ...downloads, 'win-x64': 'https://example.org/old.exe' } }
  const before = JSON.stringify({ ...JSON.parse(original), downloads, previousDesktop })
  writeFileSync(file, before)
  t.mock.method(globalThis, 'fetch', async (_, options) => options.method === 'GET' ? Response.json(index) : installer())
  const preview = await syncDesktopVersion(commit, { file, cwd, dryRun: true })
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.equal(Object.hasOwn(preview.manifest, 'previousDesktop'), false)
  await syncDesktopVersion(commit, { file, cwd })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), preview.manifest)
  const site = siteRelease(file)
  assert.equal(Object.hasOwn(site, 'desktopVersion'), false)
  for (const id of Object.keys(downloads)) assert.ok(site.downloads[id].includes('stablog-' + version + '-' + id))
})

test('版本变化时清除旧插件链接，避免把新版用户引到旧包', async t => {
  const { file, cwd, commit, index } = fixture(t)
  writeFileSync(file, original.replace(version, '4.2.1'))
  t.mock.method(globalThis, 'fetch', async (_, options) => options.method === 'GET' ? Response.json(index) : installer())
  await syncDesktopVersion(commit, { file, cwd })
  assert.equal(siteRelease(file).version, version)
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')).downloads, 'dsh'), false)
})

test('无效提交、未上传、索引与源码不符、下载缺失或空文件均保留原清单', async t => {
  const { file, cwd, commit, index } = fixture(t)
  const sync = () => syncDesktopVersion(commit, { file, cwd })
  let build = () => new Response(null, { status: 404 })
  let mac = () => new Response(null, { status: 403 })
  const fetcher = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method === 'GET') return build()
    return url.endsWith('mac-x64.dmg') ? mac() : installer()
  })
  await assert.rejects(syncDesktopVersion('HEAD', { file, cwd }), /哈希/)
  await assert.rejects(syncDesktopVersion('0'.repeat(40), { file, cwd }), /在本地/)
  assert.equal(fetcher.mock.callCount(), 0)
  await assert.rejects(sync(), /未找到.*构建索引/)
  for (const override of [{ version: '1.0.0' }, { commit: 'abcdef0' }, { timestamp: '../old' }]) {
    build = () => Response.json({ ...index, ...override })
    await assert.rejects(sync(), /构建索引/)
  }
  build = () => Response.json(index)
  await assert.rejects(sync(), /mac-x64.*403/)
  mac = () => installer('0')
  await assert.rejects(sync(), /mac-x64/)
  mac = () => new Response(null, { headers: { 'content-type': 'text/html', 'content-length': '100' } })
  await assert.rejects(sync(), /mac-x64/)
  assert.equal(readFileSync(file, 'utf8'), original)
  mac = () => {
    writeFileSync(file, '用户刚修改的内容')
    return installer()
  }
  await assert.rejects(sync(), /未覆盖本地改动/)
  assert.equal(readFileSync(file, 'utf8'), '用户刚修改的内容')
})

test('只有尚未发布的草稿时，不把它当成本次版本的说明', async t => {
  const { file, cwd, commit, index } = fixture(t, '## 尚未发布\n- 草稿')
  t.mock.method(globalThis, 'fetch', async (_, options) => options.method === 'GET' ? Response.json(index) : installer())
  await assert.rejects(syncDesktopVersion(commit, { file, cwd }), /4\.3\.0-beta\.1/)
  assert.equal(readFileSync(file, 'utf8'), original)
})
