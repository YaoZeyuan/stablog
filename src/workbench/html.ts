import { createWriteStream, realpathSync } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import archiver from 'archiver'
import type { GenerateCustomer } from '../command/generate/customer.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'

export interface HtmlArtifact {
  accountUid: string
  id: string
  filename: string
  archivePath: string
}

export interface RenderHtmlOptions {
  config: BackupTaskConfig
  jobId: string
  signal?: AbortSignal
  onVolumePublished?: (artifact: HtmlArtifact) => void | Promise<void>
  runtimeDirectory?: string
}

const require = createRequire(import.meta.url)
const defaultRuntimeDirectory = fileURLToPath(new URL('../', import.meta.url))

async function archiveReady(archivePath: string) {
  const info = await stat(archivePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  return Boolean(info?.isFile() && info.size > 0)
}

async function createZip(directory: string, archivePath: string, signal?: AbortSignal) {
  const archive = archiver('zip', { zlib: { level: 6 } })
  const write = pipeline(archive, createWriteStream(archivePath, { flags: 'wx' }), { signal })
  try {
    archive.directory(directory, false)
    await Promise.all([archive.finalize(), write])
  } catch (error) {
    archive.abort()
    await write.catch(() => {})
    throw error
  }
}

export async function renderHtml({
  config, jobId, signal, onVolumePublished, runtimeDirectory = defaultRuntimeDirectory,
}: RenderHtmlOptions): Promise<HtmlArtifact[]> {
  if (typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(jobId)) {
    throw new Error('无效的 HTML 归档任务编号')
  }
  const { default: Generator } = require(join(runtimeDirectory, 'command/generate/customer.js')) as {
    default: typeof GenerateCustomer
  }
  const paths = require(join(runtimeDirectory, 'config/path.js')).default as {
    htmlOutputPath: string
  }
  await mkdir(paths.htmlOutputPath, { recursive: true })
  const outputDirectory = realpathSync(paths.htmlOutputPath)
  const plannedJobDirectory = join(outputDirectory, jobId)
  await mkdir(plannedJobDirectory, { recursive: true })
  const jobDirectory = realpathSync(plannedJobDirectory)
  if (dirname(jobDirectory) !== outputDirectory) {
    throw new Error('HTML 归档目录超出输出范围')
  }
  const archiveList: HtmlArtifact[] = []

  const generator = new Generator()
  await generator.execute({
    config,
    signal,
    async writeVolume({ authorUid, number, title, fingerprint }, render) {
      signal?.throwIfAborted()
      if (!/^\d+$/.test(authorUid) || !Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
        throw new Error('无效的微博 HTML 分卷编号')
      }
      const id = `${authorUid}-${number}`
      const archivePath = join(jobDirectory, `${id}-${fingerprint}.zip`)
      const stagingDirectory = join(jobDirectory, `.${id}.pending`)
      await rm(stagingDirectory, { recursive: true, force: true })
      if (!(await archiveReady(archivePath))) {
        await mkdir(stagingDirectory)
        try {
          const htmlDirectory = join(stagingDirectory, 'html-book')
          const pendingArchive = join(stagingDirectory, 'archive.zip')
          await render(htmlDirectory)
          await createZip(htmlDirectory, pendingArchive, signal)
          signal?.throwIfAborted()
          await rename(pendingArchive, archivePath)
        } finally {
          await rm(stagingDirectory, { recursive: true, force: true })
        }
      }
      const artifact = { id, accountUid: authorUid, filename: `${title}.zip`, archivePath }
      await onVolumePublished?.(artifact)
      archiveList.push(artifact)
    },
  })

  return archiveList
}
