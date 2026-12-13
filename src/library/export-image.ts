import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import PathConfig from '../config/path'
import type TaskConfig from '../type/namespace/task_config'

// 与分卷设置一致，按十进制计量。只限制图片宽度，长图不按高度缩小。
const threshold = 300_000
const width = 2048
const quality = 90

// 下载与复制保持各自的并发数。限制同时解码的图片，避免多张大图挤占内存。
const waiting: Array<() => void> = []
let available = 3

async function withEncoder<T>(encode: () => Promise<T>) {
  if (available > 0) available--
  else await new Promise<void>(resolve => waiting.push(resolve))
  try {
    return await encode()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else available++
  }
}

async function inspect(file: string) {
  const handle = await open(file, 'r')
  try {
    const { size, mtimeMs } = await handle.stat()
    const header = Buffer.alloc(12)
    await handle.read(header, 0, header.length, 0)
    return { size, mtimeMs, header }
  } finally {
    await handle.close()
  }
}

async function reusable(file: string, originalTime: number) {
  const handle = await open(file, 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!handle) return false
  try {
    const { size, mtimeMs } = await handle.stat()
    if (mtimeMs < originalTime || size < 4) return false
    const markers = Buffer.alloc(4)
    await handle.read(markers, 0, 2, 0)
    await handle.read(markers, 2, 2, size - 2)
    return markers.readUInt32BE() === 0xffd8ffd9
  } finally {
    await handle.close()
  }
}

// 扩展名与真实内容可能不同，尤其是图床地址省略后缀时。只解码位图。
function raster(header: Buffer) {
  const tag = header.toString('latin1', 0, 12)
  return tag.startsWith('\xff\xd8\xff') || tag.startsWith('\x89PNG') || tag.startsWith('RIFF') && tag.endsWith('WEBP')
    || tag.slice(4, 8) === 'ftyp' || tag.startsWith('II*\0') || tag.startsWith('MM\0*')
}

// 文件输入始终指向原始缓存或内置资源。内联图片和表情的文件名包含内容摘要。
export async function exportImageSource(
  input: string | Buffer, filename: string, mode: TaskConfig.imageQuilty, signal?: AbortSignal,
): Promise<string | Buffer | undefined> {
  signal?.throwIfAborted()
  if (mode === 'none') return
  const { size, mtimeMs, header } = typeof input === 'string' ? await inspect(input)
    : { size: input.length, mtimeMs: 0, header: input.subarray(0, 12) }
  const gif = /^GIF8[79]a$/.test(header.toString('latin1', 0, 6))
  if (!gif && (mode === 'raw' || size <= threshold || !raster(header))) return input

  const directory = path.join(PathConfig.imgCachePath, 'compaction')
  const output = path.join(directory, path.parse(filename).name + '.jpg')
  if (await reusable(output, mtimeMs)) return output
  signal?.throwIfAborted()
  const { default: sharp } = await import('sharp')
  await mkdir(directory, { recursive: true })
  const temporary = output + '.' + randomUUID() + '.tmp'
  try {
    // 让解码器仅读取第一帧。先按 EXIF 方向校正，再按显示宽度缩放，透明区域使用白底。
    await withEncoder(async () => {
      signal?.throwIfAborted()
      // Windows 上 GIF 解码器会持有源文件句柄，改用受并发限制的内存输入。
      const data = gif && typeof input === 'string' ? await readFile(input, { signal }) : input
      await sharp(data, { page: 0, pages: 1 })
        .autoOrient()
        .resize({ width, withoutEnlargement: true })
        .flatten({ background: '#fff' })
        .jpeg({ quality })
        .toFile(temporary)
    })
    signal?.throwIfAborted()
    await rename(temporary, output)
    return output
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code) throw error
    const { default: logger } = require('./logger') as typeof import('./logger')
    logger.warn(`图片转换失败（${filename}），${gif ? '跳过无法读取的 GIF' : '使用原图'}`, error)
    return gif ? undefined : input
  } finally {
    await rm(temporary, { force: true })
  }
}
