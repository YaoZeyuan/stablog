import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'
import { createCache } from '../../dist/workbench/cache.js'
import { startWorkbench } from '../../dist/workbench/server.js'

async function fixture(t) {
  const tmp = resolve('tmp')
  await mkdir(tmp, { recursive: true })
  const dataDir = await mkdtemp(join(tmp, 'stablog-cache-'))
  const cachePath = join(dataDir, '缓存文件')
  const imgCachePath = join(cachePath, 'imgPool')
  const htmlCachePath = join(cachePath, 'html')
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  return { dataDir, cachePath, imgCachePath, htmlCachePath }
}

test('缓存统计只在启动和任务结束后更新，手动清理保留档案、任务和导出文件', async t => {
  const { dataDir, cachePath, imgCachePath, htmlCachePath } = await fixture(t)
  const compressed = join(imgCachePath, 'compaction')
  await mkdir(compressed, { recursive: true })
  await writeFile(join(compressed, 'preview.jpg'), 'small')
  await writeFile(join(imgCachePath, 'original.jpg'), 'original')
  const launch = t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { unref() {} })
    queueMicrotask(() => { child.emit('spawn'); child.emit('close', 0) })
    return child
  })
  const blocked = Promise.withResolvers()
  let checks = 0
  const identity = { state: 'login_required' }
  const token = 'a'.repeat(64)
  const service = await startWorkbench(dataDir, token, () => ({
    status: () => identity,
    async check() { return checks++ === 0 ? identity : blocked.promise },
    async dispose() {},
  }))
  const url = 'http://127.0.0.1:' + service.port + '/api/'
  const api = (path, init = {}) => fetch(url + path, { ...init, headers: { 'x-stablog-session': token } })
  const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data) })
  const clear = () => post('cache/clear', { confirmed: true })
  async function stateWhen(ready) {
    let state
    for (let i = 0; i < 200; i++) {
      state = await (await api('state?jobPage=1')).json()
      if (ready(state)) return state
      await delay(25)
    }
    assert.fail(JSON.stringify(state))
  }
  try {
    const initial = await stateWhen(state => typeof state.cacheBytes === 'number')
    assert.equal(initial.cachePath, await realpath(cachePath))
    assert.ok(initial.logBytes > 0)
    assert.equal(initial.cacheBytes - initial.logBytes, 13)
    await writeFile(join(htmlCachePath, 'cache.html'), 'html')
    for (let i = 0; i < 3; i++) assert.equal((await (await api('state')).json()).cacheBytes, initial.cacheBytes)

    for (const path of ['cache/open', 'cache/clear']) {
      assert.equal((await fetch(url + path, { method: 'POST' })).status, 403)
      assert.equal((await api(path)).status, 404)
    }
    assert.equal((await post('cache/open?path=..')).status, 400)
    assert.equal((await post('cache/open', { path: '..' })).status, 400)
    assert.equal(launch.mock.callCount(), 0)
    assert.deepEqual(await (await post('cache/open')).json(), { opened: true })
    const [command, args, options] = launch.mock.calls[0].arguments
    assert.deepEqual(args, [initial.cachePath])
    if (process.platform === 'win32') {
      assert.match(command, /explorer\.exe$/i)
      assert.ok(!options.windowsHide, '用户打开的资源管理器窗口必须可见')
    }
    assert.equal(options.shell, false)
    launch.mock.mockImplementationOnce(() => { throw new Error('failed to open ' + cachePath) })
    const failed = await post('cache/open')
    assert.equal(failed.status, 500)
    assert.ok(!(await failed.text()).includes('stablog-cache-'))
    assert.equal((await post('cache/clear', { confirmed: false })).status, 400)
    assert.equal((await post('cache/clear', { confirmed: true, path: '..' })).status, 400)
    assert.equal((await post('cache/clear?path=..', { confirmed: true })).status, 400)

    const task = { configList: [{ uid: '42' }], exportMarkdown: true, exportPdf: false }
    const created = await post('jobs', task)
    assert.equal(created.status, 201)
    await stateWhen(({ jobs }) => jobs[0].status === 'running')
    assert.equal((await clear()).status, 409)
    assert.equal(await readFile(join(htmlCachePath, 'cache.html'), 'utf8'), 'html')
    blocked.resolve(identity)
    await stateWhen(({ jobs, cacheBytes, logBytes }) => jobs[0].status === 'waiting_login' && cacheBytes - logBytes === 17)

    const db = new Database(join(dataDir, 'stablog.sqlite'))
    try {
      const user = { id: '42', screen_name: '合成账号' }
      const post = { user, id: '420', mid: '420', text: '保留这条微博', created_timestamp_at: 1735689600 }
      db.prepare('INSERT INTO total_user (account_uid, raw_json) VALUES (?, ?)').run(user.id, JSON.stringify(user))
      db.prepare('INSERT INTO total_mblog (id, account_uid, post_publish_at, raw_json) VALUES (?, ?, ?, ?)')
        .run(post.id, user.id, post.created_timestamp_at, JSON.stringify(post))
    } finally { db.close() }
    await post('developer', { enabled: true })
    const empty = { cacheBytes: 0, logBytes: 0 }
    assert.deepEqual(await (await clear()).json(), empty)
    for (const folder of [imgCachePath, htmlCachePath]) assert.deepEqual(await readdir(folder), [])
    const log = await (await api('log')).json()
    assert.equal(log.developer, true)
    assert.equal(log.text, '')
    assert.equal((await (await api('state')).json()).cacheBytes, 0)
    assert.equal((await (await api('archives/42')).json()).total, 1)

    // 清理后可继续使用缓存，已有成品及下载索引也可在下次清理后继续使用。
    await writeFile(join(imgCachePath, 'new.jpg'), 'new')
    const { id } = await (await post('jobs', { ...task, isSkipFetch: true })).json()
    const state = await stateWhen(({ jobs, cacheBytes, logBytes }) =>
      jobs.find(job => job.id === id)?.status === 'complete' && cacheBytes - logBytes === 3)
    assert.equal(state.jobs.length, 2)
    const [file] = state.jobs.find(job => job.id === id).artifacts
    assert.deepEqual(await (await clear()).json(), empty)
    assert.match(await (await api('artifacts/' + id + '/' + file.id)).text(), /保留这条微博/)
  } finally {
    blocked.resolve(identity)
    await service.close()
  }
})

test('清理与预览、提交任务互斥，链接和目录联接不会把清理范围扩大到成品目录', async t => {
  const paths = await fixture(t)
  const launch = t.mock.method(childProcess, 'spawn', assert.fail)
  const cache = createCache(paths.dataDir, paths, () => {})
  const output = join(paths.dataDir, '稳部落输出的电子书')
  const book = join(output, 'test.pdf')
  await mkdir(output)
  await writeFile(book, 'book')
  const idle = async () => false
  try {
    await cache.prepare()
    await cache.use(() => assert.rejects(cache.clear(idle), { status: 409 }))
    await cache.clear(async () => {
      await assert.rejects(cache.clear(idle), { status: 409 })
      await assert.rejects(cache.use(async () => {}), { status: 409 })
      return false
    })
    const link = join(paths.imgCachePath, 'external')
    await symlink(output, link, 'junction')
    await assert.rejects(cache.clear(idle), { status: 500 })
    assert.equal(await readFile(book, 'utf8'), 'book')
    await unlink(link)
    for (let i = 0; i < 65; i++) await writeFile(join(paths.imgCachePath, i + '.jpg'), 'photo')
    assert.deepEqual(await cache.clear(idle), { cacheBytes: 0, logBytes: 0 })
    const marker = join(paths.cachePath, 'cache.tmp')
    await writeFile(marker, 'unchanged')
    for (const folder of [paths.imgCachePath, paths.htmlCachePath]) {
      await rmdir(folder)
      await symlink(output, folder, 'junction')
      await assert.rejects(cache.prepare())
      await assert.rejects(cache.clear(idle), { status: 500 })
      assert.equal(await readFile(marker, 'utf8'), 'unchanged')
      await unlink(folder)
      await cache.prepare()
    }
    await unlink(marker)
    for (const folder of [paths.imgCachePath, paths.htmlCachePath, paths.cachePath]) await rmdir(folder)
    await symlink(output, paths.cachePath, 'junction')
    await assert.rejects(cache.open(), { status: 500 })
    assert.equal(launch.mock.callCount(), 0)
    await assert.rejects(cache.clear(idle), { status: 500 })
    assert.deepEqual(await readdir(output), ['test.pdf'])
  } finally { await cache.dispose() }
})
