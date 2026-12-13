import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import http, { isWeiboImageUrl as isOfficialImageUrl } from './http'
import StringUtil from './util/string'

type ImageResult = { filename: string; source: 'cached' | 'downloaded' }

type ImageDownload = {
  controller: AbortController
  file: Promise<ImageResult | undefined>
  waiters: number
}

const imageExtensions = new Set(['.avif', '.bmp', '.gif', '.ico', '.jpeg', '.jpg', '.png', '.svg', '.tif', '.tiff', '.webp'])
const downloads = new Map<string, ImageDownload>()

export const isWeiboImageUrl = isOfficialImageUrl

export function isDefaultWeiboAvatar(url: URL) {
  return isWeiboImageUrl(url) && /(^|\.)sinaimg\.cn$/i.test(url.hostname)
    && /\/default_avatar_male_180(?:\.gif|&\d+)?$/i.test(url.pathname)
}

export async function isNonemptyFile(filename: string) {
  const info = await stat(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  return Boolean(info?.isFile() && info.size > 0)
}

function legacyImageCacheName(url: URL, digest: string) {
  let pathname = url.pathname
  if (!path.posix.extname(pathname)) pathname += '.jpg'
  return StringUtil.encodeFilename(`${digest}_${pathname.slice(-50)}`)
}

async function writeCachedImage(url: URL, signal: AbortSignal): Promise<ImageResult | undefined> {
  // The Workbench sets its data directory before its first cache read.
  const { default: { imgCachePath } } = require('../config/path') as typeof import('../config/path')
  const digest = createHash('md5').update(url.href).digest('hex')
  const extension = path.posix.extname(url.pathname).toLowerCase()
  const cached = path.join(imgCachePath, digest + (imageExtensions.has(extension) ? extension : '.jpg'))
  if (await isNonemptyFile(cached)) return { filename: cached, source: 'cached' }

  await mkdir(imgCachePath, { recursive: true })
  const legacy = path.join(imgCachePath, legacyImageCacheName(url, digest))
  const temporary = `${cached}.${randomUUID()}.tmp`
  try {
    const migrated = await isNonemptyFile(legacy)
    if (migrated) {
      await copyFile(legacy, temporary, constants.COPYFILE_EXCL)
    } else {
      let content: Buffer
      let failures = 0
      const logFailure = (error: unknown, waitMs?: number) => {
        const { default: logger } = require('./logger') as typeof import('./logger')
        const retry = waitMs ? `，${waitMs / 1000} 秒后重试` : ''
        logger.warn(`图片下载失败（${url.href}，第 ${++failures} 次）${retry}`, error)
      }
      try {
        content = await http.downloadImg(url, signal, logFailure)
      } catch (error) {
        signal.throwIfAborted()
        logFailure(error)
        return undefined
      }
      await writeFile(temporary, content, { flag: 'wx' })
    }
    signal.throwIfAborted()
    await rename(temporary, cached)
    return { filename: cached, source: migrated ? 'cached' : 'downloaded' }
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function cacheArchiveImage(source: URL, signal?: AbortSignal): Promise<string | undefined> {
  return (await cacheArchiveImageWithSource(source, signal))?.filename
}

export async function cacheArchiveImageWithSource(source: URL, signal?: AbortSignal): Promise<ImageResult | undefined> {
  signal?.throwIfAborted()
  if (!['https:', 'http:'].includes(source.protocol) || source.username || source.password) return

  const url = new URL(source)
  url.hash = ''
  const key = url.href
  let download = downloads.get(key)
  if (!download) {
    const controller = new AbortController()
    const file = writeCachedImage(url, controller.signal).finally(() => {
      if (downloads.get(key)?.file === file) downloads.delete(key)
    })
    download = { controller, file, waiters: 0 }
    downloads.set(key, download)
  }

  download.waiters++
  let abort: (() => void) | undefined
  try {
    if (!signal) return await download.file
    return await new Promise<ImageResult | undefined>((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      download.file.then(resolve, reject)
    })
  } finally {
    if (abort) signal?.removeEventListener('abort', abort)
    if (--download.waiters === 0 && downloads.get(key) === download) {
      downloads.delete(key)
      download.controller.abort()
    }
  }
}
