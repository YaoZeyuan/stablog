/** 工作台、本地档案与 HTML 共用的字段。接口额外返回的元数据也会保留在 raw_json 中。 */
export type TypeWeiboUserInfo = {
  id: string
  idstr: string
  screen_name: string
  verified?: boolean
  mbrank?: number
  profile_image_url: string
  profile_url: string
  avatar_large?: string
  avatar_hd: string
}

export type TypeWeiboArticleRecord = {
  object_id?: string
  title: string
  content: string
  clientOnly?: boolean
  cover_img?: {
    image?: { url: string }
    full_image?: { url: string }
  }
}

export type TypeMblog = {
  id: string
  mid?: string
  bid?: string
  created_timestamp_at: number
  source?: string
  user: TypeWeiboUserInfo | null
  text: string
  text_raw?: string
  raw_text?: string
  url_struct?: Array<{
    short_url?: string
    long_url?: string
    ori_url?: string
    page_id?: string
    object_id?: string
    actionlog?: { oid?: string }
    url_title?: string
    pic_ids?: string[]
    pic_infos?: Record<string, { large?: { url?: string }; woriginal?: { url?: string } }>
  }>
  state?: number
  isLongText?: boolean
  isMarkdown?: boolean
  edit_count?: number
  longTextLoaded?: boolean
  longTextUnavailable?: boolean
  articleDeleted?: boolean
  articleUnavailable?: boolean
  reposts_count?: number
  comments_count?: number
  attitudes_count?: number
  pics?: Array<{ pid: string; url: string; large: { url: string } }>
  page_info?: {
    type?: string | number
    page_title?: string
    page_pic?: { url: string }
    page_url?: string
    page_id?: string
    object_id?: string
    play_count?: number | string
    media_info?: { duration?: number }
  }
  article?: TypeWeiboArticleRecord
  retweeted_status?: TypeMblog
}

export type TypeWeiboListByDay = {
  weiboList: TypeMblog[]
  dayStartAt: number
  splitByStr: string
  title: string
  postStartAt: number
  postEndAt: number
}
