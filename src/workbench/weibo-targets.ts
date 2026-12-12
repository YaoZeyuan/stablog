import type { BackupTaskConfig } from '../type/namespace/task_config.js'
import { WeiboAuthError, type createWeiboAuth } from './auth.js'

type AliasAuth = Pick<ReturnType<typeof createWeiboAuth>, 'cookieHeader' | 'request'>
type Target = { uid: string } | { lookups: URL[] }

const profileHosts = new Set(['weibo.com', 'www.weibo.com', 'm.weibo.cn'])
const reservedAliases = new Set(['ajax', 'api', 'detail', 'home', 'login', 'n', 'p', 'profile', 'search', 'status', 'u'])
const mobile = new URL('https://m.weibo.cn/')
const desktop = new URL('https://weibo.com/')

class WeiboTargetError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function numericUid(value: string) {
  return /^\d{1,25}$/.test(value) ? value.replace(/^0+/, '') : ''
}

function profileUrl(value: string) {
  if (!value || /[\u0000-\u001f\u007f\\]/.test(value)) return null
  const absolute = value.startsWith('//') ? `https:${value}`
    : /^[a-z][\w+.-]*:/i.test(value) ? value : `https://${value}`
  const url = URL.parse(absolute)
  if (!url || !['https:', 'http:'].includes(url.protocol) || !profileHosts.has(url.hostname)
    || url.port || url.username || url.password) return null
  return url
}

function uidFromProfile(url: URL) {
  const mobileProfile = url.hostname === mobile.hostname
  const path = mobileProfile ? /^(?:\/u|\/profile)\/(\d{1,25})(?:\/|$)/ : /^\/u\/(\d{1,25})(?:\/home)?\/?$/
  return numericUid(path.exec(url.pathname)?.[1] ?? '')
}

function parseTarget(value: string): Target | undefined {
  const uid = numericUid(value)
  if (uid) return { uid }

  const profile = profileUrl(value)
  if (!profile) return
  const directUid = uidFromProfile(profile)
  if (directUid) return { uid: directUid }

  const nickname = /^\/n\/([^/]+)\/?$/.exec(profile.pathname)?.[1]
  const vanity = profile.hostname !== mobile.hostname ? /^\/([^/]+)(?:\/home)?\/?$/.exec(profile.pathname)?.[1] : undefined
  let handle: string
  try { handle = decodeURIComponent(nickname ?? vanity ?? '') } catch { return }
  if (!handle || /^(?:\.|\.\.)$/.test(handle) || /[\u0000-\u001f\u007f/\\]/.test(handle)
    || (!nickname && reservedAliases.has(handle.toLowerCase()))) return

  const name = encodeURIComponent(handle)
  const pathname = nickname ? `n/${name}` : name
  const lookups = [new URL(`${pathname}?jumpfrom=weibocom`, mobile)]
  if (nickname) lookups.push(new URL(`${name}?jumpfrom=weibocom`, mobile))
  lookups.push(new URL(pathname, desktop))
  return { lookups }
}

async function lookupUid(lookups: URL[], auth: AliasAuth, position: number) {
  for (const url of lookups) {
    if (url.hostname === desktop.hostname && !auth.cookieHeader(url)) continue
    try {
      const response = await auth.request(url)
      const final = response.url && profileUrl(response.url)
      await response.body?.cancel()
      const uid = response.ok && final ? uidFromProfile(final) : ''
      if (uid) return uid
    } catch (error) {
      if (!(error instanceof WeiboAuthError)) throw error
      const status = error.code === 'LOGIN_REQUIRED' ? 409
        : error.code === 'WEIBO_RATE_LIMITED' ? 429 : 503
      throw Object.assign(new WeiboTargetError(status, `无法解析第 ${position} 项。${error.message}`), {
        cause: error, url: url.href, rawBody: error.rawBody,
      })
    }
  }
  throw new WeiboTargetError(400, `无法从第 ${position} 项的主页链接确认微博账号，请检查链接或填写数字 UID`)
}

export async function resolveWeiboTargets(input: Partial<BackupTaskConfig>, auth: AliasAuth) {
  if (!Array.isArray(input?.configList) || input.configList.length < 1 || input.configList.length > 100) {
    throw new WeiboTargetError(400, '请输入 1 到 100 项微博 UID 或主页链接')
  }
  const entries = input.configList.map((entry, index) => {
    const value = String(entry?.uid ?? '').trim()
    const target = value.length <= 2048 && parseTarget(value)
    if (!target) throw new WeiboTargetError(400, `第 ${index + 1} 项的微博 UID 或主页链接无效`)
    return { entry, target }
  })
  const resolved = new Map<string, BackupTaskConfig['configList'][number]>()
  const aliases = new Map<string, string>()
  for (const [index, { entry, target }] of entries.entries()) {
    let uid: string
    if ('uid' in target) {
      uid = target.uid
    } else {
      const key = target.lookups[0].href
      uid = aliases.get(key) ?? await lookupUid(target.lookups, auth, index + 1)
      aliases.set(key, uid)
    }
    if (!resolved.has(uid)) resolved.set(uid, { ...entry, uid })
  }
  return { ...input, configList: [...resolved.values()] }
}
