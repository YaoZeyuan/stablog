import { defaultTreeAdapter as tree, parseFragment } from 'parse5'
import { z } from 'zod'
import { isSummary } from '../library/weibo-long-text.js'
import type { TypeMblog, TypeWeiboArticleRecord, TypeWeiboUserInfo } from '../type/namespace/weibo.js'

const id = z.string().regex(/^\d+$/)
const count = z.union([id.transform(Number), z.number()]).pipe(z.int().nonnegative())

const user = z.looseObject({
  idstr: id,
  screen_name: z.string(),
  profile_image_url: z.string(),
  profile_url: z.string().refine(value => URL.canParse(value, 'https://weibo.com/'), '无效的微博主页地址'),
  avatar_large: z.string().optional(),
  avatar_hd: z.string().optional(),
}).transform((value): TypeWeiboUserInfo => ({
  ...value,
  id: value.idstr,
  profile_url: new URL(value.profile_url, 'https://weibo.com/').href,
  avatar_hd: value.avatar_hd || value.avatar_large || value.profile_image_url,
}))

export const profileResponse = z.object({
  ok: z.literal(1),
  data: z.object({ user }),
})

// 微博固定使用英文星期、月份和 +0800。反向核对日期，避免 Date.parse 把 2 月 31 日等日期自动滚入下月。
function validCreatedAt(value: string) {
  const parts = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) (\d{2}) (\d{2}:\d{2}:\d{2}) \+0800 (\d{4})$/.exec(value)
  if (!parts) return false
  const [, weekday, month, day, time, year] = parts
  const timestamp = Date.parse(value)
  const local = new Date(timestamp + 8 * 3600 * 1000).toUTCString()
  return local === `${weekday}, ${day} ${month} ${year} ${time} GMT`
}

const image = z.looseObject({ url: z.string().min(1) })
const picture = z.looseObject({
  pic_id: z.string().optional(),
  thumbnail: image.optional(),
  bmiddle: image.optional(),
  large: image.optional(),
  largest: image.optional(),
  original: image.optional(),
  mw2000: image.optional(),
})

// 老文章卡片也会携带 duration: ""。时长仅用于展示，不能因为它缺失或无效而拒绝整页微博。
const mediaDuration = z.union([
  z.number(),
  z.string().trim().regex(/^\d+(?:\.\d+)?$/).transform(Number),
]).pipe(z.number().nonnegative()).optional().catch(undefined)

const pageInfo = z.looseObject({
  type: z.union([z.string(), z.number()]).optional(),
  object_type: z.string().optional(),
  source_type: z.string().optional(),
  page_url: z.string().optional(),
  object_id: z.string().optional(),
  page_pic: z.union([z.string(), image]).optional(),
  play_count: z.union([z.string(), z.number()]).optional(),
  media_info: z.looseObject({ duration: mediaDuration }).optional(),
}).transform(value => {
  const kind = value.object_type || value.source_type
  return {
    ...value,
    type: ['article', 'video', 'webpage'].includes(kind) ? kind : value.type,
    page_pic: typeof value.page_pic === 'string' ? { url: value.page_pic } : value.page_pic,
  }
})

// 已删除或仅半年可见的被转发微博可能只包含提示语，不能因此丢掉外层微博。
const hiddenRepost = z.object({
  user: z.null().optional(),
  state: z.number().optional(),
  deleted: z.union([z.string(), z.number(), z.boolean()]).optional(),
  idstr: id.optional(),
  text: z.string(),
}).refine(item => item.user === null || item.state === 7 || item.state === 8 || !!item.deleted)
  .transform((item): TypeMblog => ({ ...item, id: item.idstr ?? '', user: null, created_timestamp_at: 0 }))

const post: z.ZodType<TypeMblog> = z.looseObject({
  created_at: z.string().refine(validCreatedAt, '无效的微博发布时间'),
  idstr: id,
  mid: z.union([id, z.number().nonnegative().refine(Number.isInteger), z.literal([-1, '-1'])]),
  mblogid: z.string().min(1),
  text: z.string(),
  text_raw: z.string().optional(),
  user,
  isLongText: z.boolean().optional(),
  state: z.number().nullable().optional(),
  pic_ids: z.array(z.string()).default([]),
  pic_infos: z.record(z.string(), picture).optional(),
  reposts_count: count.default(0),
  comments_count: count.default(0),
  attitudes_count: count.default(0),
  page_info: pageInfo.optional(),
  retweeted_status: z.lazy(() => z.union([hiddenRepost, post])).nullish(),
}).transform((item): TypeMblog => {
  const pics = item.pic_ids.flatMap(key => {
    const info = item.pic_infos?.[key]
    if (!info) return []
    const large = info.largest ?? info.original ?? info.mw2000 ?? info.large ?? info.bmiddle ?? info.thumbnail
    if (!large) return []
    const preview = info.bmiddle ?? info.thumbnail ?? large
    return [{ pid: info.pic_id ?? key, url: preview.url, large }]
  })
  // 微博会用 -1 占位。占位或数字超出安全整数范围时，使用已校验的完整 idstr。
  const useIdstr = item.mid === '-1' || item.mid === -1 || (typeof item.mid === 'number' && !Number.isSafeInteger(item.mid))
  return {
    ...item,
    id: item.idstr,
    user: item.user,
    mid: useIdstr ? item.idstr : String(item.mid),
    bid: item.mblogid,
    raw_text: item.text_raw,
    created_timestamp_at: Date.parse(item.created_at) / 1000,
    pics,
    article: undefined,
    articleDeleted: undefined,
    articleUnavailable: undefined,
    longTextLoaded: false,
    retweeted_status: item.retweeted_status ?? undefined,
  }
})

// searchProfile 按 50 个位置翻页，过滤后可见微博可能不足一页。
export const SEARCH_PROFILE_PAGE_SIZE = 50

// 顶层不可见微博没有作者信息。只匹配完整的权限提示及可选的帮助链接，不能凭缺少 user 推断权限。
const permissionNotice = z.string().regex(/^抱歉[，,]由于作者设置[，,]你暂时没有这条微博的查看权限哦[。!！]?(?:查看帮助[：:](?:https?:\/\/t\.cn\/[\w-]+|<a\b[^>]*>(?:<img\b[^>]*>)?网页链接<\/a>))?[\s\u200b]*$/u)
const restrictedPost = z.object({
  user: z.null().optional(), idstr: id,
  text: permissionNotice, text_raw: permissionNotice.optional(), retweeted_status: z.null().optional(),
})

type FailedItem = { index: number; postId?: string; field: string; issue: string }
type SearchScope = { uid: string; startAt: number; endAt: number }

// 先校验整页，按原始位置限制条数，再逐条解析。跳过占位和异常项都不改变分页依据或诊断下标。
export const searchEnvelope = z.object({
  ok: z.literal(1),
  data: z.object({ list: z.array(z.unknown()).max(SEARCH_PROFILE_PAGE_SIZE), total: count })
    .refine(({ total, list }) => total > 0 || list.length === 0),
})

export function parseSearchItems(list: unknown[], scope?: SearchScope) {
  const posts: TypeMblog[] = []
  const skippedPostIds: string[] = []
  const failedItems: FailedItem[] = []
  const issues: z.core.$ZodIssue[] = []
  for (const [index, item] of list.entries()) {
    const parsed = post.safeParse(item)
    const errors: z.core.$ZodIssue[] = []
    if (parsed.success) {
      const { user, created_timestamp_at: time } = parsed.data
      if (scope && user.id !== scope.uid) {
        errors.push({ code: 'custom', path: ['user', 'idstr'], message: '微博作者与目标账号不符' })
      }
      if (scope && (time < scope.startAt || time > scope.endAt)) {
        errors.push({ code: 'custom', path: ['created_at'], message: '微博发布时间超出查询范围' })
      }
      if (!errors.length) {
        posts.push(parsed.data)
        continue
      }
    } else {
      errors.push(...parsed.error.issues)
    }
    const first = errors[0]
    if (errors.length === 1 && first.path.length === 1 && first.path[0] === 'user') {
      const hidden = restrictedPost.safeParse(item)
      if (hidden.success) {
        skippedPostIds.push(hidden.data.idstr)
        continue
      }
    }
    const prefix = ['data', 'list', index]
    for (const error of errors) issues.push({ ...error, path: [...prefix, ...error.path] })
    // 一条微博可能有多个字段异常，任务只计一次失败。保留全部字段用于诊断。
    const postId = item && typeof item === 'object' && 'idstr' in item &&
      typeof item.idstr === 'string' && id.safeParse(item.idstr).success ? item.idstr : undefined
    failedItems.push({ index, ...(postId && { postId }), field: [...prefix, ...first.path].join('.'), issue: first.message })
  }
  return { posts, ...(skippedPostIds.length > 0 && { skippedPostIds }), issues, failedItems }
}

export const searchResponse = searchEnvelope.transform(({ ok, data }, ctx) => {
  const { posts, issues, skippedPostIds } = parseSearchItems(data.list)
  for (const issue of issues) ctx.addIssue({ ...issue })
  return { ok, data: { total: data.total, list: posts, ...(skippedPostIds && { skippedPostIds }) } }
})

// 详情页直接返回微博对象。两层分别核对 ID 和正文，缺失或不可见的原文不影响转发正文。
const detailText = z.object({
  idstr: id,
  mblogid: z.string().min(1),
  text: z.string().optional(),
  text_raw: z.string().nullish(),
  isMarkdown: z.boolean().nullish(),
})

export const showResponse = detailText.extend({
  ok: z.literal(1),
  retweeted_status: detailText.nullish().catch(undefined),
})

export const longTextResponse = z.object({
  ok: z.literal(1),
  data: z.object({
    longTextContent: z.string().refine(text => !!text.trim() && !isSummary(text)),
    longTextContent_raw: z.string().optional(),
    isMarkdown: z.boolean().default(false),
  // 仅成功响应中的空对象表示没有可显示的全文。其他缺字段的响应仍需排查。
  }).or(z.strictObject({}).transform(() => null)),
})

// 仅长文接口用 HTTP 400 表示这条微博的全文不可见。其他 400 仍是请求失败。
const deniedLongText = z.strictObject({
  ok: z.literal([0, '0']),
  message: z.string().trim().regex(/^暂无查看权限[。!！]?$/),
})

export function longTextDenied(status: number, body: unknown) {
  return status === 400 && deniedLongText.safeParse(body).success
}

// 只有明确的删除和权限提示才跳过正文校验。其他异常继续报告具体缺失字段。
const deletedArticle = z.object({
  code: z.literal([100010, '100010']),
  msg: z.string().trim().regex(/^原文章已被删除[!！]?$/),
  data: z.strictObject({}).nullish(),
})

const timeLimitedArticle = z.strictObject({ article_version: z.int().positive() })
const hiddenArticle = z.object({ visible_detail: z.object({ isVisible: z.literal(false) }) })
const clientOnlyArticle = z.object({
  code: z.literal([500011, '500011']),
  msg: z.string().trim().regex(/^该内容请至客户端查看[。!！]?$/),
  data: hiddenArticle,
})
const restrictedArticle = z.union([
  z.object({
    code: z.literal([110133, '110133']),
    msg: z.string().trim().regex(/^抱歉[，,]你没有这篇文章的查看权限[。!！]?$/),
    data: z.array(z.unknown()).length(0),
  }),
  z.object({
    code: z.literal([120001, '120001']),
    msg: z.string().trim().regex(/^博主设置仅展示半年内的微博[。!！]?$/),
    data: timeLimitedArticle,
  }),
  z.object({
    code: z.literal([120002, '120002']),
    msg: z.string().trim().regex(/^因作者设置[，,]无法查看该文章[。!！]?$/),
    data: hiddenArticle,
  }),
  z.object({
    code: z.literal([120003, '120003']),
    msg: z.string().trim().regex(/^抱歉[，,]因管理员设置[，,]您没有这篇文章的查看权限[。!！]?$/),
    data: hiddenArticle,
  }),
  z.object({
    code: z.literal([120004, '120004']),
    msg: z.string().trim().regex(/^博主设置仅展示一年内的微博[。!！]?$/),
    data: timeLimitedArticle,
  }),
  z.object({
    code: z.literal([120005, '120005']),
    msg: z.string().trim().regex(/^博主设置仅展示三年内的微博[。!！]?$/),
    data: timeLimitedArticle,
  }),
  z.object({
    code: z.literal([120006, '120006']),
    msg: z.string().trim().regex(/^博主设置仅展示\d{4}以后的微博[。!！]?$/),
    data: timeLimitedArticle,
  }),
])

// 旧版 articleshow 在外层返回成功，权限提示只出现在 HTML 的正文区。
// 限定空标题和整段提示，正常文章提到错误码或标题异常时不按权限处理。
const legacyRestrictedArticle = z.object({
  code: z.literal([100000, '100000']),
  data: z.object({ title: z.null(), article: z.string() }),
}).refine(({ data }) => {
  const blocks = parseFragment(data.article).childNodes.filter(tree.isElementNode)
    .filter(node => node.attrs.some(attr => attr.name === 'class' && attr.value.split(/\s+/).includes('WBA_content')))
  if (blocks.length !== 1 || blocks[0].childNodes.length !== 1) return false
  const text = blocks[0].childNodes[0]
  return tree.isTextNode(text) && /^因作者设置[，,]无法查看该文章\s*[(（]120002[)）]$/.test(text.value.trim())
})

function articlePayload(schema: z.ZodType<TypeWeiboArticleRecord>, legacy = false) {
  return {
    parse(body: unknown) {
      if (deletedArticle.safeParse(body).success) return { state: 'deleted' as const }
      const clientOnly = !legacy && clientOnlyArticle.safeParse(body)
      if (clientOnly && clientOnly.success) {
        return { state: 'client_only' as const, code: clientOnly.data.code, message: clientOnly.data.msg }
      }
      const restricted = restrictedArticle.safeParse(body)
      if (restricted.success) {
        return { state: 'unavailable' as const, code: restricted.data.code, message: restricted.data.msg }
      }
      if (legacy && legacyRestrictedArticle.safeParse(body).success) {
        return { state: 'unavailable' as const, code: '120002', message: '因作者设置，无法查看该文章' }
      }
      return { state: 'available' as const, article: schema.parse(body) }
    },
  }
}

export const articleResponse = articlePayload(z.object({
  code: z.literal([100000, '100000']),
  data: z.looseObject({
    title: z.string(),
    content: z.string().min(1),
    cover_img: z.looseObject({ image: image.optional(), full_image: image.optional() }).optional(),
  }),
}).transform(({ data }) => data))

export const legacyArticleResponse = articlePayload(z.object({
  data: z.looseObject({
    title: z.string(),
    article: z.string().min(1),
    config: z.looseObject({ image: z.string().optional() }),
  }),
}).transform(({ data }) => ({
  ...data,
  content: data.article,
  cover_img: { image: { url: data.config.image ?? '' } },
})), true)
