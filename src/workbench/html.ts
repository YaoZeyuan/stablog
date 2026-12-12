import { createWriteStream, realpathSync } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import archiver from 'archiver'
import type { ImageCounts } from '../command/generate/base.js'
import type { GenerateCustomer, HtmlVolume } from '../command/generate/customer.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'

export interface HtmlArtifact {
  accountUid: string
  id: string
  filename: string
  archivePath: string
}

export interface HtmlProgress extends ImageCounts {
  stage: 'preparing' | 'images' | 'packing' | 'pdf' | 'complete'
  pages: number
  volumes: number
  completedVolumes: number
  reusedVolumes: number
  pdfTotal?: number
  pdfProcessed?: number
  reusedPdfs?: number
}

export interface RenderHtmlOptions {
  onProgress?: (progress: HtmlProgress) => void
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
  config, jobId, signal, onProgress, onVolumePublished, runtimeDirectory = defaultRuntimeDirectory,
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

  const progress: HtmlProgress = {
    stage: 'preparing', pages: 0, volumes: 0, completedVolumes: 0, reusedVolumes: 0,
    total: 0, downloaded: 0, cached: 0, failed: 0,
    ...(config.exportPdf && { pdfTotal: 0, pdfProcessed: 0, reusedPdfs: 0 }),
  }
  function update(patch: Partial<HtmlProgress>) {
    Object.assign(progress, patch)
    onProgress?.({ ...progress })
  }

  const stagingRoot = join(jobDirectory, '.pending')
  const ready = new Set<string>()
  let printer: import('./pdf.js').PdfExporter | undefined
  async function publish(artifact: HtmlArtifact) {
    await onVolumePublished?.(artifact)
    archiveList.push(artifact)
  }
  function volumePaths({ authorUid, number, fingerprint }: HtmlVolume) {
    if (!/^\d+$/.test(authorUid) || !Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new Error('无效的微博 HTML 分卷编号')
    }
    const id = `${authorUid}-${number}`
    const stagingDirectory = join(stagingRoot, id)
    const archivePath = join(jobDirectory, `${id}-${fingerprint}.zip`)
    const pdfPath = join(jobDirectory, `${id}-v1-${fingerprint}.pdf`)
    return { id, archivePath, pdfPath, stagingDirectory, htmlDirectory: join(stagingDirectory, 'html-book') }
  }

  signal?.throwIfAborted()
  await rm(stagingRoot, { recursive: true, force: true })
  update({})
  try {
    const generator = new Generator()
    await generator.execute({
      config,
      signal,
      onPage(total) { update({ pages: progress.pages + 1, total }) },
      onImages: update,
      async prepareVolume(volume) {
        signal?.throwIfAborted()
        const { archivePath, pdfPath, htmlDirectory } = volumePaths(volume)
        if (await archiveReady(archivePath)) {
          ready.add(archivePath)
          progress.reusedVolumes++
        }
        if (config.exportPdf) {
          if (await archiveReady(pdfPath)) {
            ready.add(pdfPath)
            progress.reusedPdfs++
          } else {
            progress.pdfTotal += volume.postCount
          }
        }
        update({ volumes: progress.volumes + 1 })
        if (!ready.has(archivePath) || (config.exportPdf && !ready.has(pdfPath))) return htmlDirectory
      },
      async writeVolume(volume, render) {
        signal?.throwIfAborted()
        const { id, archivePath, pdfPath, stagingDirectory, htmlDirectory } = volumePaths(volume)
        const print = config.exportPdf && !ready.has(pdfPath)
        if (!ready.has(archivePath) || print) {
          update({ stage: 'images' })
          await render(htmlDirectory)
        }
        if (!ready.has(archivePath)) {
          const pendingArchive = join(stagingDirectory, 'archive.zip')
          update({ stage: 'packing' })
          await createZip(htmlDirectory, pendingArchive, signal)
          signal?.throwIfAborted()
          await rename(pendingArchive, archivePath)
        }
        // 先发布 ZIP，即使系统浏览器无法启动，HTML 仍可保存。
        await publish({ id, accountUid: volume.authorUid, filename: `${volume.title}.zip`, archivePath })
        if (print) {
          signal?.throwIfAborted()
          update({ stage: 'pdf' })
          printer ??= new (await import('./pdf.js')).PdfExporter(signal)
          const pendingPdf = join(stagingDirectory, 'archive.pdf')
          await printer.write(htmlDirectory, pendingPdf, volume, count => {
            update({ pdfProcessed: progress.pdfProcessed + count })
          })
          signal?.throwIfAborted()
          await rename(pendingPdf, pdfPath)
        }
        if (config.exportPdf) {
          await publish({ id: id + '-pdf', accountUid: volume.authorUid, filename: `${volume.title}.pdf`, archivePath: pdfPath })
        }
        await rm(stagingDirectory, { recursive: true, force: true })
        update({ completedVolumes: progress.completedVolumes + 1 })
      },
    })
    update({ stage: 'complete' })
    return archiveList
  } finally {
    await printer?.close()
    await rm(stagingRoot, { recursive: true, force: true })
  }
}
