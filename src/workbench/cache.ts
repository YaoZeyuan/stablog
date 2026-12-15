import childProcess from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, opendir, realpath, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { clearLogs, logBytes } from './log-retention.js'

class CacheError extends Error {
  constructor(readonly status: number, message: string, cause?: unknown) { super(message, { cause }) }
}

async function checkDirectory(path: string) {
  // lstat 同时拒绝 Windows 目录联接。每层都校验真实位置，避免经链接进入缓存目录以外。
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('缓存目录无效')
}

async function visit(directory: string, clear: boolean, signal?: AbortSignal): Promise<number> {
  await checkDirectory(directory)
  let total = 0
  const files: string[] = []
  // 图片池可能有数十万个文件。逐批读取目录项，限制同时发出的文件系统请求。
  async function flush() {
    if (!files.length) return
    if (clear) await checkDirectory(directory)
    const batch = await Promise.allSettled(files.splice(0).map(async path => {
      try {
        if (clear) await unlink(path)
        else {
          const info = await lstat(path)
          if (info.isFile()) total += info.size
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }))
    const failure = batch.find(item => item.status === 'rejected')
    if (failure) throw failure.reason
  }
  for await (const entry of await opendir(directory)) {
    signal?.throwIfAborted()
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      total += await visit(path, clear, signal)
      if (clear) await rmdir(path)
    } else if (entry.isFile()) {
      files.push(path)
      if (files.length === 32) await flush()
    } else if (clear) throw new Error('缓存中存在链接或特殊文件')
  }
  await flush()
  return total
}

async function openDirectory(path: string) {
  const command = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
    : process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open'
  // 这是用户主动打开的文件管理器。windowsHide 会让 Explorer 创建不可见的窗口。
  const child = childProcess.spawn(command, [path], { stdio: 'ignore', shell: false })
  if (process.platform === 'win32') {
    // 资源管理器可能复用窗口，退出码不能代表打开结果。
    await once(child, 'spawn')
    child.unref()
  } else {
    const [code] = await once(child, 'close')
    if (code !== 0) throw new Error('文件管理器无法打开目录')
  }
}

export function createCache(dataDir: string, paths: { cachePath: string; imgCachePath: string; htmlCachePath: string },
  onError: (error: unknown) => void) {
  if (paths.cachePath !== resolve(dataDir, '缓存文件')) throw new Error('缓存目录无效')
  let usage: { cacheBytes?: number | null; logBytes?: number | null } = { cacheBytes: null, logBytes: null }
  let scanning: Promise<void> | undefined
  let pending = false
  let clearing = false
  let users = 0
  const stop = new AbortController()
  let root: string

  async function prepare() {
    // 运行期间不重新绑定已被移动的数据目录。先检查父级，再创建并校验固定子目录。
    const expected = join(await realpath(dataDir), '缓存文件')
    root ??= expected
    if (expected !== root) throw new Error('数据目录已变更')
    await mkdir(root, { recursive: true })
    await checkDirectory(root)
    for (const path of [paths.imgCachePath, paths.htmlCachePath]) {
      if (dirname(path) !== paths.cachePath) throw new Error('缓存子目录无效')
      const folder = join(root, basename(path))
      await mkdir(folder, { recursive: true })
      await checkDirectory(folder)
    }
    return root
  }

  async function measure() {
    // 统计只读取工作台启动时校验过的目录，不在后台重建手动移走的目录。
    const cached = await visit(root, false, stop.signal)
    const logs = await logBytes(dataDir)
    return { cacheBytes: cached + logs, logBytes: logs }
  }

  function refresh() {
    if (stop.signal.aborted) return
    if (scanning || clearing) { pending = true; return }
    pending = false
    scanning = measure().then(size => { usage = size }).catch(error => {
      usage = {}
      if (!stop.signal.aborted) onError(error)
    }).finally(() => {
      scanning = undefined
      if (pending) refresh()
    })
  }

  // 提交任务到入队，以及读取预览图的整个过程都占用缓存。先禁止新使用者，再异步检查两条队列。
  async function use<T>(action: () => Promise<T>) {
    if (clearing) throw new CacheError(409, '正在清空缓存，请稍后重试')
    users++
    try { return await action() } finally { users-- }
  }

  async function clear(hasActiveJobs: () => Promise<boolean>) {
    if (clearing || users) throw new CacheError(409, '缓存正在使用中，请稍后重试')
    clearing = true
    try {
      if (await hasActiveJobs()) throw new CacheError(409, '请先暂停或等待排队和运行中的任务结束，再清空缓存')
      await scanning
      try {
        const directory = await prepare()
        try { await visit(directory, true) }
        finally { await prepare() }
        await clearLogs(dataDir)
        usage = await measure()
        pending = false
        return usage
      } catch (error) {
        usage = {}
        pending = true
        throw new CacheError(500, '未能清空全部缓存和日志，请检查目录权限、链接或文件占用后重试', error)
      }
    } finally {
      clearing = false
      if (pending) refresh()
    }
  }

  return {
    prepare, refresh, use, clear,
    get usage() { return usage },
    async open() {
      return use(async () => {
        try { await openDirectory(await prepare()) }
        catch (error) { throw new CacheError(500, '无法打开缓存目录，请检查目录和系统文件管理器', error) }
      })
    },
    async dispose() { stop.abort(); await scanning },
  }
}
