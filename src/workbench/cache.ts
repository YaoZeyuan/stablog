import { lstat, mkdir, opendir, realpath, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { clearLogs, logBytes } from './log-retention.js'
import { openLocalPath } from './open-local.js'

type Usage = { cacheBytes?: number | null; logBytes?: number | null; outputBytes?: number | null; bookCount?: number | null }
type VisitOptions = { mode: 'measure' | 'check' | 'clear'; signal?: AbortSignal; onFile?: (path: string) => void }

class CacheError extends Error {
  constructor(readonly status: number, message: string, cause?: unknown) { super(message, { cause }) }
}

async function checkDirectory(path: string) {
  // lstat 同时拒绝 Windows 目录联接。每层都校验真实位置，避免经链接进入缓存目录以外。
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('目录无效')
}

async function visit(directory: string, options: VisitOptions): Promise<number> {
  const { mode, signal, onFile } = options
  const clear = mode === 'clear'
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
          if (info.isFile()) {
            total += info.size
            onFile?.(path)
          }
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
      total += await visit(path, options)
      if (clear) await rmdir(path)
    } else if (entry.isFile()) {
      if (mode === 'check') continue
      files.push(path)
      if (files.length === 32) await flush()
    } else if (mode !== 'measure') throw new Error('目录中存在链接或特殊文件')
  }
  await flush()
  return total
}

async function visitOutput(directory: string, options: VisitOptions) {
  try { return await visit(directory, options) }
  catch (error) {
    if (error.code === 'ENOENT' && error.path === directory) return 0
    throw error
  }
}

async function measureOutput(directory: string, signal: AbortSignal) {
  const books = new Set<string>()
  const outputBytes = await visitOutput(directory, {
    mode: 'measure', signal,
    onFile(path) {
      // 全部文件都计入空间。只按「任务/成品」计数，阅读目录的入口和同名 ZIP 代表同一本书。
      if (/\.(pdf|md|zip)$/i.test(path) && dirname(dirname(path)) === directory) {
        books.add(path.replace(/\.zip$/i, '.zip'))
      } else if (path.endsWith(sep + 'index.html') && dirname(dirname(dirname(path))) === directory) {
        books.add(dirname(path) + '.zip')
      }
    },
  })
  return { outputBytes, bookCount: books.size }
}

export function createCache(dataDir: string, paths: { cachePath: string; imgCachePath: string; htmlCachePath: string },
  onError: (error: unknown) => void) {
  if (paths.cachePath !== resolve(dataDir, '缓存文件')) throw new Error('缓存目录无效')
  let usage: Usage = { cacheBytes: null, logBytes: null, outputBytes: null, bookCount: null }
  let scanning: Promise<void> | undefined
  let pending = false
  let clearing = false
  let users = 0
  const stop = new AbortController()
  let root: string
  let outputPath: string

  async function prepare() {
    // 运行期间不重新绑定已被移动的数据目录。先检查父级，再创建并校验固定子目录。
    const expected = join(await realpath(dataDir), '缓存文件')
    root ??= expected
    if (expected !== root) throw new Error('数据目录已变更')
    outputPath = join(dirname(root), '稳部落输出的电子书')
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
    const cached = await visit(root, { mode: 'measure', signal: stop.signal })
    const logs = await logBytes(dataDir)
    const output = await measureOutput(outputPath, stop.signal).catch(error => {
      // 电子书目录不可读时仍可查看和清理缓存。
      if (!stop.signal.aborted) onError(error)
      return {}
    })
    return { cacheBytes: cached + logs, logBytes: logs, ...output }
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

  async function clear(hasActiveJobs: () => Promise<boolean>, includeBooks = false, onBooksCleared?: () => Promise<void>) {
    if (clearing || users) throw new CacheError(409, '缓存正在使用中，请稍后重试')
    clearing = true
    try {
      if (await hasActiveJobs()) throw new CacheError(409, '请先暂停或等待排队和运行中的任务结束，再清空缓存')
      await scanning
      try {
        const directory = await prepare()
        if (includeBooks) {
          // 先检查两棵目录，避免遇到链接时才发现有一部分成品已被移除。删除时仍逐层复核。
          await visit(directory, { mode: 'check' })
          await visitOutput(outputPath, { mode: 'check' })
        }
        try { await visit(directory, { mode: 'clear' }) }
        finally { await prepare() }
        if (includeBooks) {
          await visitOutput(outputPath, { mode: 'clear' })
          await onBooksCleared?.()
        }
        await clearLogs(dataDir)
        usage = await measure()
        pending = false
        return usage
      } catch (error) {
        usage = {}
        pending = true
        const target = includeBooks ? '缓存、日志和电子书' : '缓存和日志'
        throw new CacheError(500, '未能清空全部' + target + '，请检查目录权限、链接或文件占用后重试', error)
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
        try {
          const parent = dirname(await prepare())
          await checkDirectory(parent)
          await openLocalPath(parent)
        } catch (error) { throw new CacheError(500, '无法打开数据目录，请复制缓存路径，在文件管理器中打开上一级目录', error) }
      })
    },
    async dispose() { stop.abort(); await scanning },
  }
}
