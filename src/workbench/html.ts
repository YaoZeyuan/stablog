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
  stage: 'preparing' | 'images' | 'packing' | 'pdf' | 'markdown' | 'complete'
  pages: number
  volumes: number
  completedVolumes: number
  reusedVolumes: number
  pdfTotal?: number
  pdfProcessed?: number
  reusedPdfs?: number
  pdfVolumes?: number
  pdfPart?: import('./pdf-volumes.js').PdfPartProgress
  latestPdfId?: string
  oversizedPdfs?: number
  markdownTotal?: number
  markdownProcessed?: number
  markdownVolumes?: number
}

export interface RenderHtmlOptions {
  onProgress?: (progress: HtmlProgress) => void
  config: BackupTaskConfig
  jobId: string
  signal?: AbortSignal
  onVolumePublished?: (artifact: HtmlArtifact) => void | Promise<void>
  onPdfNamesReady?: (files: HtmlArtifact[]) => Promise<void>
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
  config, jobId, signal, onProgress, onVolumePublished, onPdfNamesReady, runtimeDirectory = defaultRuntimeDirectory,
}: RenderHtmlOptions): Promise<HtmlArtifact[]> {
  if (typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(jobId)) {
    throw new Error('无效的归档任务编号')
  }
  if (!config.exportHtml && !config.exportPdf && !config.exportMarkdown) throw new Error('请至少选择一种导出格式（PDF、纯文本或 HTML）')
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
    throw new Error('归档目录超出输出范围')
  }
  const archiveList: HtmlArtifact[] = []

  const progress: HtmlProgress = {
    stage: 'preparing', pages: 0, volumes: 0, completedVolumes: 0, reusedVolumes: 0,
    total: 0, downloaded: 0, cached: 0, failed: 0,
    ...(config.exportPdf && { pdfTotal: 0, pdfProcessed: 0, reusedPdfs: 0, pdfVolumes: 0, oversizedPdfs: 0 }),
    ...(config.exportMarkdown && { markdownTotal: 0, markdownProcessed: 0, markdownVolumes: 0 }),
  }
  function update(patch: Partial<HtmlProgress>) {
    Object.assign(progress, patch)
    onProgress?.({ ...progress })
  }

  const stagingRoot = join(jobDirectory, '.pending')
  const ready = new Set<string>()
  const pdfAccounts = new Map<string, import('./pdf-volumes.js').PdfVolumes>()
  const skippedPosts = new Map<string, number>()
  let printer: import('./pdf.js').PdfExporter | undefined
  async function publish(artifact: HtmlArtifact) {
    await onVolumePublished?.(artifact)
    archiveList.push(artifact)
  }
  function volumePaths({ authorUid, number, fingerprint }: HtmlVolume) {
    if (!/^\d+$/.test(authorUid) || !Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new Error('无效的微博分卷编号')
    }
    const id = `${authorUid}-${number}`
    const stagingDirectory = join(stagingRoot, id)
    const archivePath = join(jobDirectory, `${id}-${fingerprint}.zip`)
    return { id, archivePath, stagingDirectory, htmlDirectory: join(stagingDirectory, 'html-book') }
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
      async writeMarkdown(uid, author, posts) {
        const { writeMarkdown } = await import('./markdown.js')
        const before = progress.markdownProcessed
        update({ stage: 'markdown', markdownTotal: before + posts.length })
        await writeMarkdown({
          uid, author, posts, byYear: config.volumeSplitBy === 'year', directory: jobDirectory, staging: stagingRoot, signal,
          progress: count => update({ markdownProcessed: before + count }),
          async publish(artifact) {
            await publish(artifact)
            update({ markdownVolumes: progress.markdownVolumes + 1 })
          },
        })
        if (config.exportHtml || config.exportPdf) update({ stage: 'preparing' })
      },
      async prepareVolume(volume) {
        signal?.throwIfAborted()
        const { id, archivePath, htmlDirectory } = volumePaths(volume)
        if (config.exportHtml && await archiveReady(archivePath)) {
          ready.add(archivePath)
          progress.reusedVolumes++
        }
        if (config.exportPdf) {
          let account = pdfAccounts.get(volume.authorUid)
          if (!account) {
            const { PdfVolumes, pdfPolicy } = await import('./pdf-volumes.js')
            account = new PdfVolumes(jobDirectory, stagingRoot, volume, pdfPolicy(config), async (file, reused, oversized) => {
              await publish(file)
              progress.pdfVolumes++
              if (reused) progress.reusedPdfs++
              if (oversized) progress.oversizedPdfs++
              update({ latestPdfId: file.id, pdfPart: undefined })
            }, signal, pdfPart => update({ pdfPart }))
            pdfAccounts.set(volume.authorUid, account)
            await account.restore()
          }
          const skip = account.skipIn(volume.postCount)
          skippedPosts.set(id, skip)
          progress.pdfTotal += volume.postCount - skip
        }
        if (config.exportHtml) progress.volumes++
        update({})
        if ((config.exportHtml && !ready.has(archivePath)) || (config.exportPdf && skippedPosts.get(id) < volume.postCount)) return htmlDirectory
      },
      async writeVolume(volume, render) {
        signal?.throwIfAborted()
        const { id, archivePath, stagingDirectory, htmlDirectory } = volumePaths(volume)
        const account = pdfAccounts.get(volume.authorUid)
        const skipped = skippedPosts.get(id) ?? 0
        const print = account && skipped < volume.postCount
        const pack = config.exportHtml && !ready.has(archivePath)
        if (pack || print) {
          update({ stage: 'images' })
          await render(htmlDirectory)
        }
        if (pack) {
          const pendingArchive = join(stagingDirectory, 'archive.zip')
          update({ stage: 'packing' })
          await createZip(htmlDirectory, pendingArchive, signal)
          signal?.throwIfAborted()
          await rename(pendingArchive, archivePath)
        }
        if (config.exportHtml) {
          // 两种格式都选时先发布 ZIP，即使系统浏览器无法启动，HTML 仍可保存。
          await publish({ id, accountUid: volume.authorUid, filename: `${volume.title}.zip`, archivePath })
          update({ completedVolumes: progress.completedVolumes + 1 })
        }
        if (print) {
          signal?.throwIfAborted()
          update({ stage: 'pdf', pdfPart: account.currentPart })
          printer ??= new (await import('./pdf.js')).PdfExporter(signal)
          for await (const batch of printer.batches(htmlDirectory, volume, skipped, config.postAtOrderBy)) {
            progress.pdfProcessed += batch.posts.length
            await account.append(batch, generator.imageCacheFiles)
            const pdfPart = account.currentPart
            update({ pdfPart: pdfPart.posts ? pdfPart : undefined })
          }
          // 一年可能包含多个排版批次。已知到达年界时，不等次年的图片和排版。
          if (volume.endsYear && !volume.lastVolume) await account.finishPart()
        }
        if (account && volume.lastVolume) {
          const files = await account.flush()
          await onPdfNamesReady?.(files)
        }
        await rm(stagingDirectory, { recursive: true, force: true })
      },
    })
    update({ stage: 'complete' })
    return archiveList.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
  } finally {
    await printer?.close()
    await rm(stagingRoot, { recursive: true, force: true })
  }
}
