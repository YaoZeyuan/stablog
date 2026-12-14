import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createVersionCheck } from '../../dist/workbench/version-check.js'

function manifest(version) {
  return {
    schemaVersion: 1,
    version,
    publishedAt: '2026-12-05',
    changes: ['改善预览', '修复年度日历'],
    homepageUrl: 'https://stablog.yaozeyuan.online/',
    downloads: {
      'win-x64': null, 'mac-arm64': null, 'mac-x64': null,
      dsh: `https://github.com/YaoZeyuan/stablog/releases/download/v${version}/dsh-plugin-stablog-${version}.tgz`,
    },
  }
}

async function temporaryDirectory(t) {
  const root = resolve('tmp')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'stablog-version-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('正式版与预发布版按同一个清单的 SemVer 顺序提示更新，忽略构建元数据', async t => {
  const dir = await temporaryDirectory(t)
  for (const [current, version, newer] of [
    ['4.0.0', '4.0.0', false],
    ['4.10.0', '4.9.9', false],
    ['4.2.0', '4.10.0', true],
    ['4.0.9', '4.0.10', true],
    ['4.0.0', '4.1.0-beta.1', true],
    ['4.0.0', '4.0.0-beta.1', false],
    ['4.0.0-beta.9', '4.0.0-beta.10', true],
    ['4.0.0-beta.10', '4.0.0-beta.9', false],
    ['4.0.0-beta.9', '4.0.0', true],
    ['4.0.0-beta.11', '4.0.0-rc.1', true],
    ['4.0.0-alpha.1', '4.0.0-alpha.beta', true],
    ['4.0.0-rc.1', '4.0.0-rc', false],
    ['4.0.0+build.1', '4.0.0+build.2', false],
    ['4.0.0-rc.2+foo', '4.0.0-rc.2+bar', false],
  ]) {
    const service = createVersionCheck(dir, current, async () => Response.json(manifest(version)))
    const result = await service.check()
    assert.equal(result.current, current)
    assert.equal(result.update, newer ? version : undefined, JSON.stringify({ current, version }))
  }
})

test('DSH 只比较清单版本，只有桌面版下载链接时也能提示更新', async t => {
  const data = manifest('4.2.1')
  data.downloads = { 'win-x64': 'https://example.com/6.0.0.exe', 'mac-arm64': null, 'mac-x64': null, dsh: null }
  const dir = await temporaryDirectory(t)
  const check = current => createVersionCheck(dir, current, async () => Response.json(data)).check()
  assert.deepEqual(await check('4.2.1'), { current: '4.2.1' })
  const result = await check('4.2.0')
  assert.equal(result.update, '4.2.1')
  assert.equal(result.downloadUrl, undefined)
})

test('旧版清单可缺省地址，也能读取已核准格式的旧链接，新版留空不恢复旧链接', async t => {
  const dir = await temporaryDirectory(t)
  const { downloads, ...release } = manifest('4.2.1')
  const check = fields => createVersionCheck(dir, '4.2.0', async () => Response.json({ ...release, ...fields })).check()
  assert.equal((await check({})).update, '4.2.1')
  assert.equal((await check({ downloadUrl: downloads.dsh })).downloadUrl, downloads.dsh)
  assert.equal((await check({ downloadUrl: 'https://example.com/other.tgz' })).downloadUrl, undefined)
  for (const links of [{ dsh: null }, {}, null, { dsh: 1 }, 'invalid']) {
    const result = await check({ downloads: links, downloadUrl: downloads.dsh })
    assert.equal(result.update, '4.2.1')
    assert.equal(result.downloadUrl, undefined)
  }
})

test('只读文档站清单，不发送登录信息，并发和重复自动检查只请求一次', async t => {
  const dir = await temporaryDirectory(t)
  const requests = []
  const gate = Promise.withResolvers()
  const release = manifest('4.0.1')
  const service = createVersionCheck(dir, '4.0.0', async (url, options) => {
    requests.push(new Request(url, options))
    await gate.promise
    return Response.json(release)
  })
  const checks = [service.check(), service.check(), service.check(true)]
  gate.resolve()
  const results = await Promise.all(checks)
  for (const result of [...results, await service.check()]) {
    assert.equal(result.update, '4.0.1')
    assert.deepEqual(result.changes, release.changes)
    assert.equal(result.publishedAt, release.publishedAt)
    assert.equal(result.homepageUrl, release.homepageUrl)
    assert.equal(result.downloadUrl, release.downloads.dsh)
  }
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'GET')
  assert.equal(requests[0].url, 'https://stablog.yaozeyuan.online/version.json')
  for (const name of ['Cookie', 'Authorization', 'x-stablog-session']) {
    assert.equal(requests[0].headers.has(name), false)
  }
  await service.check(true)
  assert.equal(requests.length, 2)
})

test('关闭偏好跨重启保留，手动检查仍能看到该版本，新版本会再次提示', async t => {
  const dir = await temporaryDirectory(t)
  let latest = '4.0.1'
  const start = () => createVersionCheck(dir, '4.0.0', async () => Response.json(manifest(latest)))
  const service = start()
  assert.equal((await service.check()).update, latest)
  await service.dismiss(latest)
  assert.equal((await service.check()).dismissed, true)
  const restarted = start()
  assert.partialDeepStrictEqual(await restarted.check(), { update: latest, dismissed: true })
  assert.equal((await restarted.check(true)).update, latest)
  latest = '4.0.2'
  const result = await restarted.check(true)
  assert.equal(result.update, latest)
  assert.notEqual(result.dismissed, true)
})

test('网络或清单异常不能误报已是最新版，恢复后可以手动重试', async t => {
  const dir = await temporaryDirectory(t)
  const release = manifest('4.0.1')
  const failures = [
    () => { throw new Error('offline') },
    () => Response.json(release, { status: 503 }),
    () => new Response('<html>404</html>'),
    () => Response.json({}),
    () => Response.json({ latest: '4.0.1', beta: '4.0.2-beta.1' }),
    () => Response.json(manifest('4.00.1')),
    () => Response.json(manifest('4.0.1-beta.01')),
    () => Response.json(manifest('4.0.1<script>')),
    () => Response.json(manifest(401)),
    () => Response.json({ ...release, schemaVersion: 2 }),
    () => Response.json({ ...release, publishedAt: '   ' }),
    () => Response.json({ ...release, changes: [{ html: '<script>' }] }),
  ]
  for (const fail of failures) {
    let offline = true
    const service = createVersionCheck(dir, '4.0.0', async () => offline ? fail() : Response.json(release))
    await assert.rejects(service.check(), String(fail))
    offline = false
    assert.equal((await service.check(true)).update, '4.0.1')
  }
})

test('清单必须指定稳部落文档站首页', async t => {
  const dir = await temporaryDirectory(t)
  const release = manifest('4.0.1')
  for (const homepageUrl of [
    undefined, null, '',
    'http://stablog.yaozeyuan.online/',
    'https://stablog.yaozeyuan.online.example.org/',
    'https://stablog.yaozeyuan.online@other.example/',
    'https://stablog.yaozeyuan.online/downloads/',
  ]) {
    const service = createVersionCheck(dir, '4.0.0', async () => Response.json({ ...release, homepageUrl }))
    await assert.rejects(service.check(), String(homepageUrl))
  }
})

test('downloads.dsh 缺失或不匹配官方 GitHub Release 时仍提示新版本，不返回下载链接', async t => {
  const dir = await temporaryDirectory(t)
  const release = manifest('4.0.1')
  const url = release.downloads.dsh
  for (const dsh of [
    undefined, null, '', '   ',
    'https://stablog.yaozeyuan.online/downloads/dsh-plugin-stablog-4.0.1.tgz',
    url.replace('https:', 'http:'),
    url.replace('github.com/', 'github.com.example.org/'),
    url.replace('YaoZeyuan', 'other-user'),
    url.replace('/stablog/', '/other-repo/'),
    url.replace('/v4.0.1/', '/v4.0.2/'),
    url.replace('dsh-plugin-stablog', 'other-package'),
    url.replace('4.0.1.tgz', '4.0.2.tgz'),
    manifest('4.0.2').downloads.dsh,
  ]) {
    const service = createVersionCheck(dir, '4.0.0', async () => Response.json({ ...release, downloads: { dsh } }))
    const result = await service.check()
    assert.equal(result.update, release.version)
    assert.equal(result.homepageUrl, release.homepageUrl)
    assert.equal(result.downloadUrl, undefined, String(dsh))
  }
})
