import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, PDFWriter, rgb, StandardFonts,
  type PDFObject, type PDFPage,
  appendBezierCurve, closePath, concatTransformationMatrix, fill, lineTo, moveTo, popGraphicsState, pushGraphicsState, setFillingColor,
} from 'pdf-lib'
import type { BatchImageFiles, VolumeImages } from './pdf-image-index.js'

type DateEntry = { label: string; firstPage: number; children: Map<string, DateEntry> }

// 每卷重新建树。续页参与物理页码计数，只有当天第一条微博的起始页才是书签目标。
export function addDateBookmarks(pdf: PDFDocument, dates: string[]) {
  const root = new Map<string, DateEntry>()
  for (const [firstPage, date] of dates.entries()) {
    let level = root
    for (const [index, key] of date.split('-').entries()) {
      if (!level.has(key)) {
        level.set(key, { label: key + ['年', '月', '日'][index], firstPage, children: new Map() })
      }
      level = level.get(key).children
    }
  }
  const { context } = pdf
  const outlines = context.obj({ Type: 'Outlines' })
  const rootRef = context.register(outlines)
  const pages = pdf.getPages()
  function attach(parent: PDFRef, entries: Map<string, DateEntry>, expanded: boolean) {
    const nodes = [...entries.values()].map(entry => {
      const page = pages[entry.firstPage]
      const dict = context.obj({
        Title: PDFHexString.fromText(entry.label), Parent: parent,
        Dest: [page.ref, 'FitH', page.getHeight()],
      })
      return { dict, ref: context.register(dict), entry }
    })
    let visible = nodes.length
    nodes.forEach(({ dict, ref, entry }, i) => {
      if (i) dict.set(PDFName.of('Prev'), nodes[i - 1].ref)
      if (i + 1 < nodes.length) dict.set(PDFName.of('Next'), nodes[i + 1].ref)
      if (entry.children.size) {
        const children = attach(ref, entry.children, false)
        dict.set(PDFName.of('First'), children.first)
        dict.set(PDFName.of('Last'), children.last)
        dict.set(PDFName.of('Count'), context.obj(expanded ? children.visible : -children.visible))
        if (expanded) visible += children.visible
      }
    })
    return { first: nodes[0].ref, last: nodes.at(-1).ref, visible }
  }
  if (!root.size) throw new Error('PDF 缺少可定位的微博日期')
  const tree = attach(rootRef, root, root.size === 1)
  outlines.set(PDFName.of('First'), tree.first)
  outlines.set(PDFName.of('Last'), tree.last)
  outlines.set(PDFName.of('Count'), context.obj(tree.visible))
  pdf.catalog.set(PDFName.of('Outlines'), rootRef)
  pdf.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'))
}

export const folioMarker = 'https://archive.invalid/folio'

// 跨页时图片避断和字体取整会改变互动栏的位置。用 Chromium 实际输出的链接矩形定位，
// 取出坐标后移除占位链接，保留微博正文里的正常链接。
function folioPosition(page: PDFPage) {
  const annotations = page.node.Annots()
  for (let i = (annotations?.size() ?? 0) - 1; i >= 0; i--) {
    const annotation = annotations.lookup(i, PDFDict)
    const action = annotation.lookupMaybe(PDFName.of('A'), PDFDict)
    if (action?.lookupMaybe(PDFName.of('URI'), PDFString, PDFHexString)?.decodeText() !== folioMarker) continue
    const { x, y, width } = annotation.lookup(PDFName.of('Rect'), PDFArray).asRectangle()
    const ref = annotations.get(i)
    annotations.remove(i)
    if (ref instanceof PDFRef) page.doc.context.delete(ref)
    return { right: x + width, y }
  }
  return { right: page.getWidth() - 27 * 72 / 96, y: 14 }
}

// PDF 纸张仍为矩形。在页边留白画浅灰色圆角，不缩小正文，也不裁切通栏转发和配图。
// 每卷纸张等宽，复用同一组绘图指令，避免在大卷里为每一页分配四条曲线。
function roundedEdge(width: number) {
  const r = 20 * 72 / 96
  const inset = 0.447715 // 用三次贝塞尔曲线近似四分之一圆
  const corner = (x: number, dx: number) => [
    moveTo(x, 0), lineTo(x + dx, 0),
    appendBezierCurve(x + dx * inset, 0, x, r * inset, x, r), closePath(),
  ]
  return [setFillingColor(rgb(232 / 255, 234 / 255, 237 / 255)), ...corner(0, r), ...corner(width, -r), fill()]
}

export async function finishPages(document: PDFDocument, posts: { pages: number }[]) {
  const font = await document.embedFont(StandardFonts.Helvetica)
  // 与 archive-pdf.css 互动栏的字号和颜色一致，将 CSS 像素换算为 PDF 点。
  const size = 17 * 72 / 96
  const color = rgb(104 / 255, 111 / 255, 108 / 255)
  const pages = document.getPages()
  for (const [index, page] of pages.entries()) {
    const label = String(index + 1).padStart(2, '0') + ' / ' + pages.length
    const { right, y } = folioPosition(page)
    page.drawText(label, { font, size, color, x: right - font.widthOfTextAtSize(label, size), y })
  }
  // 每条微博只在开头和结尾画角，长微博的中间页保持连续。
  const edge = roundedEdge(pages[0].getWidth())
  let start = 0
  for (const post of posts) {
    const first = pages[start]
    first.pushOperators(pushGraphicsState(), concatTransformationMatrix(1, 0, 0, -1, 0, first.getHeight()), ...edge, popGraphicsState())
    start += post.pages
    pages[start - 1].pushOperators(pushGraphicsState(), ...edge, popGraphicsState())
  }
}

// pdf-lib 从 Buffer 解析图片、字体等原始流时会保留整个批次的内存。
// 合卷只保留它们在临时文件中的位置，长度仍参与 PDF 布局和精确分卷。
class BatchStream extends PDFStream {
  constructor(dict: PDFDict, readonly file: string, readonly start: number, readonly length: number) {
    super(dict)
  }

  getContentsSize() { return this.length }
}

// 同一头像在不同打印批次中会有不同的 PDF 对象编号。只合并 Chromium 输出的普通位图，
// 带蒙版、特殊解码参数或其他未知属性的图片保持独立。色彩配置按内容比较，不能比较引用编号。
const imageKeys = new Set(['Type', 'Subtype', 'Width', 'Height', 'BitsPerComponent', 'ColorTransform', 'ColorSpace', 'Filter', 'Length'].map(PDFName.of))
const iccKeys = new Set(['N', 'Filter', 'Length'].map(PDFName.of))

function imageParameters(stream: PDFRawStream) {
  const { dict } = stream
  const encoding = dict.get(PDFName.of('Filter'))
  if ((encoding !== PDFName.of('DCTDecode') && encoding !== PDFName.of('FlateDecode'))
    || dict.keys().some(key => !imageKeys.has(key))) return
  const shape = ['Width', 'Height', 'BitsPerComponent', 'ColorTransform'].map(name => dict.get(PDFName.of(name)))
  if (shape.some((value, i) => !(value instanceof PDFNumber) && (i !== 3 || value !== undefined))) return

  const space = dict.get(PDFName.of('ColorSpace'))
  let color: string
  if (space instanceof PDFName && ['/DeviceRGB', '/DeviceGray', '/DeviceCMYK'].includes(space.toString())) {
    color = space.toString()
  } else if (space instanceof PDFArray && space.size() === 2 && space.get(0) === PDFName.of('ICCBased')) {
    const profile = space.lookup(1)
    if (!(profile instanceof PDFRawStream) || profile.dict.keys().some(key => !iccKeys.has(key))) return
    const components = profile.dict.get(PDFName.of('N'))
    const filter = profile.dict.get(PDFName.of('Filter'))
    if (!(components instanceof PDFNumber) || (filter && filter !== PDFName.of('FlateDecode'))) return
    color = `${components}:${filter}:${createHash('sha256').update(profile.contents).digest('hex')}`
  } else return
  return encoding.toString() + ':' + shape.join(',') + ':' + color
}

// 仅遍历新复制的直接对象，间接引用在外层按编号逐一处理，避免沿页面树循环或回扫整卷。
function remapImages(object: PDFObject, aliases: Map<PDFRef, PDFRef>) {
  if (object instanceof PDFRef) return aliases.get(object) ?? object
  if (object instanceof PDFStream) remapImages(object.dict, aliases)
  if (object instanceof PDFDict) {
    for (const [key, value] of object.entries()) object.set(key, remapImages(value, aliases))
  } else if (object instanceof PDFArray) {
    for (let i = 0; i < object.size(); i++) object.set(i, remapImages(object.get(i), aliases))
  }
  return object
}

export async function copyBatchPages(pdf: PDFDocument, file: string, indices: number[], images: VolumeImages,
  files: BatchImageFiles, signal?: AbortSignal) {
  const bytes = await readFile(file, { signal })
  const source = await PDFDocument.load(bytes, { updateMetadata: false })
  const { context } = pdf
  const previous = context.largestObjectNumber
  // copyPages 会重编号，但原始流仍是同一文件的 Buffer 切片。按起始偏移关联批次内的原编号。
  const sourceIds = new Map<number, number>()
  for (const [ref, obj] of source.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && obj.contents.buffer === bytes.buffer && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) {
      sourceIds.set(obj.contents.byteOffset, ref.objectNumber)
    }
  }
  for (const page of await pdf.copyPages(source, indices)) pdf.addPage(page)
  const aliases = new Map<PDFRef, PDFRef>()
  for (let n = previous + 1; n <= context.largestObjectNumber; n++) {
    const ref = PDFRef.of(n)
    const stream = context.lookup(ref)
    if (!(stream instanceof PDFRawStream) || stream.contents.buffer !== bytes.buffer) continue
    const sourceId = sourceIds.get(stream.contents.byteOffset)
    if (sourceId === undefined) continue
    const first = images.add(file, sourceId, files[sourceId] ?? [], ref, stream, imageParameters(stream))
    if (first) aliases.set(ref, first)
  }
  // 只处理本批次新增且可定位到原文件的流。独立生成的内容仍由 pdf-lib 保存。
  for (let n = previous + 1; n <= context.largestObjectNumber; n++) {
    const ref = PDFRef.of(n)
    if (aliases.has(ref)) {
      context.delete(ref)
      continue
    }
    const stream = context.lookup(ref)
    if (aliases.size) remapImages(stream, aliases)
    if (!(stream instanceof PDFRawStream) || stream.contents.buffer !== bytes.buffer) continue
    const start = stream.contents.byteOffset - bytes.byteOffset
    const length = stream.contents.byteLength
    if (start >= 0 && start + length <= bytes.length) {
      context.assign(ref, new BatchStream(stream.dict, file, start, length))
    }
  }
}

// PDFWriter 已经计算了各间接对象的偏移和 xref。按同一布局分块写文件，
// 避免 PDFDocument.save 再创建一块与整卷等大的连续内存。
export class VolumeWriter extends PDFWriter {
  static async prepare(pdf: PDFDocument) {
    await pdf.flush()
    const writer = new VolumeWriter(pdf.context, 500)
    const layout = await writer.computeBufferSize()
    async function* chunks(signal?: AbortSignal) {
      let batch: { file: string; bytes: Buffer } | undefined
      let buffer = Buffer.allocUnsafe(1024 * 1024)
      let offset = 0
      const text = (value: string) => { offset += buffer.write(value, offset, 'ascii') }
      offset += layout.header.copyBytesInto(buffer, offset)
      text('\n\n')
      for (const [ref, object] of layout.indirectObjects) {
        const length = writer.computeIndirectObjectSize([ref, object])
        if (buffer.length - offset < length) {
          if (offset) yield buffer.subarray(0, offset)
          buffer = Buffer.allocUnsafe(Math.max(length, 1024 * 1024))
          offset = 0
        }
        text(ref.objectNumber + ' ' + ref.generationNumber + ' obj\n')
        if (object instanceof BatchStream) {
          if (batch?.file !== object.file) {
            batch = { file: object.file, bytes: await readFile(object.file, { signal }) }
          }
          const data = batch.bytes.subarray(object.start, object.start + object.length)
          if (data.length !== object.length) throw new Error('PDF 临时批次不完整')
          offset += PDFRawStream.of(object.dict, data).copyBytesInto(buffer, offset)
        } else {
          offset += object.copyBytesInto(buffer, offset)
        }
        text('\nendobj\n\n')
      }
      if (offset) yield buffer.subarray(0, offset)
      buffer = Buffer.allocUnsafe(layout.xref.sizeInBytes() + layout.trailerDict.sizeInBytes() + layout.trailer.sizeInBytes() + 3)
      offset = layout.xref.copyBytesInto(buffer, 0)
      text('\n')
      offset += layout.trailerDict.copyBytesInto(buffer, offset)
      text('\n\n')
      offset += layout.trailer.copyBytesInto(buffer, offset)
      yield buffer.subarray(0, offset)
    }
    return {
      size: layout.size,
      async write(filename: string, signal?: AbortSignal) {
        await pipeline(chunks(signal), createWriteStream(filename, { flags: 'wx' }), { signal })
        if ((await stat(filename)).size !== layout.size) throw new Error('PDF 文件写入不完整')
      },
    }
  }
}
