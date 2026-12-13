import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import archiver from 'archiver'
import type { HtmlArtifact } from './html.js'

type Artifact = Omit<HtmlArtifact, 'accountUid'>
type Entry = { path: string; name: string; size: number }

function missing() {
  return Object.assign(new Error('导出文件不存在，请重新导出'), { status: 404 })
}

async function fileInfo(directory: string, artifact: Artifact) {
  const path = await realpath(artifact.archivePath)
  const extension = artifact.id.endsWith('-pdf') ? '.pdf' : artifact.id.endsWith('-md') ? '.md' : '.zip'
  if (dirname(path) !== directory || !path.endsWith(extension) || !artifact.filename.endsWith(extension)
    || /[\\/:*?"<>|\u0000-\u001f]/.test(artifact.filename)) throw missing()
  const info = await stat(path)
  if (!info.isFile() || !info.size) throw missing()
  return { path, size: info.size }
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
  const file = await fileInfo(join(await realpath(root), jobId), artifact)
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
  const directory = join(await realpath(root), jobId)
  const entries: Entry[] = []
  const names = new Set<string>()
  // 先检查所有已登记文件，避免把缺卷或含临时文件的打包结果交给用户。
  for (const artifact of artifacts) {
    if (response.destroyed) return
    const { accountUid, filename } = artifact
    const name = `${accountUid}/${filename}`
    if (!/^\d{1,25}$/.test(accountUid) || names.has(name)) throw missing()
    names.add(name)
    entries.push({ name, ...await fileInfo(directory, artifact) })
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
