declare namespace TaskConfig {
  type imageQuilty = 'default' | 'none' | 'raw' | 'hd'
  type maxBlogInBook = number // 自动分卷: 单本电子书中最大问题/文章数量
  type Record = {
    uid: string
    rawInputText: string
    comment: string // 备注
  }

  // 自定义抓取
  type Customer = {
    configList: Array<Record>
    imageQuilty: imageQuilty // 图片质量
    bookTitle: string // 书名
    comment: string // 备注
    /**
     * 是否启用自动配置(自动配置会将用户配置的起止时间等参数还原, 默认启用)
     */
    enableAutoConfig: boolean
    /** 整本书按发布时间排序，日期、正文和分卷使用相同方向。 */
    postAtOrderBy: 'desc' | 'asc'
    /** 北京时间 YYYY-MM-DD，包含起止当天。 */
    fetchStartDate: string
    fetchEndDate: string
    /** 仅新建整段抓取时指定。重建的确认只随创建请求发送，不写入任务。 */
    fetchMode?: 'rebuild' | 'resume'
    /** 从年度日历补查单日，或继续已有的逐日任务。绝不清空档案。 */
    verifyDaily: boolean
    /**
     * 输出微博时间段-开始时间(毫秒)
     */
    outputStartAtMs: number
    /**
     * 输出微博时间段-结束时间(毫秒)
     */
    outputEndAtMs?: number
    /** 仅重试详情，不读取微博列表。 */
    onlyRetry: boolean
    /** 从任务卡补抓时由服务端填写，限定到该任务已登记的微博。 */
    retryDetailOf?: string
    /**
     * 是否跳过备份阶段
     */
    isSkipFetch: boolean
    /** 默认只导出 PDF，至少选择一种格式。 */
    exportPdf: boolean
    /** 保存不含图片和视频的 Markdown 纯文本。 */
    exportMarkdown: boolean
    /** 另外保存可离线浏览的 HTML 压缩包。 */
    exportHtml: boolean
    /** PDF 每卷的文件大小上限，十进制 MB。 */
    pdfVolumeSizeMb?: number
    /** 留空时 PDF 不按条数拆分。 */
    pdfVolumePostCount?: number
    /**
     * 是否只看微博文章(微博文章一定是原创, 转发微博不算原创)
     */
    isOnlyArticle: boolean
    /**
     * 是否只看原创
     */
    isOnlyOriginal: boolean
    /**
     * 电子书分卷依据
     */
    volumeSplitBy: 'single' | 'year'
    /**
     * HTML 每卷最多包含的微博条数，独立于 PDF。
     */
    volumeSplitCount: number
  }
}

export default TaskConfig
export type BackupTaskConfig = TaskConfig.Customer
