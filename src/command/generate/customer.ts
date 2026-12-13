import Base, { type ImageCounts, type VolumeImages } from './base'
import { TypeMblog, TypeWeiboListByDay } from '../../type/namespace/weibo'
import TypeTaskConfig from '../../type/namespace/task_config'
import MMblog from '../../model/mblog'
import MMblogUser from '../../model/mblog_user'
import { weiboDay, weiboDayStart } from '../../library/weibo-date'
import WeiboView from '../../view/weibo'
import BaseView from '../../view/base'
import StringUtil from '../../library/util/string'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'path'
import { createHash } from 'node:crypto'

const MaxPostsPerVolume = 5000
const HtmlArchiveVersion = 12

export type HtmlVolume = {
  authorUid: string
  authorName: string
  firstDay: string
  lastDay: string
  number: number
  title: string
  fingerprint: string
  groupFingerprint: string
  lastVolume: boolean
  endsYear: boolean
  postCount: number
}

type GenerateArguments = {
  config: TypeTaskConfig.Customer
  signal?: AbortSignal
  onPage: (total: number) => void
  onImages: (counts: ImageCounts) => void
  writeMarkdown: (uid: string, author: string, posts: TypeMblog[]) => Promise<void>
  prepareVolume: (volume: HtmlVolume) => Promise<string | undefined>
  writeVolume: (volume: HtmlVolume, render: (directory: string) => Promise<void>) => Promise<void>
}

export class GenerateCustomer extends Base {
  static get signature() {
    return 'Generate:Customer'
  }

  static get description() {
    return '导出微博电子书'
  }

  async execute({ config, signal, onPage, onImages, writeMarkdown, prepareVolume, writeVolume }: GenerateArguments) {
    this.imageQuilty = config.imageQuilty === 'none' || config.imageQuilty === 'raw' ? config.imageQuilty : 'auto'
    this.signal = signal
    this.onImages = onImages
    const queue: { volume: HtmlVolume; pages: string[]; images: VolumeImages; volumeCount: number }[] = []

    for (const { uid } of config.configList) {
      this.signal?.throwIfAborted()
      // 同一账号的资料和微博使用同一个读快照。渲染、下载和打包期间释放连接供抓取写入。
      const { userInfo, posts } = await MMblog.rawClient.transaction(async db => {
        const userInfo = await MMblogUser.asyncGetUserInfo(uid, db)
        const posts = userInfo?.screen_name ? await MMblog.asyncGetMblogList(
          uid,
          config.outputStartAtMs / 1000,
          (config.outputEndAtMs ?? Date.now()) / 1000,
          config.isOnlyOriginal ? [0] : [0, 1],
          config.isOnlyArticle ? [1] : [0, 1],
          db,
          config.postAtOrderBy,
        ) : []
        return { userInfo, posts }
      })
      if (!userInfo?.screen_name) {
        this.log(`未找到微博用户 ${uid} 的备份数据`)
        continue
      }

      const authorName = userInfo.screen_name
      // 三种格式读取同一份筛选结果。仅导出纯文本时跳过排版、资源收集和下载。
      if (config.exportMarkdown && posts.length) await writeMarkdown(uid, authorName, posts)
      if (!config.exportHtml && !config.exportPdf) continue
      const volumes = this.groupVolumes(posts, config)
      this.log(`开始排版 ${authorName} 的 ${posts.length} 条微博，共 ${volumes.length} 批`)

      const plans = volumes.map((days, index) => {
        this.signal?.throwIfAborted()
        // 文件名始终标注日期范围，正文与卷号则遵循阅读顺序。
        const [firstDay, lastDay] = [days[0].title, days.at(-1).title].sort()
        const postCount = days.reduce((total, day) => total + day.weiboList.length, 0)
        const parts = [authorName, '微博整理']
        if (volumes.length > 1) parts.push(`第${String(index + 1).padStart(3, '0')}卷`)
        // 目录单独展示日期和条数，不从转义后的文件名反推书名。
        const catalogTitle = parts.join(' · ')
        const title = StringUtil.volumeTitle(authorName, uid, index + 1, volumes.length, postCount, firstDay, lastDay,
          config.exportHtml ? 'html' : 'pdf')
        const digest = createHash('sha256').update(JSON.stringify([HtmlArchiveVersion, catalogTitle, this.imageQuilty]))
        for (const day of days) {
          digest.update(JSON.stringify(day)).update('\n')
        }
        const metadata = {
          authorUid: uid, authorName, firstDay, lastDay, number: index + 1, title,
          fingerprint: digest.digest('hex'), postCount, lastVolume: index === volumes.length - 1,
        }
        return { metadata, days, catalogTitle }
      })
      // PDF 可以跨 HTML 分卷。整组指纹只供 PDF 使用，单卷 ZIP 仍然独立复用。
      const groupFingerprint = createHash('sha256').update(plans.map(p => p.metadata.fingerprint).join('')).digest('hex')
      for (const { metadata, days, catalogTitle } of plans) {
        this.signal?.throwIfAborted()
        const next = plans[metadata.number]?.metadata
        const endsYear = config.volumeSplitBy === 'year' && next?.firstDay.slice(0, 4) !== metadata.firstDay.slice(0, 4)
        const volume: HtmlVolume = { ...metadata, groupFingerprint, endsYear }
        const directory = await prepareVolume(volume)
        const images: VolumeImages = new Map()
        const catalog = config.exportHtml ? { title: catalogTitle, order: config.postAtOrderBy } : undefined
        const pages = directory ? await this.preparePages(days, catalog, directory, images, onPage) : []
        queue.push({ volume, pages, images, volumeCount: volumes.length })
      }
    }

    // 先统计所有未完成分卷的图片。开始下载后分母保持不变，不必把所有页面留在内存里。
    await this.withImageDownloads(queue.map(item => item.images), async waitFor => {
      for (const [index, { volume, pages, images, volumeCount }] of queue.entries()) {
        this.signal?.throwIfAborted()
        await writeVolume(volume, async directory => {
          await waitFor(index)
          await this.renderVolume(pages, images, directory, config.exportHtml)
        })
        this.log(`第${volume.number}/${volumeCount}批微博处理完毕`)
      }
    })
  }

  private groupVolumes(posts: TypeMblog[], config: TypeTaskConfig.Customer) {
    // 先按整本书的阅读顺序取数，再按北京时间分天、分卷。
    const days = new Map<string, TypeMblog[]>()
    for (const post of posts) {
      const title = weiboDay(post.created_timestamp_at ?? 0)
      const day = days.get(title)
      if (day) day.push(post)
      else days.set(title, [post])
    }

    const limit = config.exportHtml ? config.volumeSplitCount : MaxPostsPerVolume
    const maxPosts = Number.isSafeInteger(limit) && limit > 0 ? Math.min(MaxPostsPerVolume, limit) : MaxPostsPerVolume
    const volumes: TypeWeiboListByDay[][] = []
    let currentDays: TypeWeiboListByDay[] = []
    let currentPostCount = 0
    let currentPeriod: string | undefined

    for (const [title, day] of days) {
      const period = config.volumeSplitBy === 'year' ? title.slice(0, 4) : undefined
      // 优先保留完整日期。单日超限时按阅读顺序拆开，每卷只统计自己那一段。
      for (let offset = 0; offset < day.length; offset += maxPosts) {
        const weiboList = day.slice(offset, offset + maxPosts)
        if (currentDays.length && (currentPostCount + weiboList.length > maxPosts || period !== currentPeriod)) {
          volumes.push(currentDays)
          currentDays = []
          currentPostCount = 0
        }
        const first = weiboList[0].created_timestamp_at
        const last = weiboList.at(-1).created_timestamp_at
        currentDays.push({
          title, splitByStr: title, dayStartAt: weiboDayStart(title), weiboList,
          postStartAt: Math.min(first, last), postEndAt: Math.max(first, last),
        })
        currentPostCount += weiboList.length
        currentPeriod = period
      }
    }
    if (currentDays.length) {
      volumes.push(currentDays)
    }
    return volumes
  }

  private async preparePages(days: TypeWeiboListByDay[], catalog: { title: string; order: 'asc' | 'desc' } | undefined,
    directory: string, images: VolumeImages, onPage: (total: number) => void) {
    const html = path.join(directory, 'html')
    await mkdir(html, { recursive: true })
    const pages: string[] = []
    for (const [index, day] of days.entries()) {
      this.signal?.throwIfAborted()
      const content = WeiboView.render(day.weiboList, {
        renderGuideLine: catalog !== undefined,
        beforeRecord: days[index - 1],
        nextRecord: days[index + 1],
      })
      const filename = path.join(html, `${day.title}.html`)
      await writeFile(filename, content)
      pages.push(filename)
      onPage(this.collectImages(content, images))
    }
    if (catalog) await writeFile(path.join(directory, 'index.html'), BaseView.renderIndex(catalog.title, days, catalog.order))
    return pages
  }

  private async renderVolume(pages: string[], images: VolumeImages, directory: string, exportHtml: boolean) {
    this.workingDirectory = directory
    try {
      this.prepareResources(exportHtml)
      await this.prepareVolumeImages(images)
      for (const filename of pages) {
        this.signal?.throwIfAborted()
        const content = await readFile(filename, 'utf8')
        await writeFile(filename, await this.processContent(content))
      }
      this.signal?.throwIfAborted()
    } finally {
      this.workingDirectory = undefined
    }
  }
}

export default GenerateCustomer
