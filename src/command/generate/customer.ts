import Base from './base'
import { TypeMblog, TypeWeiboListByDay } from '../../type/namespace/weibo'
import TypeTaskConfig from '../../type/namespace/task_config'
import MMblog from '../../model/mblog'
import MMblogUser from '../../model/mblog_user'
import DATE_FORMAT from '../../constant/date_format'
import WeiboView from '../../view/weibo'
import BaseView from '../../view/base'
import StringUtil from '../../library/util/string'
import fs from 'fs'
import path from 'path'
import { createHash } from 'node:crypto'
import dayjs from 'dayjs'

const MaxPostsPerVolume = 5000

type HtmlVolume = {
  authorUid: string
  number: number
  title: string
  fingerprint: string
}

type GenerateArguments = {
  config: TypeTaskConfig.Customer
  signal?: AbortSignal
  writeVolume: (volume: HtmlVolume, render: (directory: string) => Promise<void>) => Promise<void>
}

export class GenerateCustomer extends Base {
  static get signature() {
    return 'Generate:Customer'
  }

  static get description() {
    return '输出微博 HTML 归档'
  }

  async execute({ config, signal, writeVolume }: GenerateArguments) {
    this.imageQuilty = config.imageQuilty
    this.signal = signal

    for (const { uid } of config.configList) {
      this.signal?.throwIfAborted()
      const userInfo = await MMblogUser.asyncGetUserInfo(uid)
      if (!userInfo?.screen_name) {
        this.log(`未找到微博用户 ${uid} 的备份数据`)
        continue
      }

      const posts = await MMblog.asyncGetMblogList(
        uid,
        config.outputStartAtMs / 1000,
        config.outputEndAtMs / 1000,
        config.isOnlyOriginal ? [0] : [0, 1],
        config.isOnlyArticle ? [1] : [0, 1]
      )
      const volumes = this.groupVolumes(posts, config)
      this.log(`开始输出 ${userInfo.screen_name} 的 ${posts.length} 条微博，共 ${volumes.length} 卷`)

      for (const [index, days] of volumes.entries()) {
        this.signal?.throwIfAborted()
        const firstDay = dayjs.unix(days[0].postStartAt).format(DATE_FORMAT.DISPLAY_BY_DAY)
        const lastDay = dayjs.unix(days[days.length - 1].postEndAt).format(DATE_FORMAT.DISPLAY_BY_DAY)
        const volumeLabel = volumes.length > 1 ? `第${index + 1}/${volumes.length}卷-` : ''
        const title = StringUtil.encodeFilename(`${userInfo.screen_name}-微博整理-${volumeLabel}(${firstDay}~${lastDay})`)
        const digest = createHash('sha256').update(JSON.stringify([title, this.imageQuilty]))
        for (const day of days) {
          digest.update(JSON.stringify(day)).update('\n')
        }
        const volume = { authorUid: uid, number: index + 1, title, fingerprint: digest.digest('hex') }
        this.imgUriPool = new Set()
        await writeVolume(volume, directory => this.renderVolume(days, title, directory))
        this.log(`第${volume.number}/${volumes.length}卷 HTML 归档输出完毕`)
      }
    }
  }

  private groupVolumes(posts: TypeMblog[], config: TypeTaskConfig.Customer) {
    const daysByTitle = new Map<string, TypeWeiboListByDay>()

    for (const post of posts) {
      const timestamp = post.created_timestamp_at ?? 0
      const date = dayjs.unix(timestamp)
      const title = date.format(DATE_FORMAT.DATABASE_BY_DAY)
      let day = daysByTitle.get(title)
      if (!day) {
        day = {
          title,
          splitByStr: title,
          dayStartAt: date.startOf(DATE_FORMAT.UNIT.DAY).unix(),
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
    const periodFormat = config.volumeSplitBy === 'year' ? 'YYYY' : config.volumeSplitBy === 'month' ? 'YYYY-MM' : null
    const volumes: TypeWeiboListByDay[][] = []
    let currentDays: TypeWeiboListByDay[] = []
    let currentPostCount = 0
    let currentPeriod: string | undefined

    for (const day of days) {
      if (config.postAtOrderBy === 'desc') {
        day.weiboList.reverse()
      }
      const period = periodFormat ? dayjs.unix(day.dayStartAt).format(periodFormat) : undefined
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

  private async renderVolume(days: TypeWeiboListByDay[], title: string, directory: string) {
    this.workingDirectory = directory
    try {
      this.prepareHtmlResources()
      for (const [index, day] of days.entries()) {
        this.signal?.throwIfAborted()
        const content = WeiboView.render(day.weiboList, {
          renderGuideLine: true,
          beforeRecord: days[index - 1],
          nextRecord: days[index + 1],
        })
        fs.writeFileSync(path.join(this.htmlCacheHtmlPath, `${day.title}.html`), this.processContent(content))
      }

      const indexContent = BaseView.renderIndex(title, days)
      fs.writeFileSync(path.join(this.htmlCacheHtmlPath, 'index.html'), indexContent)
      await this.asyncProcessStaticResource()
      this.signal?.throwIfAborted()
    } finally {
      this.workingDirectory = undefined
    }
  }
}

export default GenerateCustomer
