import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import type { HtmlVolume } from '../command/generate/customer.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'
import type { HtmlArtifact } from './html.js'
import type { PrintedBatch } from './pdf.js'
import { addDateBookmarks, copyBatchPages, finishPages, VolumeWriter } from './pdf-document.js'
import { VolumeImages, type BatchImageFiles } from './pdf-image-index.js'
import { pdfSizeMb } from './pdf-limits.js'

const { default: StringUtil } = createRequire(import.meta.url)('../library/util/string.js') as typeof import('../library/util/string.js')
type Post = PrintedBatch['posts'][number]
type PendingPost = Post & { file: string; imageFiles: BatchImageFiles; start: number; estimate: number }
type Part = { first: string; last: string; posts: number; bytes: number }
type Publish = (file: HtmlArtifact, reused: boolean, oversized: boolean) => Promise<void>
export type PdfPartProgress = {
  author: string; number: number; posts: number; estimatedBytes: number; writing: boolean
}

export function pdfPolicy(config: BackupTaskConfig) {
  const byYear = config.volumeSplitBy === 'year'
  const mb = config.pdfVolumeSizeMb ?? (byYear ? pdfSizeMb.year : pdfSizeMb.single)
  const count = config.pdfVolumePostCount
  if (!Number.isInteger(mb) || mb < pdfSizeMb.min || mb > pdfSizeMb.max) {
    throw new Error(`每卷 PDF 大小应为 ${pdfSizeMb.min} 至 ${pdfSizeMb.max} MB 的整数`)
  }
  if (count != null && (!Number.isInteger(count) || count < 1 || count > 500000)) throw new Error('PDF 每卷条数无效')
  return { maxBytes: mb * 1_000_000, maxPosts: count ?? Infinity, byYear }
}

// 同一打印批次内的图片与字体有共享引用。按来源一次性复制所选物理页，避免逐页复制放大体积。
async function assemble(posts: PendingPost[], title: string, signal?: AbortSignal) {
  const pdf = await PDFDocument.create()
  pdf.setTitle(title)
  const images = new VolumeImages()
  const dates: string[] = []
  for (let i = 0; i < posts.length;) {
    signal?.throwIfAborted()
    const { file, imageFiles } = posts[i]
    const indices: number[] = []
    while (i < posts.length && posts[i].file === file) {
      const { date, start, pages } = posts[i++]
      for (let page = 0; page < pages; page++) {
        indices.push(start + page)
        dates.push(date)
      }
    }
    await copyBatchPages(pdf, file, indices, images, imageFiles, signal)
  }
  addDateBookmarks(pdf, dates)
  await finishPages(pdf, posts)
  signal?.throwIfAborted()
  return { writer: await VolumeWriter.prepare(pdf), images: images.records }
}

export class PdfVolumes {
  private readonly prefix: string
  private readonly manifest: string
  private readonly saved: { part: Part; file: HtmlArtifact }[] = []
  private sequence = 0
  private skip = 0
  private pending: PendingPost[] = []
  private estimated = 0

  constructor(
    output: string, private readonly staging: string,
    private readonly account: Pick<HtmlVolume, 'authorName' | 'authorUid' | 'groupFingerprint'>,
    private readonly policy: ReturnType<typeof pdfPolicy>,
    private readonly publish: Publish, private readonly signal?: AbortSignal,
    private readonly onWriting?: (part: PdfPartProgress) => void,
  ) {
    const key = createHash('sha256').update(JSON.stringify([account.groupFingerprint, policy])).digest('hex')
    this.prefix = join(output, account.authorUid + '-pdf-v8-' + key)
    this.manifest = this.prefix + '.jsonl'
  }

  private artifact(part: Part, number = this.saved.length + 1, total?: number) {
    const { authorName, authorUid } = this.account
    const filename = StringUtil.volumeTitle(authorName, authorUid, number, total, part.posts, part.first, part.last, 'pdf') + '.pdf'
    return { id: authorUid + '-' + number + '-pdf', accountUid: authorUid, filename, archivePath: this.prefix + '-' + number + '.pdf' }
  }

  // 清单只记录本账号本次快照已原子落盘的完整分卷。断点之后的临时打印批次可以丢弃。
  async restore() {
    const contents = await readFile(this.manifest, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const valid: string[] = []
    for (const line of contents.split('\n')) {
      if (!line) continue
      this.signal?.throwIfAborted()
      let part: Part
      try { part = JSON.parse(line) } catch { break }
      if (!part || !Number.isSafeInteger(part.posts) || part.posts <= 0 || part.posts > this.policy.maxPosts
        || !Number.isSafeInteger(part.bytes) || part.bytes <= 0 || (part.bytes > this.policy.maxBytes && part.posts > 1)
        || ![part.first, part.last].every(date => /^\d{4}-\d{2}-\d{2}$/.test(date))) break
      const artifact = this.artifact(part)
      const info = await stat(artifact.archivePath).catch(() => undefined)
      if (!info?.isFile() || info.size !== part.bytes) break
      this.saved.push({ part, file: artifact })
      this.skip += part.posts
      valid.push(line + '\n')
      await this.publish(artifact, true, part.bytes > this.policy.maxBytes)
    }
    if (valid.join('') !== contents) await writeFile(this.manifest, valid.join(''))
  }

  skipIn(postCount: number) {
    const skipped = Math.min(postCount, this.skip)
    this.skip -= skipped
    return skipped
  }

  get currentPart(): PdfPartProgress {
    return {
      author: this.account.authorName, number: this.saved.length + 1,
      posts: this.pending.length, estimatedBytes: Math.round(this.estimated), writing: false,
    }
  }

  async append(batch: PrintedBatch, cacheFiles?: ReadonlyMap<string, string>) {
    this.signal?.throwIfAborted()
    const file = join(this.staging, this.account.authorUid + '-batch-' + (++this.sequence) + '.pdf')
    await writeFile(file, batch.bytes, { signal: this.signal, flag: 'wx' })
    // 临时 PDF 已包含本卷实际选用的图片和浏览器的编码开销，不再累加原图或压缩缓存的大小。
    const estimate = batch.bytes.byteLength / batch.posts.length
    const imageFiles: BatchImageFiles = {}
    for (const [id, names] of Object.entries(batch.imageFiles ?? {})) {
      imageFiles[Number(id)] = names.map(name => cacheFiles?.get(name) ?? 'image/' + name)
    }
    let start = 0
    for (const post of batch.posts) {
      if (this.pending.length && this.policy.byYear && post.date.slice(0, 4) !== this.pending[0].date.slice(0, 4)) {
        while (this.pending.length) await this.commit(file)
      }
      this.pending.push({ ...post, file, imageFiles, start, estimate })
      this.estimated += estimate
      start += post.pages
      if (this.pending.length >= this.policy.maxPosts) await this.commit(file)
    }
    // 批次大小只决定何时开始合并，最终拆分使用带书签、字体和页码的真实字节数。
    while (this.estimated >= this.policy.maxBytes && this.pending.length) await this.commit(file)
    if (!this.pending.length) await unlink(file)
  }

  async finishPart() {
    while (this.pending.length) await this.commit()
  }

  async flush() {
    await this.finishPart()
    // 打印最后一卷后才知道总数。仅更新下载名，保留已写好的 PDF 和断点路径。
    return this.saved.map(({ part, file }, index) => {
      file.filename = this.artifact(part, index + 1, this.saved.length).filename
      return file
    })
  }

  private async commit(activeFile?: string) {
    let count = this.pending.length
    this.onWriting?.({ ...this.currentPart, writing: true })
    for (;;) {
      this.signal?.throwIfAborted()
      const posts = this.pending.slice(0, count)
      const [first, last] = [posts[0].date, posts.at(-1).date].sort()
      const part = { first, last, posts: count, bytes: 0 }
      const file = this.artifact(part)
      // 阅读器推荐语只出现在下载文件名中，保留原来的 PDF 文档标题。
      const title = file.filename.slice(0, -(StringUtil.pdfReadingHint + '.pdf').length)
      const { writer, images } = await assemble(posts, title, this.signal)
      part.bytes = writer.size
      if (part.bytes > this.policy.maxBytes && count > 1) {
        // 优先在相邻两天之间切卷。若单日就超限，可以在该日两条微博之间断开。
        const guess = Math.max(1, Math.min(count - 1, Math.floor(count * this.policy.maxBytes / part.bytes)))
        let cut = guess
        while (cut > 0 && posts[cut - 1].date === posts[cut].date) cut--
        count = cut || guess
        continue
      }
      const pendingFile = join(this.staging, file.id + '.pdf')
      await writer.write(pendingFile, this.signal)
      // 仅最终切分结果写入索引。每卷一份，和临时批次分开，避免将缓存打进下载包。
      const cache = join(dirname(file.archivePath), 'pdf-images')
      const index = { pdf: basename(file.archivePath), images }
      await mkdir(cache, { recursive: true })
      await writeFile(pendingFile + '.json', JSON.stringify(index, null, 2), { signal: this.signal })
      this.signal?.throwIfAborted()
      await rename(pendingFile, file.archivePath)
      await rename(pendingFile + '.json', join(cache, basename(file.archivePath, '.pdf') + '.json'))
      await appendFile(this.manifest, JSON.stringify(part) + '\n')
      this.saved.push({ part, file })
      await this.publish(file, false, part.bytes > this.policy.maxBytes)
      this.pending.splice(0, count)
      this.estimated = this.pending.reduce((sum, post) => sum + post.estimate, 0)
      for (const source of new Set(posts.map(post => post.file))) {
        if (source !== activeFile && source !== this.pending[0]?.file) await unlink(source)
      }
      return
    }
  }
}
