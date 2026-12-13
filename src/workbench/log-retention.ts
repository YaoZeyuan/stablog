import { randomUUID } from 'node:crypto'
import { constants, lstatSync, renameSync, unlinkSync, type Stats } from 'node:fs'
import fs, { type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { responseFilename } from './diagnostic-file.js'

const day = 24 * 60 * 60 * 1000
const limit = 10 * 1024 ** 3
const blockSize = 256 * 1024
const knownFiles = new Set(['events.jsonl', 'failures.jsonl', 'report.json', 'analysis.txt'])
type Scan = { info: Stats; oldest: number; offset: number }
const scans = new Map<string, Scan>()

async function stat(path: string) {
  try { return await fs.lstat(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

// 开发者模式每次请求都会写入一个响应文件。分批统计，避免一次性加载整个目录。
async function* inspect(folder: string, names: string[]) {
  const batch = await Promise.all(names.splice(0).map(async name => {
    const path = join(folder, name)
    return { path, name, info: await stat(path) }
  }))
  for (const file of batch) if (file.info?.isFile() && file.info.nlink === 1) yield file
}

// 只遍历工作台的两级诊断目录。保留开发者开关、未知文件和链接，也不移除仍可能有请求写入的目录。
async function* logFiles(dataDir: string) {
  if (!(await stat(dataDir))?.isDirectory()) return
  yield* inspect(dataDir, ['runtime.log'])
  const root = join(dataDir, 'diagnostics')
  if (!(await stat(root))?.isDirectory()) return
  for await (const scope of await fs.opendir(root)) {
    if (!scope.isDirectory() || (scope.name !== 'service' && !responseFilename.test(scope.name + '.txt'))) continue
    const folder = join(root, scope.name)
    const names: string[] = []
    for await (const { name } of await fs.opendir(folder)) {
      if (!knownFiles.has(name) && !responseFilename.test(name)) continue
      names.push(name)
      if (names.length === 32) yield* inspect(folder, names)
    }
    if (names.length) yield* inspect(folder, names)
  }
}

export async function logBytes(dataDir: string) {
  let bytes = 0
  for await (const { info } of logFiles(dataDir)) bytes += info.size
  return bytes
}

export async function clearLogs(dataDir: string) {
  for await (const { path } of logFiles(dataDir)) {
    scans.delete(path)
    await fs.unlink(path)
  }
}

// 两种写入格式的时间都在行首。失败记录可能包含数百 MB 的返回原文，只检查固定长度的前缀。
async function* expiredRanges(file: FileHandle, scan: Scan, cutoff: number, runtime: boolean) {
  const { size } = scan.info
  const buffer = Buffer.allocUnsafe(blockSize)
  let prefix = ''
  let lineStart = scan.offset
  let oldMessage = false
  let expired: number | undefined
  for (let position = scan.offset; position < size;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - position), position)
    if (!bytesRead) throw new Error('读取时日志被截断')
    const block = buffer.subarray(0, bytesRead)
    for (let i = 0; i < bytesRead;) {
      const newline = block.indexOf(10, i)
      const next = newline < 0 ? bytesRead : newline + 1
      if (prefix.length < 64) prefix += block.toString('latin1', i, Math.min(next, i + 64 - prefix.length))
      i = next
      if (newline < 0 && position + next < size) continue
      const iso = /^\{\s*"time"\s*:\s*"([^"]+)"/.exec(prefix)
      const local = runtime && /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}):/.exec(prefix)
      // 旧 logger 的多行消息沿用首行时间。无法识别的独立记录保留。
      const time = iso ? Date.parse(iso[1]) : local ? Date.parse(local[1].replace(' ', 'T')) : NaN
      if (Number.isFinite(time)) scan.oldest = Math.min(scan.oldest, time)
      if (iso || local) oldMessage = Boolean(local && time < cutoff)
      if (time < cutoff || oldMessage) expired ??= lineStart
      else if (expired !== undefined) {
        yield [expired, lineStart]
        expired = undefined
      }
      prefix = ''
      lineStart = position + next
      if (newline >= 0) scan.offset = lineStart
    }
    position += bytesRead
  }
  if (expired !== undefined) yield [expired, size]
}

function sameFile(info: Stats, current: Stats | undefined) {
  return current?.isFile() && current.nlink === 1 && current.ino === info.ino && current.dev === info.dev
}

async function trim(path: string, info: Stats, cutoff: number, runtime: boolean) {
  // 追加文件的旧内容尚未过期时，从上次完整行的末尾开始。文件被替换、截短或保留期缩短时重新检查。
  const saved = scans.get(path)
  const resume = saved && sameFile(saved.info, info) && saved.oldest >= cutoff
    && (info.size > saved.info.size || (info.size === saved.info.size && info.mtimeMs === saved.info.mtimeMs))
  const scan = { info, offset: resume ? saved.offset : 0, oldest: resume ? saved.oldest : Infinity }
  if (scan.offset === info.size) return
  scans.delete(path)
  const input = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const temp = path + '.' + randomUUID() + '.tmp'
  let output: FileHandle | undefined
  let copied = 0
  async function copy(start: number, end: number) {
    const buffer = Buffer.allocUnsafe(Math.min(blockSize, end - start))
    while (start < end) {
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, end - start), start)
      if (!bytesRead) throw new Error('复制时日志被截断')
      await output.writeFile(buffer.subarray(0, bytesRead))
      copied += bytesRead
      start += bytesRead
    }
  }
  try {
    if (!sameFile(info, await input.stat())) return
    let start = 0
    for await (const [from, to] of expiredRanges(input, scan, cutoff, runtime)) {
      output ??= await fs.open(temp, 'wx', 0o600)
      await copy(start, from)
      start = to
    }
    if (!output) {
      if (scans.size >= 1024) scans.delete(scans.keys().next().value)
      scans.set(path, scan)
      return
    }
    await copy(start, info.size)
    // 按扫描前的大小读取，追上期间追加的尾部。最后复核和替换之间不让出事件循环，
    // 避免覆盖同进程的 appendFileSync。若文件被换掉、截断或持续增长，留到下次清理。
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await input.stat()
      if (!sameFile(info, current) || current.size < info.size) return
      if (current.size === info.size) {
        // Windows 不能用 rename 覆盖仍持有句柄的文件。
        await Promise.all([input.close(), output.close()])
        const last = lstatSync(path, { throwIfNoEntry: false })
        if (!sameFile(info, last) || last.mtimeMs !== info.mtimeMs || last.size !== info.size) return
        if (copied) renameSync(temp, path)
        else unlinkSync(path)
        return
      }
      await copy(info.size, current.size)
      info = current
    }
  } finally {
    await Promise.all([input.close(), output?.close()])
    if (output) await fs.rm(temp, { force: true })
  }
}

export async function pruneLogs(dataDir: string, now = Date.now()) {
  const cutoff = now - (await logBytes(dataDir) > limit ? 1 : 7) * day
  for await (const { path, name, info } of logFiles(dataDir)) {
    if (info.mtimeMs < cutoff) {
      scans.delete(path)
      const response = responseFilename.test(name)
      const current = response ? await stat(path) : lstatSync(path, { throwIfNoEntry: false })
      if (sameFile(info, current) && current.mtimeMs < cutoff && current.size === info.size) {
        // UUID 响应只写入一次。会继续写入的文件在复核后同步移除。
        if (response) await fs.unlink(path)
        else unlinkSync(path)
      }
    } else if (name === 'runtime.log' || name.endsWith('.jsonl')) {
      await trim(path, info, cutoff, name === 'runtime.log')
    }
  }
}
