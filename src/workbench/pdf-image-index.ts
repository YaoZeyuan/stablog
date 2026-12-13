import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import {
  decodePDFRawStream, PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString,
  type PDFDocument,
} from 'pdf-lib'

// Chromium 的带标签 PDF 在结构树中记录图片的替代文本、所属页和该页内的 MCID。
// 原图可能经浏览器重编码，不能用 JPEG 的字节数、图片尺寸或绘制顺序反推文件名。
export const imageMarker = 'archive-image:'
export type BatchImageFiles = Record<number, string[]>

export function batchImageFiles(pdf: PDFDocument): BatchImageFiles {
  const figures = new Map<PDFRef, Map<number, string>>()
  for (const [, node] of pdf.context.enumerateIndirectObjects()) {
    if (!(node instanceof PDFDict) || node.get(PDFName.of('S')) !== PDFName.of('Figure')) continue
    const page = node.get(PDFName.of('Pg'))
    const id = node.get(PDFName.of('K'))
    const alt = node.get(PDFName.of('Alt'))
    if (!(page instanceof PDFRef) || !(id instanceof PDFNumber) || !(alt instanceof PDFString || alt instanceof PDFHexString)) continue
    const text = alt.decodeText()
    const file = text.slice(imageMarker.length)
    if (!text.startsWith(imageMarker) || !/^[\w.-]+\.[a-z0-9]+$/i.test(file)) continue
    if (!figures.has(page)) figures.set(page, new Map())
    figures.get(page).set(id.asNumber(), file)
  }
  const files: BatchImageFiles = {}
  for (const page of pdf.getPages()) {
    const names = figures.get(page.ref)
    if (!names) continue
    const resources = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)
    const contents = page.node.Contents()
    const streams = contents instanceof PDFArray ? contents.asArray().map(ref => pdf.context.lookup(ref)) : [contents]
    for (const stream of streams) {
      if (!(stream instanceof PDFRawStream)) continue
      const commands = Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1')
      // 只认明确属于这张图的绘制指令。浏览器输出其他结构时，仍按内容合并，不推测文件名。
      for (const match of commands.matchAll(/\/Figure\s*<<\s*\/MCID\s+(\d+)\s*>>\s*BDC\s*\/(\w+)\s+Do\b/g)) {
        const file = names.get(Number(match[1]))
        const ref = resources?.get(PDFName.of(match[2]))
        if (!file || !(ref instanceof PDFRef)) continue
        const list = files[ref.objectNumber] ??= []
        if (!list.includes(file)) list.push(file)
      }
    }
  }
  return files
}

type ImageEntry = { batch: string; sourceObject: number; object: number; files: string[]; sha256: string }

// 每卷都有独立的对象表。编号只用于追溯，同名文件仍须核实实际嵌入的图片流与显示参数。
export class VolumeImages {
  readonly records: ImageEntry[] = []
  private readonly references = new Map<string, PDFRef>()

  add(file: string, source: number, files: string[], ref: PDFRef, stream: PDFRawStream, parameters?: string) {
    const sha256 = createHash('sha256').update(stream.contents).digest('hex')
    const key = parameters && parameters + ':' + sha256
    const first = key && this.references.get(key)
    if (key && !first) this.references.set(key, ref)
    this.records.push({
      batch: basename(file), sourceObject: source, object: (first || ref).objectNumber, files, sha256,
    })
    return first
  }
}
