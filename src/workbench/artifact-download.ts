import { createReadStream } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import archiver from 'archiver'
import type { HtmlArtifact } from './html.js'
import { isBookName, isJobFolder } from './book-path.js'
import { openLocalPath } from './open-local.js'

type Artifact = Omit<HtmlArtifact, 'accountUid'> & { outputFolder?: string }
type Entry = { path: string; name: string; size: number }

function missing() {
  return Object.assign(new Error('导出文件不存在，请重新导出'), { status: 404 })
}

async function outputRoot(root: string) {
  if (!(await lstat(root)).isDirectory()) throw missing()
  return realpath(root)
}

function fileExtension(artifact: Artifact) {
  if (artifact.id.endsWith('-pdf')) return '.pdf'
  if (artifact.id.endsWith('-md')) return '.md'
  // 旧任务仍有 ZIP 下载记录。新 HTML 卷只登记阅读目录。
  return artifact.filename.endsWith('.zip') ? '.zip' : null
}

function bookPath(root: string, jobId: string, artifact: Artifact) {
  const folder = basename(dirname(artifact.archivePath))
  const extension = fileExtension(artifact)
  const name = basename(artifact.archivePath)
  if (!isJobFolder(folder, jobId) || (folder !== jobId && folder !== artifact.outputFolder)
    || !isBookName(name) || !isBookName(artifact.filename)
    || (extension && (!name.endsWith(extension) || !artifact.filename.endsWith(extension)))
    || ((folder !== jobId || !extension) && name !== artifact.filename)) throw missing()
  return join(root, folder, name)
}

async function fileInfo(root: string, jobId: string, artifact: Artifact) {
  if (!fileExtension(artifact)) {
    throw Object.assign(new Error('HTML 已生成阅读目录，请点「打开」后复制整个文件夹'), { status: 409 })
  }
  const path = bookPath(root, jobId, artifact)
  if (await realpath(artifact.archivePath) !== path) throw missing()
  const info = await lstat(path)
  if (!info.isFile() || !info.size) throw missing()
  return { path, size: info.size }
}

async function openBook(path: string, folder: boolean) {
  try { await openLocalPath(path) }
  catch (cause) {
    const message = folder ? '无法打开电子书文件夹，请检查系统文件管理器' : '无法打开电子书，请检查默认应用或另存文件后打开'
    throw Object.assign(new Error(message, { cause }), { status: 500 })
  }
}

export async function openTaskFolder(root: string, jobId: string, artifact: Artifact) {
  const folder = dirname(bookPath(await outputRoot(root), jobId, artifact))
  if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) throw missing()
  await openBook(folder, true)
}

export async function openArtifact(root: string, jobId: string, artifact: Artifact) {
  const output = await outputRoot(root)
  const extension = fileExtension(artifact)
  if (extension) {
    const { path } = await fileInfo(output, jobId, artifact)
    return openBook(extension === '.zip' ? dirname(path) : path, extension === '.zip')
  }
  const folder = bookPath(output, jobId, artifact)
  if (!(await lstat(folder)).isDirectory() || await realpath(artifact.archivePath) !== folder) throw missing()
  const index = await lstat(join(folder, 'index.html'))
  if (!index.isFile() || !index.size) throw missing()
  await openBook(folder, true)
}

export function downloadHeaders(filename: string) {
  return {
    'Content-Type': filename.endsWith('.pdf') ? 'application/pdf'
      : filename.endsWith('.json') ? 'application/json; charset=utf-8'
      : filename.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'application/zip',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()]/g, char => '%' + char.charCodeAt(0).toString(16))}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }
}

export async function sendArtifact(response: ServerResponse, root: string, jobId: string, artifact: Artifact) {
  const file = await fileInfo(await outputRoot(root), jobId, artifact)
  response.writeHead(200, { ...downloadHeaders(artifact.filename), 'Content-Length': file.size })
  await pipeline(createReadStream(file.path), response)
}

// STORE 不改变内容大小。预留本地头、数据描述符和中央目录空间，包含 ZIP64 哨兵边界。
export function needsZip64(entries: Pick<Entry, 'size' | 'name'>[]) {
  return entries.length >= 0xffff
    || entries.reduce((sum, entry) => sum + entry.size + 128 + 2 * Buffer.byteLength(entry.name), 22) >= 0xffffffff
}

async function* readEntry(entry: Entry, signal: AbortSignal) {
  // 轮到本卷才打开，避免大量分卷同时占用文件句柄。客户端取消时终止当前磁盘读取。
  let bytes = 0
  for await (const chunk of createReadStream(entry.path, { signal })) {
    bytes += chunk.length
    yield chunk
  }
  if (bytes !== entry.size) throw new Error('导出文件已变化，请重新下载')
}

export async function sendAllArtifacts(response: ServerResponse, root: string, jobId: string, artifacts: HtmlArtifact[]) {
  if (!artifacts.length) throw missing()
  const directory = await outputRoot(root)
  const entries: Entry[] = []
  const names = new Set<string>()
  // 先检查所有已登记文件，避免把缺卷或含临时文件的打包结果交给用户。
  for (const artifact of artifacts) {
    if (response.destroyed) return
    const { accountUid, filename } = artifact
    const name = `${accountUid}/${filename}`
    if (!/^\d{1,25}$/.test(accountUid) || names.has(name)) throw missing()
    names.add(name)
    entries.push({ name, ...await fileInfo(directory, jobId, artifact) })
  }
  if (response.destroyed) return
  const archive = archiver('zip', { store: true, forceZip64: needsZip64(entries) })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  response.once('close', cancel)
  response.writeHead(200, downloadHeaders('稳部落-全部分卷.zip'))
  const writing = pipeline(archive, response)
  try {
    archive.on('warning', error => archive.destroy(error))
    for (const entry of entries) {
      archive.append(Readable.from(readEntry(entry, controller.signal), { objectMode: false }), { name: entry.name })
    }
    await Promise.all([archive.finalize(), writing])
  } catch (error) {
    cancel()
    archive.abort()
    archive.destroy()
    await writing.catch(() => {})
    throw error
  } finally {
    response.off('close', cancel)
  }
}
