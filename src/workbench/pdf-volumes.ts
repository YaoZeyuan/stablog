import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import type { HtmlVolume } from '../command/generate/customer.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'
import type { HtmlArtifact } from './html.js'
import type { PrintedBatch } from './pdf.js'
import { bookDirectory, entry, isBookName } from './book-path.js'
import { prependCover, type PrintCover } from './pdf-cover.js'
import { addDateBookmarks, copyBatchPages, finishPages, VolumeWriter } from './pdf-document.js'
import { VolumeImages, type BatchImageFiles } from './pdf-image-index.js'
import { pdfSizeMb } from './pdf-limits.js'

const { default: StringUtil } = createRequire(import.meta.url)('../library/util/string.js') as typeof import('../library/util/string.js')
type Post = PrintedBatch['posts'][number]
type PendingPost = Post & { file: string; imageFiles: BatchImageFiles; start: number; estimate: number }
type Naming = { copy: number; total?: number }
type Part = { first: string; last: string; posts: number; bytes: number; name?: Naming; next?: Naming }
type Publish = (file: HtmlArtifact, reused: boolean, oversized: boolean) => Promise<void>
export type PdfPartProgress = {
  author: string; number: number; posts: number; estimatedBytes: number; writing: boolean
}

function validName(name: Naming, number: number) {
  return Number.isSafeInteger(name?.copy) && name.copy > 0 &&
    (name.total === undefined || (Number.isSafeInteger(name.total) && name.total >= number))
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
async function assemble(posts: PendingPost[], title: string, cover: PDFDocument, signal?: AbortSignal) {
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
  await prependCover(pdf, cover)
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
    private readonly output: string, private readonly staging: string,
    private readonly account: Pick<HtmlVolume, 'authorName' | 'authorUid' | 'groupFingerprint'>,
    private readonly policy: ReturnType<typeof pdfPolicy>,
    private readonly printCover: PrintCover,
    private readonly publish: Publish, private readonly signal?: AbortSignal,
    private readonly onWriting?: (part: PdfPartProgress) => void,
  ) {
    if (!/^\d{1,25}$/.test(account.authorUid)) throw new Error('无效的微博账号')
    const key = createHash('sha256').update(JSON.stringify([account.groupFingerprint, policy])).digest('hex')
    this.prefix = join(output, account.authorUid + '-pdf-v9-' + key)
    this.manifest = this.prefix + '.jsonl'
  }

  private artifact(part: Part, number: number, name: Naming) {
    const { authorName, authorUid } = this.account
    const suffix = StringUtil.volumeTitle('', authorUid, number, name.total, part.posts, part.first, part.last, 'pdf')
    // 关联的 .json 比 .pdf 多一个字节。只截短作者名，保留卷号和重名序号。
    const filename = StringUtil.authorFilename(authorName, suffix + (name.copy > 1 ? ` (${name.copy})` : ''), 5) + '.pdf'
    if (!isBookName(filename)) throw new Error('无效的 PDF 卷名')
    return { id: authorUid + '-' + number + '-pdf', accountUid: authorUid, filename, archivePath: join(this.output, filename) }
  }

  private indexPath(filename: string) {
    return join(this.output, 'pdf-images', basename(filename, '.pdf') + '.json')
  }

  private async available(part: Part, number: number, total?: number) {
    for (let copy = 1; ; copy++) {
      this.signal?.throwIfAborted()
      const name = { copy, total }
      const file = this.artifact(part, number, name)
      if (!await entry(file.archivePath) && !await entry(this.indexPath(file.filename))) return name
    }
  }

  private async readIndex(file: HtmlArtifact, legacy = false) {
    const path = this.indexPath(file.filename)
    if (!(await entry(path))?.isFile()) return
    const contents = await readFile(path, 'utf8')
    let index
    try { index = JSON.parse(contents) } catch { return }
    if (index?.pdf === file.filename && Array.isArray(index.images) &&
      (legacy || index.snapshot === basename(this.prefix))) return index
  }

  private async writeManifest() {
    // 恢复阶段可能尚未生成任何临时打印批次。
    await mkdir(this.staging, { recursive: true })
    const tmp = join(this.staging, randomUUID() + '.jsonl')
    await writeFile(tmp, this.saved.map(({ part }) => JSON.stringify(part) + '\n').join(''), { flag: 'wx' })
    await rename(tmp, this.manifest)
  }

  // 先把改名计划落盘，再逐卷移动。崩溃后，清单的 name 和 next 都可按卷号重建，无需信任外部路径。
  private async renameParts(total?: number) {
    for (const [i, { part }] of this.saved.entries()) {
      if (!part.name || (total && part.name.total !== total)) part.next = await this.available(part, i + 1, total)
    }
    if (!this.saved.some(({ part }) => part.next)) return
    await bookDirectory(this.output, 'pdf-images')
    await this.writeManifest()
    for (const [i, { part, file }] of this.saved.entries()) {
      if (!part.next) continue
      this.signal?.throwIfAborted()
      const next = this.artifact(part, i + 1, part.next)
      const pdf = await entry(file.archivePath)
      const index = await this.readIndex(file, !part.name)
      if (!pdf?.isFile() || pdf.size !== part.bytes || !index || await entry(next.archivePath)) {
        throw new Error('PDF 分卷文件已变化，请重新导出')
      }
      const updated = { ...index, pdf: next.filename, snapshot: basename(this.prefix) }
      await writeFile(this.indexPath(next.filename), JSON.stringify(updated, null, 2), { flag: 'wx' })
      await rename(file.archivePath, next.archivePath)
      await unlink(this.indexPath(file.filename))
      part.name = part.next
      delete part.next
      Object.assign(file, next)
    }
    await this.writeManifest()
  }

  // 清单只记录本账号本次快照已原子落盘的完整分卷。断点之后的临时打印批次可以丢弃。
  async restore() {
    const info = await entry(this.manifest)
    if (!info) return
    if (!info.isFile()) throw new Error('PDF 分卷清单无效')
    await bookDirectory(this.output, 'pdf-images')
    const contents = await readFile(this.manifest, 'utf8')
    const lines = contents.split('\n').filter(Boolean)
    let repair = !contents.endsWith('\n')
    for (const line of lines) {
      this.signal?.throwIfAborted()
      let part: Part
      try { part = JSON.parse(line) } catch { break }
      if (!part || !Number.isSafeInteger(part.posts) || part.posts <= 0 || part.posts > this.policy.maxPosts
        || !Number.isSafeInteger(part.bytes) || part.bytes <= 0 || (part.bytes > this.policy.maxBytes && part.posts > 1)
        || ![part.first, part.last].every(date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))) break
      const number = this.saved.length + 1
      if ((part.name !== undefined && !validName(part.name, number)) ||
        (part.next !== undefined && !validName(part.next, number))) break
      let file = this.artifact(part, number, part.name ?? { copy: 1 })
      if (!part.name) {
        // 旧版只在清单保存卷信息，PDF 和索引都使用快照哈希命名。
        file.archivePath = this.prefix + '-' + number + '.pdf'
        file.filename = basename(file.archivePath)
      }
      if (part.next) {
        const next = this.artifact(part, number, part.next)
        if (!await entry(file.archivePath)) {
          file = next
          part.name = part.next
        }
        delete part.next
        repair = true
      }
      const pdf = await entry(file.archivePath)
      if (!pdf?.isFile() || pdf.size !== part.bytes || !await this.readIndex(file, !part.name)) break
      this.saved.push({ part, file })
      this.skip += part.posts
    }
    if (repair || this.saved.length !== lines.length) await this.writeManifest()
    await this.renameParts()
    for (const { part, file } of this.saved) await this.publish(file, true, part.bytes > this.policy.maxBytes)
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
    await this.renameParts(this.saved.length)
    return this.saved.map(({ file }) => file)
  }

  private async commit(activeFile?: string) {
    let count = this.pending.length
    this.onWriting?.({ ...this.currentPart, writing: true })
    for (;;) {
      this.signal?.throwIfAborted()
      const posts = this.pending.slice(0, count)
      const [first, last] = [posts[0].date, posts.at(-1).date].sort()
      const part: Part = { first, last, posts: count, bytes: 0 }
      const number = this.saved.length + 1
      // 阅读器推荐语和重名序号只出现在文件名中，保留原来的 PDF 文档标题。
      const file = this.artifact(part, number, { copy: 1 })
      const title = file.filename.slice(0, -(StringUtil.pdfReadingHint + '.pdf').length)
      // 按实际切分后的起止日期排封面，连同封面一起核算成品体积。
      const cover = await this.printCover({ authorName: this.account.authorName, first, last })
      const { writer, images } = await assemble(posts, title, cover, this.signal)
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
      await bookDirectory(this.output, 'pdf-images')
      part.name = await this.available(part, number)
      Object.assign(file, this.artifact(part, number, part.name))
      const index = { pdf: file.filename, snapshot: basename(this.prefix), images }
      await writeFile(this.indexPath(file.filename), JSON.stringify(index, null, 2), { flag: 'wx', signal: this.signal })
      this.signal?.throwIfAborted()
      await rename(pendingFile, file.archivePath)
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
