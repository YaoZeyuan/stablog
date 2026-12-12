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
const HtmlArchiveVersion = 9

export type HtmlVolume = {
  authorUid: string
  number: number
  title: string
  fingerprint: string
  postCount: number
}

type GenerateArguments = {
  config: TypeTaskConfig.Customer
  signal?: AbortSignal
  onPage: (total: number) => void
  onImages: (counts: ImageCounts) => void
  prepareVolume: (volume: HtmlVolume) => Promise<string | undefined>
  writeVolume: (volume: HtmlVolume, render: (directory: string) => Promise<void>) => Promise<void>
}

export class GenerateCustomer extends Base {
  static get signature() {
    return 'Generate:Customer'
  }

  static get description() {
    return '输出微博 HTML 归档'
  }

  async execute({ config, signal, onPage, onImages, prepareVolume, writeVolume }: GenerateArguments) {
    this.imageQuilty = config.imageQuilty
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
        ) : []
        return { userInfo, posts }
      })
      if (!userInfo?.screen_name) {
        this.log(`未找到微博用户 ${uid} 的备份数据`)
        continue
      }

      const volumes = this.groupVolumes(posts, config)
      this.log(`开始输出 ${userInfo.screen_name} 的 ${posts.length} 条微博，共 ${volumes.length} 卷`)

      for (const [index, days] of volumes.entries()) {
        this.signal?.throwIfAborted()
        const firstDay = days[0].title
        const lastDay = days[days.length - 1].title
        const volumeLabel = volumes.length > 1 ? `第${index + 1}/${volumes.length}卷-` : ''
        const title = StringUtil.encodeFilename(`${userInfo.screen_name}-微博整理-${volumeLabel}(${firstDay}~${lastDay})`)
        const digest = createHash('sha256').update(JSON.stringify([HtmlArchiveVersion, title, this.imageQuilty]))
        for (const day of days) {
          digest.update(JSON.stringify(day)).update('\n')
        }
        const postCount = days.reduce((total, day) => total + day.weiboList.length, 0)
        const volume = { authorUid: uid, number: index + 1, title, fingerprint: digest.digest('hex'), postCount }
        const directory = await prepareVolume(volume)
        const images: VolumeImages = new Map()
        const pages = directory ? await this.preparePages(days, title, directory, images, onPage) : []
        queue.push({ volume, pages, images, volumeCount: volumes.length })
      }
    }

    // 先统计所有未完成分卷的图片。开始下载后分母保持不变，不必把所有页面留在内存里。
    for (const { volume, pages, images, volumeCount } of queue) {
      this.signal?.throwIfAborted()
      await writeVolume(volume, directory => this.renderVolume(pages, images, directory))
      this.log(`第${volume.number}/${volumeCount}卷 HTML 归档输出完毕`)
    }
  }

  private groupVolumes(posts: TypeMblog[], config: TypeTaskConfig.Customer) {
    const daysByTitle = new Map<string, TypeWeiboListByDay>()

    for (const post of posts) {
      const timestamp = post.created_timestamp_at ?? 0
      const title = weiboDay(timestamp)
      let day = daysByTitle.get(title)
      if (!day) {
        day = {
          title,
          splitByStr: title,
          dayStartAt: weiboDayStart(title),
          postStartAt: timestamp,
          postEndAt: timestamp,
          weiboList: [],
        }
        daysByTitle.set(title, day)
      }
      day.weiboList.push(post)
      day.postStartAt = Math.min(day.postStartAt, timestamp)
      day.postEndAt = Math.max(day.postEndAt, timestamp)
    }

    const days = [...daysByTitle.values()].sort((a, b) => a.postStartAt - b.postStartAt)
    const splitLength = config.volumeSplitBy === 'count' ? config.volumeSplitCount : MaxPostsPerVolume
    const maxPosts = Math.min(MaxPostsPerVolume, splitLength)
    const volumes: TypeWeiboListByDay[][] = []
    let currentDays: TypeWeiboListByDay[] = []
    let currentPostCount = 0
    let currentPeriod: string | undefined

    for (const day of days) {
      if (config.postAtOrderBy === 'desc') {
        day.weiboList.reverse()
      }
      const period = config.volumeSplitBy === 'year' ? day.title.slice(0, 4)
        : config.volumeSplitBy === 'month' ? day.title.slice(0, 7) : undefined
      if (currentDays.length && (currentPostCount + day.weiboList.length > maxPosts || period !== currentPeriod)) {
        volumes.push(currentDays)
        currentDays = []
        currentPostCount = 0
      }
      currentDays.push(day)
      currentPostCount += day.weiboList.length
      currentPeriod = period
    }
    if (currentDays.length) {
      volumes.push(currentDays)
    }
    return volumes
  }

  private async preparePages(days: TypeWeiboListByDay[], title: string, directory: string, images: VolumeImages, onPage: (total: number) => void) {
    const html = path.join(directory, 'html')
    await mkdir(html, { recursive: true })
    const pages: string[] = []
    for (const [index, day] of days.entries()) {
      this.signal?.throwIfAborted()
      const content = WeiboView.render(day.weiboList, {
        renderGuideLine: true,
        beforeRecord: days[index - 1],
        nextRecord: days[index + 1],
      })
      const filename = path.join(html, `${day.title}.html`)
      await writeFile(filename, content)
      pages.push(filename)
      onPage(this.collectImages(content, images))
    }
    await writeFile(path.join(html, 'index.html'), BaseView.renderIndex(title, days))
    return pages
  }

  private async renderVolume(pages: string[], images: VolumeImages, directory: string) {
    this.workingDirectory = directory
    try {
      this.prepareHtmlResources()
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
