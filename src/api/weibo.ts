import { ZodError } from 'zod'
import { fieldEvidence } from './weibo-evidence.js'
import {
  articleResponse, legacyArticleResponse, longTextDenied, longTextResponse, profileResponse, SEARCH_PROFILE_PAGE_SIZE, searchEnvelope, parseSearchItems, showResponse,
} from './weibo-response.js'

export type WeiboRequest = (input: URL, init: RequestInit) => Promise<Response>
export type WeiboTrace = (url: URL, init: RequestInit) => {
  response(httpStatus: number, rawBody: string, parsed?: unknown, outcome?: 'unavailable'): void
  failure(error: Error): void
}
export type SearchPage = { startAt: number; endAt: number; page: number }

type FailureReason = 'http' | 'network' | 'timeout' | 'schema' | 'invalid_json' | 'login' | 'rate_limit'
  | 'invalid_input' | 'profile_mismatch'
type FailureDetails = {
  httpStatus?: number; rawBody?: string; cause?: unknown; field?: string; fieldValue?: unknown
  trace?: ReturnType<WeiboTrace>
}

function apiFailure(endpoint: string, reason: FailureReason, details: FailureDetails = {}) {
  const { cause, trace, ...context } = details
  const code = reason === 'login' ? 'LOGIN_REQUIRED' : reason === 'rate_limit' ? 'WEIBO_RATE_LIMITED' : 'WEIBO_UNAVAILABLE'
  const message = reason === 'login' ? '请重新登录微博' : reason === 'rate_limit' ? '微博限制了访问频率' : '微博接口未返回有效数据'
  const error = Object.assign(new Error(message, { cause }), { code, endpoint, reason, ...context })
  trace?.failure(error)
  return error
}

function invalidFields(body: unknown, cause: unknown) {
  if (!(cause instanceof ZodError)) return {}
  const issues = cause.issues.slice(0, 10).map(({ path, message }) => ({
    field: path.join('.'), issue: message, ...fieldEvidence(body, path),
  }))
  return { ...issues[0], issueCount: cause.issues.length, otherIssues: issues.length > 1 ? issues.slice(1) : undefined }
}

/** Cookie、XSRF、跳转和请求超时统一交给工作台的 auth.request 处理。 */
export default class WeiboApi {
  constructor(private readonly request: WeiboRequest, private readonly trace?: WeiboTrace) {}

  private async get<T>(endpoint: string, params: Record<string, number | string>, referer: string,
    schema: { parse(input: unknown): T }, signal: AbortSignal, unavailable?: (status: number, body: unknown) => boolean) {
    const url = new URL(endpoint, 'https://weibo.com')
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value))
    const path = url.pathname
    const init = {
      signal,
      headers: { accept: 'application/json, text/plain, */*', referer, 'x-requested-with': 'XMLHttpRequest' },
    }
    const trace = this.trace?.(url, init)
    let response: Response
    try {
      response = await this.request(url, init)
    } catch (cause) {
      // auth.request 已记录 HTTP 错误和跳转失败的上下文，原样传给任务。
      signal.throwIfAborted()
      if (cause?.name === 'AbortError' || cause?.code === 'LOGIN_REQUIRED' ||
        cause?.code === 'WEIBO_RATE_LIMITED' || cause?.code === 'WEIBO_UNAVAILABLE') {
        trace?.failure(cause)
        throw cause
      }
      throw apiFailure(path, cause?.name === 'TimeoutError' ? 'timeout' : 'network', { cause, trace })
    }
    const httpStatus = response.status
    let rawBody: string
    try {
      rawBody = await response.text()
    } catch (cause) {
      signal.throwIfAborted()
      throw apiFailure(path, cause?.name === 'TimeoutError' ? 'timeout' : 'network', { httpStatus, cause, trace })
    }
    signal.throwIfAborted()
    const context = { httpStatus, rawBody, trace }
    let body
    try {
      body = JSON.parse(rawBody)
    } catch (cause) {
      if (!response.ok) throw apiFailure(path, 'http', context)
      throw apiFailure(path, 'invalid_json', { ...context, cause })
    }
    if (!response.ok) {
      if (!unavailable?.(httpStatus, body)) throw apiFailure(path, 'http', context)
      trace?.response(httpStatus, rawBody, body, 'unavailable')
      return { value: null, context, body }
    }
    trace?.response(httpStatus, rawBody, body)
    const message = String(body?.msg ?? body?.message ?? '')
    if (body?.data?.login === false || /未登录|请.*登录|login|cookie.*(?:失效|过期)/i.test(message)) {
      throw apiFailure(path, 'login', context)
    }
    if (/访问频繁|频率过高|请求过于频繁|rate limit/i.test(message)) {
      throw apiFailure(path, 'rate_limit', context)
    }
    try {
      return { value: schema.parse(body), context, body }
    } catch (cause) {
      throw apiFailure(path, 'schema', { ...context, cause, ...invalidFields(body, cause) })
    }
  }

  async profile(uid: string, signal: AbortSignal) {
    const endpoint = '/ajax/profile/info'
    const { value, context } = await this.get(endpoint, { uid, scene: 'profile' },
      `https://weibo.com/u/${uid}`, profileResponse, signal)
    if (value.data.user.id !== uid) {
      throw apiFailure(endpoint, 'profile_mismatch', { ...context, field: 'data.user.idstr', fieldValue: value.data.user.id })
    }
    return value.data.user
  }

  async searchProfile(uid: string, { startAt, endAt, page }: SearchPage, signal: AbortSignal, allowPartialPage = false) {
    const endpoint = '/ajax/statuses/searchProfile'
    const { value, body, context } = await this.get(endpoint, {
      uid, starttime: startAt, endtime: endAt, page, count: SEARCH_PROFILE_PAGE_SIZE,
      hasori: 1, hasret: 1, hastext: 1, haspic: 1, hasvideo: 1, hasmusic: 1,
    }, `https://weibo.com/u/${uid}`, searchEnvelope, signal)
    const { list, total } = value.data
    const scope = allowPartialPage ? { uid, startAt, endAt } : undefined
    const { issues, failedItems, ...result } = parseSearchItems(list, scope)
    let pageError: Error | undefined
    if (issues.length) {
      // 同一请求只创建一次失败上下文，复用原始响应和请求追踪，避免逐条复制整页数据。
      const cause = new ZodError(issues)
      Error.captureStackTrace(cause)
      pageError = apiFailure(endpoint, 'schema', { ...context, cause, ...invalidFields(body, cause) })
      if (!allowPartialPage) throw pageError
    }
    return { total, ...result, ...(pageError && { failedItems, pageError }) }
  }

  async show(uid: string, bid: string, signal: AbortSignal) {
    const endpoint = '/ajax/statuses/show'
    const { value } = await this.get(endpoint, { id: bid, locale: 'zh-CN', isGetLongText: 'true' },
      'https://weibo.com/' + uid + '/' + bid, showResponse, signal)
    return value
  }

  async longText(uid: string, bid: string, signal: AbortSignal) {
    const endpoint = '/ajax/statuses/longtext'
    if (!bid) throw apiFailure(endpoint, 'invalid_input', { field: 'mblogid' })
    const { value } = await this.get(endpoint, { id: bid },
      `https://weibo.com/u/${uid}`, longTextResponse, signal, longTextDenied)
    return value?.data ?? null
  }

  async article(id: string, signal: AbortSignal) {
    if (!id) throw apiFailure('/article/m/aj/detail', 'invalid_input', { field: 'page_info.object_id' })
    const now = Math.floor(Date.now() / 1000)
    if (id.startsWith('100160')) {
      const { value } = await this.get('https://card.weibo.com/article/aj/articleshow', { cid: id, _: now },
        'https://card.weibo.com/article/h5/s', legacyArticleResponse, signal)
      return value
    }
    const { value } = await this.get('https://card.weibo.com/article/m/aj/detail', { id, _t: now },
      `https://card.weibo.com/article/m/show/id/${id}`, articleResponse, signal)
    return value
  }
}
