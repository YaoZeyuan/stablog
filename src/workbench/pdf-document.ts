import { createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import {
  PDFDocument, PDFHexString, PDFName, PDFWriter, rgb, StandardFonts, type PDFRef,
} from 'pdf-lib'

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

export async function numberPages(document: PDFDocument) {
  const font = await document.embedFont(StandardFonts.Helvetica)
  // 与 archive-pdf.css 的正文右边距对齐，将 CSS 像素换算为 PDF 点。
  const rightMargin = 27 * 72 / 96
  const pages = document.getPages()
  for (const [index, page] of pages.entries()) {
    const label = String(index + 1).padStart(2, '0') + ' / ' + pages.length
    page.drawText(label, {
      font, size: 9, color: rgb(100 / 255, 128 / 255, 117 / 255),
      x: page.getWidth() - rightMargin - font.widthOfTextAtSize(label, 9), y: 14,
    })
  }
}

// PDFWriter 已经计算了各间接对象的偏移和 xref。按同一布局分块写文件，
// 避免 PDFDocument.save 再创建一块与整卷等大的连续内存。
export class VolumeWriter extends PDFWriter {
  static async prepare(pdf: PDFDocument) {
    await pdf.flush()
    const writer = new VolumeWriter(pdf.context, 500)
    const layout = await writer.computeBufferSize()
    function* chunks() {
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
        offset += object.copyBytesInto(buffer, offset)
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
        await pipeline(chunks(), createWriteStream(filename, { flags: 'wx' }), { signal })
        if ((await stat(filename)).size !== layout.size) throw new Error('PDF 文件写入不完整')
      },
    }
  }
}
