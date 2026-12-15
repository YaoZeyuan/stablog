import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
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

test('缓存和电子书分开统计，默认保留导出文件，勾选删除后仍保留档案和任务', async t => {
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
  const clearBooks = () => post('cache/clear', { confirmed: true, includeBooks: true })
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
    assert.equal(initial.outputBytes, 0)
    assert.equal(initial.bookCount, 0)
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
    assert.deepEqual(args, [await realpath(dataDir)])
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
    assert.equal((await post('cache/clear', { confirmed: true, includeBooks: 'true' })).status, 400)
    assert.equal((await post('cache/clear', { includeBooks: true })).status, 400)
    assert.equal((await post('cache/clear', { confirmed: true, includeBooks: true, path: '..' })).status, 400)
    assert.equal((await post('cache/clear', { confirmed: true, path: '..' })).status, 400)
    assert.equal((await post('cache/clear?path=..', { confirmed: true })).status, 400)

    const task = { configList: [{ uid: '42' }], exportMarkdown: true, exportPdf: false }
    const created = await post('jobs', task)
    assert.equal(created.status, 201)
    await stateWhen(({ jobs }) => jobs[0].status === 'running')
    assert.equal((await clear()).status, 409)
    assert.equal((await clearBooks()).status, 409)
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
    const empty = { cacheBytes: 0, logBytes: 0, outputBytes: 0, bookCount: 0 }
    assert.deepEqual(await (await clear()).json(), empty)
    for (const folder of [imgCachePath, htmlCachePath]) assert.deepEqual(await readdir(folder), [])
    const log = await (await api('log')).json()
    assert.equal(log.developer, true)
    assert.equal(log.text, '')
    assert.equal((await (await api('state')).json()).cacheBytes, 0)
    assert.equal((await (await api('archives/42')).json()).total, 1)

    // 清理后可继续使用缓存，已有成品及下载索引也可在下次清理后继续使用。
    await writeFile(join(imgCachePath, 'new.jpg'), 'new')
    const { id } = await (await post('jobs', { ...task, isSkipFetch: true, exportHtml: true, imageQuilty: 'none' })).json()
    const state = await stateWhen(({ jobs, cacheBytes, logBytes, bookCount }) =>
      jobs.find(job => job.id === id)?.status === 'complete' && cacheBytes - logBytes === 3 && bookCount === 2)
    assert.equal(state.jobs.length, 2)
    const [html, file] = state.jobs.find(job => job.id === id).artifacts
    const artifact = 'artifacts/' + id + '/' + file.id
    assert.equal(state.bookCount, 2)
    assert.ok(state.outputBytes > 0)
    assert.deepEqual(await (await clear()).json(), { ...empty, bookCount: 2, outputBytes: state.outputBytes })
    assert.deepEqual(await (await post(artifact + '/open')).json(), { opened: true })
    const [opened] = launch.mock.calls.at(-1).arguments[1]
    assert.ok(opened.endsWith(file.filename))
    assert.match(opened, /合成账号\(42\)-生成于-\d{4}-\d{2}-\d{2}[/\\]/)
    const volume = `artifacts/${id}/${html.id}/open`
    const folder = `artifacts/${id}/all/folder`
    assert.equal((await post(folder, { path: '..' })).status, 400)
    assert.deepEqual(await (await post(folder)).json(), { opened: true })
    assert.deepEqual(launch.mock.calls.at(-1).arguments[1], [dirname(opened)])
    assert.deepEqual(await (await post(volume)).json(), { opened: true })
    const reader = join(dirname(opened), html.filename)
    assert.deepEqual(launch.mock.calls.at(-1).arguments[1], [reader])
    assert.match(await readFile(join(reader, 'index.html'), 'utf8'), /合成账号/)
    assert.match(await (await api(artifact)).text(), /保留这条微博/)
    // 客户端收到最后一个字节时，服务端可能还未关闭文件句柄。在此期间清理必须拒绝。
    let result = await clearBooks()
    for (let i = 0; result.status === 409 && i < 20; i++) {
      assert.match((await result.json()).error, /正在使用/)
      await delay(25)
      result = await clearBooks()
    }
    assert.deepEqual(await result.json(), empty)
    assert.equal((await api(artifact)).status, 404)
    assert.equal((await post(volume)).status, 404)
    assert.equal((await post(folder)).status, 404)
    const after = await (await api('state')).json()
    assert.equal(after.jobs.length, 2)
    assert.deepEqual(after.jobs.find(job => job.id === id).artifacts, [])
    assert.equal(after.jobs.find(job => job.id === id).exportProgress.booksCleared, true)
    assert.equal((await (await api('archives/42')).json()).total, 1)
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
    assert.deepEqual(await cache.clear(idle), { cacheBytes: 0, logBytes: 0, outputBytes: 4, bookCount: 0 })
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

test('每任务的各卷只计一次，HTML 目录和 ZIP 均计占用，清理成品不触及同级文件', async t => {
  const paths = await fixture(t)
  const cache = createCache(paths.dataDir, paths, assert.fail)
  const idle = async () => false
  const output = join(paths.dataDir, '稳部落输出的电子书')
  const first = join(output, '任务一')
  const other = join(output, '任务二')
  const copy = join(paths.dataDir, '另存.pdf')
  const login = join(paths.dataDir, 'login.json')
  const empty = { cacheBytes: 0, logBytes: 0, outputBytes: 0, bookCount: 0 }
  try {
    await cache.prepare()
    assert.deepEqual(await cache.clear(idle), empty)
    await mkdir(join(first, '第一卷', 'html'), { recursive: true })
    await mkdir(join(first, '第二卷'))
    await mkdir(other)
    for (const file of [
      join(first, '第一卷.zip'), join(first, '第一卷', 'index.html'), join(first, '第二卷', 'index.html'),
      join(first, '第一卷', 'attachment.pdf'), join(first, '第一卷', 'html', 'index.html'),
      join(first, '第一卷.pdf'), join(first, '第一卷.md'), join(other, '第一卷.zip'),
      join(first, 'incomplete.tmp'), copy, login,
    ]) await writeFile(file, 'x')
    assert.deepEqual(await cache.clear(idle), { ...empty, outputBytes: 9, bookCount: 5 })
    await unlink(join(first, '第一卷.zip'))
    assert.deepEqual(await cache.clear(idle), { ...empty, outputBytes: 8, bookCount: 5 })
    let calls = 0
    const forget = async () => {
      calls++
      await assert.rejects(cache.use(async () => {}), { status: 409 })
    }
    await cache.use(() => assert.rejects(cache.clear(idle, true, forget), { status: 409 }))
    await writeFile(join(paths.dataDir, 'runtime.log'), 'log')
    await writeFile(join(paths.imgCachePath, 'photo.jpg'), 'photo')
    assert.deepEqual(await cache.clear(idle, true, forget), empty)
    assert.equal(calls, 1)
    for (const folder of [output, paths.imgCachePath, paths.htmlCachePath]) assert.deepEqual(await readdir(folder), [])
    for (const file of [copy, login]) assert.equal(await readFile(file, 'utf8'), 'x')
  } finally { await cache.dispose() }
})

test('清理电子书拒绝输出目录和内部指向其他目录的链接，常规清缓存独立可用', async t => {
  const paths = await fixture(t)
  const cache = createCache(paths.dataDir, paths, () => {})
  const idle = async () => false
  const output = join(paths.dataDir, '稳部落输出的电子书')
  const outside = join(paths.dataDir, '其他目录')
  const protectedFile = join(outside, '保留.md')
  try {
    await cache.prepare()
    await mkdir(outside)
    await writeFile(protectedFile, 'safe')
    await symlink(outside, output, 'junction')
    assert.deepEqual(await cache.clear(idle), { cacheBytes: 0, logBytes: 0 })
    await assert.rejects(cache.clear(idle, true, assert.fail), { status: 500 })
    await unlink(output)
    const task = join(output, '任务')
    await mkdir(task, { recursive: true })
    await writeFile(join(task, 'keep.pdf'), 'book')
    await symlink(outside, join(task, '阅读目录'), 'junction')
    await assert.rejects(cache.clear(idle, true, assert.fail), { status: 500 })
    assert.equal(await readFile(join(task, 'keep.pdf'), 'utf8'), 'book')
    assert.equal(await readFile(protectedFile, 'utf8'), 'safe')
  } finally { await cache.dispose() }
})
