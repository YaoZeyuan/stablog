import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bookDirectory, entry, isBookName, isJobFolder } from './book-path.js'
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
  booksCleared?: boolean
}

export interface RenderHtmlOptions {
  onProgress?: (progress: HtmlProgress) => void
  config: BackupTaskConfig
  jobId: string
  resolveOutputFolder?: (root: string) => Promise<string>
  signal?: AbortSignal
  onVolumePublished?: (artifact: HtmlArtifact) => void | Promise<void>
  onPdfNamesReady?: (files: HtmlArtifact[]) => Promise<void>
  runtimeDirectory?: string
}

const require = createRequire(import.meta.url)
const defaultRuntimeDirectory = fileURLToPath(new URL('../', import.meta.url))
const { default: StringUtil } = require('../library/util/string.js') as typeof import('../library/util/string.js')

// 指纹只放进断点记录，用户可以直接复制整卷目录阅读。
async function htmlBook(directory: string, id: string, { title, authorUid, fingerprint }: HtmlVolume) {
  if (!isBookName(title)) throw new Error('无效的 HTML 卷名')
  const manifest = join(await bookDirectory(directory, '.html'), id + '.json')
  const record = await entry(manifest)
  let saved: { fingerprint: string; number: number } | undefined
  if (record?.isFile()) {
    const raw = await readFile(manifest, 'utf8')
    try { saved = JSON.parse(raw) } catch { /* 断点损坏时重新生成，保留已有成品。 */ }
  }
  const same = saved?.fingerprint === fingerprint && Number.isSafeInteger(saved.number) && saved.number > 0 && saved.number < 1_000_000
  const split = title.lastIndexOf(`(${authorUid})-微博整理-`)
  // 若原文件夹里另有文件，或同一任务恢复时数据发生了变化，保留之前的版本。
  for (let number = same ? saved.number : 1; ; number++) {
    const name = number === 1 ? title : split < 0 ? `${title} (${number})`
      : StringUtil.authorFilename(title.slice(0, split), title.slice(split) + ` (${number})`, 4)
    const archivePath = join(directory, name)
    const dir = await entry(archivePath)
    if (dir) {
      if (!same || saved.number !== number || !dir.isDirectory()) continue
      const index = await entry(join(archivePath, 'index.html'))
      if (!index?.isFile() || !index.size) continue
    }
    return { archivePath, filename: name, manifest, number, ready: !!dir }
  }
}

export async function renderHtml({
  config, jobId, resolveOutputFolder, signal, onProgress, onVolumePublished, onPdfNamesReady, runtimeDirectory = defaultRuntimeDirectory,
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
  const outputDirectory = await realpath(paths.htmlOutputPath)
  if (!(await lstat(paths.htmlOutputPath)).isDirectory()) throw new Error('电子书输出目录无效')
  const outputFolder = resolveOutputFolder ? await resolveOutputFolder(outputDirectory) : jobId
  if (!isJobFolder(outputFolder, jobId)) throw new Error('无效的归档任务目录')
  const jobDirectory = await bookDirectory(outputDirectory, outputFolder)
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
  const books = new Map<string, Awaited<ReturnType<typeof htmlBook>>>()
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
    return { id, stagingDirectory, htmlDirectory: join(stagingDirectory, 'html-book') }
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
        const { id, htmlDirectory } = volumePaths(volume)
        const book = config.exportHtml && await htmlBook(jobDirectory, id, volume)
        if (book) books.set(id, book)
        if (book && book.ready) progress.reusedVolumes++
        if (config.exportPdf) {
          let account = pdfAccounts.get(volume.authorUid)
          if (!account) {
            const { PdfVolumes, pdfPolicy } = await import('./pdf-volumes.js')
            printer ??= new (await import('./pdf.js')).PdfExporter(signal)
            account = new PdfVolumes(jobDirectory, stagingRoot, volume, pdfPolicy(config), printer.printCover, async (file, reused, oversized) => {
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
        if ((book && !book.ready) || (config.exportPdf && skippedPosts.get(id) < volume.postCount)) return htmlDirectory
      },
      async writeVolume(volume, render) {
        signal?.throwIfAborted()
        const { id, stagingDirectory, htmlDirectory } = volumePaths(volume)
        const book = books.get(id)
        const account = pdfAccounts.get(volume.authorUid)
        const skipped = skippedPosts.get(id) ?? 0
        const print = account && skipped < volume.postCount
        const produce = book && !book.ready
        let printDirectory = htmlDirectory
        if (produce || print) {
          update({ stage: 'images' })
          await render(htmlDirectory)
        }
        if (produce) {
          update({ stage: 'packing' })
          const pending = join(stagingDirectory, 'volume.json')
          await writeFile(pending, JSON.stringify({ fingerprint: volume.fingerprint, number: book.number }))
          signal?.throwIfAborted()
          await rename(htmlDirectory, book.archivePath)
          printDirectory = book.archivePath
          await rename(pending, book.manifest)
        }
        if (book) {
          // 先发布阅读目录，即使 PDF 排版失败，HTML 仍可打开。
          await publish({ id, accountUid: volume.authorUid, filename: book.filename, archivePath: book.archivePath })
          update({ completedVolumes: progress.completedVolumes + 1 })
        }
        if (print) {
          signal?.throwIfAborted()
          update({ stage: 'pdf', pdfPart: account.currentPart })
          for await (const batch of printer.batches(printDirectory, volume, skipped, config.postAtOrderBy)) {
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
