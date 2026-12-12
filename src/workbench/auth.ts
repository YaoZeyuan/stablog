import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createKeyProtector, CredentialStorageError, type ProtectCredential } from './credential-protection.js'
import { createLinuxKeyStore } from './linux-secret-service.js'
import { createMacKeyStore } from './macos-keychain.js'

export type WeiboAuthState = 'unknown' | 'checking' | 'authenticated' | 'login_required' | 'logging_in' | 'unavailable'
export type WeiboAuthStatus = { state: WeiboAuthState; uid?: string; message?: string }
type AuthErrorCode = 'LOGIN_REQUIRED' | 'WEIBO_UNAVAILABLE' | 'WEIBO_RATE_LIMITED' | 'BROWSER_UNAVAILABLE' | 'LOGIN_CANCELLED' | 'WRONG_ACCOUNT'
type WeiboCookie = { name: string; value: string; domain: string; path: string; expires: number }
type BrowserSession = { cookies: WeiboCookie[]; userAgent?: string }
type SavedSession = BrowserSession & { uid: string }
type VerifiedAccount = { uid: string }
type Login = (options: {
  signal: AbortSignal
  report(message: string): void
  verify(candidate: BrowserSession): Promise<VerifiedAccount>
}) => Promise<BrowserSession>
type LoginAttempt = { controller: AbortController; done?: Promise<void> }

export interface WeiboCredentialStore {
  load(): Promise<unknown>
  save(value: SavedSession): Promise<void>
  clear(): Promise<void>
}

const mobileHome = new URL('https://m.weibo.cn/')
const mobileSession = new URL('/api/config', mobileHome)
const desktopHome = new URL('https://weibo.com/')
const credentialUrls = [
  mobileHome.href,
  mobileSession.href,
  desktopHome.href,
  new URL('/ajax/profile/info', desktopHome).href,
  new URL('/ajax/statuses/searchProfile', desktopHome).href,
  new URL('/ajax/statuses/show', desktopHome).href,
  new URL('/ajax/statuses/longtext', desktopHome).href,
  new URL('/ajax/statuses/mymblog', desktopHome).href,
  'https://www.weibo.com/',
  'https://card.weibo.com/article/m/aj/detail',
  'https://card.weibo.com/article/aj/articleshow',
  'https://card.weibo.com/article/m/show/id/',
].map(value => new URL(value))
const supportedHosts = new Set(credentialUrls.map(url => url.hostname))
const loginHosts = new Set(['passport.weibo.cn', 'passport.weibo.com', 'login.sina.com.cn', 'passport.sina.com.cn'])
const noAccount = { state: 'login_required', message: '请重新登录微博' } as const
const unavailable = { state: 'unavailable', message: '微博暂时无法访问，可以稍后重试' } as const
const requestTimeout = 15_000
const loginTimeout = 5 * 60_000

type RequestFailure = {
  endpoint?: string
  reason?: 'login' | 'network' | 'timeout' | 'http' | 'rate_limit' | 'redirect' | 'invalid_json' | 'schema'
  httpStatus?: number
  rawBody?: string
  field?: string
  cause?: unknown
}

export class WeiboAuthError extends Error {
  readonly code: AuthErrorCode
  readonly endpoint?: string
  readonly reason?: RequestFailure['reason']
  readonly httpStatus?: number
  readonly rawBody?: string
  readonly field?: string

  constructor(code: AuthErrorCode, message: string, details: RequestFailure = {}) {
    super(message, { cause: details.cause })
    this.name = 'WeiboAuthError'
    this.code = code
    this.endpoint = details.endpoint
    this.reason = details.reason
    this.httpStatus = details.httpStatus
    this.rawBody = details.rawBody
    this.field = details.field
  }
}

export function isWeiboEndpoint(input: string | URL): boolean {
  const url = URL.parse(String(input))
  return !!url && url.protocol === 'https:' && url.port === '' && !url.username && !url.password
    && supportedHosts.has(url.hostname)
}

function matchesCookie(cookie: WeiboCookie, url: URL, now: number): boolean {
  const domain = cookie.domain.toLowerCase()
  const host = domain.startsWith('.') ? domain.slice(1) : domain
  const domainMatches = url.hostname === host || (domain.startsWith('.') && url.hostname.endsWith(`.${host}`))
  const pathMatches = url.pathname === cookie.path || url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`)
  return domainMatches && pathMatches && (cookie.expires === -1 || cookie.expires > now)
}

function pickCookies(cookies: unknown): WeiboCookie[] {
  if (!Array.isArray(cookies)) return []
  const now = Date.now() / 1000
  return cookies.filter(cookie => cookie && typeof cookie.name === 'string' && /^[!#$%&'*+.^_`|~\w-]+$/.test(cookie.name)
    && typeof cookie.value === 'string' && /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(cookie.value)
    && typeof cookie.domain === 'string' && /^\.?[a-z\d.-]+$/i.test(cookie.domain)
    && /(?:^|\.)weibo\.(?:cn|com)$/i.test(cookie.domain)
    && typeof cookie.path === 'string' && cookie.path.startsWith('/') && Number.isFinite(cookie.expires)
    && !cookie.partitionKey && credentialUrls.some(url => matchesCookie(cookie, url, now)))
    .map(({ name, value, domain, path, expires }) => ({ name, value, domain, path, expires }))
}

function cookiesFor(cookies: WeiboCookie[], url: URL): WeiboCookie[] {
  const now = Date.now() / 1000
  return cookies.filter(cookie => matchesCookie(cookie, url, now)).sort((first, second) => second.path.length - first.path.length)
}

function formatCookieHeader(cookies: WeiboCookie[]): string {
  return cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
}

function accountId(value: unknown): string | undefined {
  const id = String(value ?? '')
  return /^[1-9]\d{0,19}$/.test(id) ? id : undefined
}

function userAgent(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\x20-\x7e]{1,256}$/.test(value) ? value : undefined
}

const protectWindows: ProtectCredential = async (input, operation) => {
  const windowsRoot = process.env.SystemRoot || 'C:\\Windows'
  const powerShell = join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const code = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `$value = [Security.Cryptography.ProtectedData]::${operation}($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($value))',
  ].join('\n')

  const child = spawn(powerShell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 15_000,
  })
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.once('error', () => reject(new Error('无法启动 Windows 凭据保护程序')))
    child.once('close', status => {
      if (status !== 0 || chunks.length === 0) {
        reject(new Error('Windows 凭据存储读写失败'))
        return
      }
      resolve(Buffer.from(Buffer.concat(chunks).toString('ascii'), 'base64'))
    })
    child.stdin.once('error', () => reject(new Error('Windows 凭据存储读写失败')))
    child.stdin.end(input.toString('base64'))
  })
}

function systemProtector(dataDir: string, file: string): ProtectCredential {
  if (process.platform === 'win32') return protectWindows

  const profile = createHash('sha256').update(dataDir).digest('hex')
  const keyStore = process.platform === 'darwin' ? createMacKeyStore(profile)
    : process.platform === 'linux' ? createLinuxKeyStore(profile) : undefined
  if (!keyStore) return async () => { throw new CredentialStorageError('当前系统暂不支持保存微博 Cookie') }

  return createKeyProtector(keyStore, profile, async () => {
    try {
      await access(file)
      return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
  })
}

export function createCredentialStore(dataDirectory: string, customProtector?: ProtectCredential): WeiboCredentialStore {
  const dataDir = resolve(dataDirectory)
  const file = join(dataDir, process.platform === 'win32' ? 'weibo.cookies.dpapi' : 'weibo.cookies.aes256')
  const protect = customProtector ?? systemProtector(dataDir, file)
  return {
    async load() {
      let encrypted
      try {
        encrypted = await readFile(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw new CredentialStorageError('无法读取已保存的微博 Cookie')
      }
      try {
        return JSON.parse((await protect(encrypted, 'Unprotect')).toString('utf8'))
      } catch (error) {
        if (error instanceof CredentialStorageError) throw error
        throw new CredentialStorageError('无法读取系统凭据，请解锁凭据存储后重试')
      }
    },
    async save(value) {
      try {
        const encrypted = await protect(Buffer.from(JSON.stringify(value), 'utf8'), 'Protect')
        const temporary = join(dataDir, `weibo.cookies.${randomUUID()}.tmp`)
        await mkdir(dataDir, { recursive: true })
        try {
          await writeFile(temporary, encrypted, { flag: 'wx', mode: 0o600 })
          await rename(temporary, file)
        } finally {
          await rm(temporary, { force: true })
        }
      } catch (error) {
        if (error instanceof CredentialStorageError) throw error
        throw new CredentialStorageError('无法保存微博 Cookie，请检查系统凭据存储和稳部落数据目录')
      }
    },
    clear() { return rm(file, { force: true }) },
  }
}

function loginRedirect(url: URL): boolean {
  return loginHosts.has(url.hostname) || (supportedHosts.has(url.hostname) && /^\/(?:login(?:\/|\.php|$)|visitor\/)/.test(url.pathname))
}

function loginRequired(details: RequestFailure = {}) {
  return new WeiboAuthError('LOGIN_REQUIRED', noAccount.message, { ...details, reason: 'login' })
}

async function requestWeibo(input: string | URL, init: RequestInit, auth: BrowserSession, fetchImpl: typeof fetch): Promise<Response> {
  let url = URL.parse(String(input))
  const endpoint = url?.pathname
  const suppliedHeaders = new Headers(init.headers)
  const timeout = AbortSignal.timeout(requestTimeout)
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  const method = (init.method ?? 'GET').toUpperCase()
  if (!['GET', 'HEAD'].includes(method)) throw new TypeError('微博请求只支持读取')

  for (let redirects = 0; ; redirects++) {
    if (!url || !isWeiboEndpoint(url)) throw new TypeError('微博请求地址无效')
    const headers = new Headers(suppliedHeaders)
    const matching = cookiesFor(auth.cookies, url)
    const cookie = formatCookieHeader(matching)
    if (!cookie) throw loginRequired({ endpoint })

    headers.set('cookie', cookie)
    if (auth.userAgent) headers.set('user-agent', auth.userAgent)
    if (!headers.has('referer')) headers.set('referer', `${url.origin}/`)
    if (url.hostname.endsWith('.weibo.com') || url.hostname === 'weibo.com') {
      const csrf = matching.find(entry => entry.name === 'XSRF-TOKEN')?.value
      if (csrf && !headers.has('x-xsrf-token')) {
        try { headers.set('x-xsrf-token', decodeURIComponent(csrf)) }
        catch { headers.set('x-xsrf-token', csrf) }
      }
    }

    let response: Response
    try {
      response = await fetchImpl(url, { ...init, signal, headers, redirect: 'manual' })
    } catch (cause) {
      init.signal?.throwIfAborted()
      const reason = timeout.aborted || cause?.name === 'TimeoutError' ? 'timeout' : 'network'
      throw new WeiboAuthError('WEIBO_UNAVAILABLE', unavailable.message, { endpoint, reason, cause })
    }
    if (response.status >= 300 && response.status < 400 && response.headers.has('location')) {
      const nextUrl = URL.parse(response.headers.get('location') ?? '', url.href)
      await response.body?.cancel()
      const details = { endpoint, httpStatus: response.status }
      if (nextUrl && loginRedirect(nextUrl)) throw loginRequired(details)
      if (!nextUrl || !isWeiboEndpoint(nextUrl) || redirects >= 4) {
        const message = redirects >= 4 ? '微博跳转次数过多，请稍后重试' : '微博返回了无法访问的跳转地址'
        throw new WeiboAuthError('WEIBO_UNAVAILABLE', message, { ...details, reason: 'redirect' })
      }
      if (nextUrl.origin !== url.origin) {
        for (const name of ['authorization', 'referer', 'x-xsrf-token']) suppliedHeaders.delete(name)
      }
      url = nextUrl
      continue
    }
    if (response.status === 401 || response.status === 418 || response.status === 429 || response.status === 403 || response.status >= 500) {
      const details: RequestFailure = { endpoint, httpStatus: response.status }
      try {
        details.rawBody = await response.text()
      } catch (cause) {
        details.cause = cause
      }
      init.signal?.throwIfAborted()
      if (response.status === 401) throw loginRequired(details)
      if (response.status === 418 || response.status === 429) {
        throw new WeiboAuthError('WEIBO_RATE_LIMITED', '微博限制了访问频率，请稍后重试', { ...details, reason: 'rate_limit' })
      }
      throw new WeiboAuthError('WEIBO_UNAVAILABLE', unavailable.message, { ...details, reason: 'http' })
    }
    return response
  }
}

async function authResponse(url: URL, response: Response, signal: AbortSignal) {
  const details: RequestFailure = { endpoint: url.pathname, httpStatus: response.status }
  try {
    details.rawBody = await response.text()
  } catch (cause) {
    signal.throwIfAborted()
    const reason = cause?.name === 'TimeoutError' ? 'timeout' : 'network'
    throw new WeiboAuthError('WEIBO_UNAVAILABLE', unavailable.message, { ...details, reason, cause })
  }
  signal.throwIfAborted()
  if (!response.ok) throw new WeiboAuthError('WEIBO_UNAVAILABLE', unavailable.message, { ...details, reason: 'http' })
  try {
    const value = JSON.parse(details.rawBody) as { data?: { login?: unknown; uid?: unknown; list?: unknown } }
    return { data: value?.data, details }
  } catch (cause) {
    throw new WeiboAuthError('WEIBO_UNAVAILABLE', unavailable.message, { ...details, reason: 'invalid_json', cause })
  }
}

async function verifyMobile(credential: BrowserSession, fetchImpl: typeof fetch, signal: AbortSignal): Promise<VerifiedAccount> {
  const response = await requestWeibo(mobileSession, {
    signal,
    headers: { accept: 'application/json', 'mweibo-pwa': '1', 'x-requested-with': 'XMLHttpRequest' },
  }, credential, fetchImpl)
  const { data, details } = await authResponse(mobileSession, response, signal)
  if (data?.login === false || data?.login === 0) throw loginRequired(details)
  const uid = accountId(data?.uid)
  const loggedIn = data?.login === true || data?.login === 1
  if (!loggedIn || !uid) {
    throw new WeiboAuthError('WEIBO_UNAVAILABLE', '暂时无法确认微博登录状态',
      { ...details, reason: 'schema', field: loggedIn ? 'data.uid' : 'data.login' })
  }
  return { uid }
}

async function verifyDesktop(credential: SavedSession, fetchImpl: typeof fetch, signal: AbortSignal): Promise<void> {
  const url = new URL('/ajax/statuses/mymblog', desktopHome)
  url.search = new URLSearchParams({ uid: credential.uid, page: '1', feature: '0' }).toString()
  if (!cookiesFor(credential.cookies, url).some(cookie => cookie.name === 'SUB')) throw loginRequired({ endpoint: url.pathname })
  const response = await requestWeibo(url, { signal, headers: { accept: 'application/json' } }, credential, fetchImpl)
  const { data, details } = await authResponse(url, response, signal)
  if (!Array.isArray(data?.list)) {
    throw new WeiboAuthError('WEIBO_UNAVAILABLE', '暂时无法确认桌面版微博登录状态',
      { ...details, reason: 'schema', field: 'data.list' })
  }
}

async function launchBrowser() {
  const { chromium } = await import('playwright').catch(() => {
    throw new WeiboAuthError('BROWSER_UNAVAILABLE', '微博登录所需的 Playwright 未安装，请重新安装稳部落')
  })
  const headful: import('playwright').LaunchOptions = { headless: false, timeout: 15_000 }
  const channels = process.platform === 'win32' ? ['msedge', 'chrome'] : ['chrome', 'msedge']
  const browsers: import('playwright').LaunchOptions[] = channels.map(channel => ({ ...headful, channel }))
  if (process.platform === 'linux') {
    const executables = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/local/bin/chromium', '/snap/bin/chromium']
    for (const executablePath of executables) {
      if (await access(executablePath, constants.X_OK).then(() => true, () => false)) {
        browsers.push({ ...headful, executablePath })
      }
    }
  }
  browsers.push(headful)
  for (const options of browsers) {
    try {
      return await chromium.launch(options)
    } catch {
      // Try the next locally available browser.
    }
  }
  throw new WeiboAuthError('BROWSER_UNAVAILABLE', process.platform === 'linux'
    ? '无法在 Linux 桌面打开浏览器，请安装 Google Chrome、Microsoft Edge 或 Chromium 后重试'
    : '无法打开浏览器，请安装 Microsoft Edge 或 Google Chrome 后重试')
}

const openWeiboLogin: Login = async ({ signal, report, verify }) => {
  const browser = await launchBrowser()
  const stop = () => void browser.close().catch(() => {})
  signal.addEventListener('abort', stop, { once: true })
  try {
    signal.throwIfAborted()
    const context = await browser.newContext()
    const mobilePage = await context.newPage()
    await mobilePage.goto(mobileHome.href, { waitUntil: 'domcontentloaded', timeout: requestTimeout })
    const agent = userAgent(await mobilePage.evaluate(() => navigator.userAgent))
    const deadline = Date.now() + loginTimeout
    let desktopPage: import('playwright').Page | undefined
    do {
      signal.throwIfAborted()
      if (context.pages().length === 0) throw new WeiboAuthError('LOGIN_CANCELLED', '微博登录窗口已关闭')
      const cookies = pickCookies(await context.cookies(credentialUrls.map(url => url.href)))
      const verified = cookies.length ? await verify({ cookies, userAgent: agent }).catch(() => undefined) : undefined
      if (verified) {
        if (!desktopPage) {
          desktopPage = await context.newPage()
          await desktopPage.goto(desktopHome.href, { waitUntil: 'domcontentloaded', timeout: requestTimeout }).catch(() => {})
          report('正在确认网页版微博登录，如需登录请使用同一账号')
          await desktopPage.bringToFront()
          await delay(1_500, undefined, { signal })
        }
        const extracted = pickCookies(await context.cookies(credentialUrls.map(url => url.href)))
        const desktopAuthentication = cookiesFor(extracted, desktopHome).some(cookie => cookie.name === 'SUB')
        if (desktopAuthentication) return { cookies: extracted, userAgent: agent }
      }
      await delay(2_000, undefined, { signal })
    } while (Date.now() < deadline)
    throw new WeiboAuthError('LOGIN_CANCELLED', '微博登录已超时，请重新打开登录窗口')
  } finally {
    signal.removeEventListener('abort', stop)
    await browser.close().catch(() => {})
  }
}

export function createWeiboAuth({ dataDir, fetchImpl = fetch, store = createCredentialStore(dataDir), openLogin = openWeiboLogin, onError }: {
  dataDir: string
  fetchImpl?: typeof fetch
  store?: WeiboCredentialStore
  openLogin?: Login
  onError?(error: unknown): void
}) {
  const service = new AbortController()
  let state: WeiboAuthStatus = { state: 'unknown' }
  let credential: SavedSession | undefined
  let checking: Promise<WeiboAuthStatus> | undefined
  let signingIn: LoginAttempt | undefined
  let signingOut: Promise<WeiboAuthStatus> | undefined
  let revision = 0

  const status = () => ({ ...state })

  function check() {
    if (checking) return checking
    if (signingIn || signingOut || service.signal.aborted) return Promise.resolve(status())
    const generation = revision
    const previous = state.state
    state = { state: 'checking', uid: credential?.uid }
    checking = (async () => {
      try {
        const saved = (credential ?? await store.load()) as Partial<SavedSession> | undefined
        if (!saved) {
          if (generation === revision) state = noAccount
          return status()
        }
        const stored = { cookies: pickCookies(saved?.cookies), userAgent: userAgent(saved?.userAgent) }
        const result = await verifyMobile(stored, fetchImpl, service.signal)
        if (accountId(saved.uid) !== result.uid) throw loginRequired({ endpoint: mobileSession.pathname, field: 'data.uid' })
        const verified = { ...stored, uid: result.uid }
        await verifyDesktop(verified, fetchImpl, service.signal)
        if (generation === revision) {
          credential = verified
          state = { state: 'authenticated', uid: result.uid }
        }
      } catch (error) {
        if (generation === revision && !service.signal.aborted) {
          const loginExpired = error instanceof WeiboAuthError && error.code === 'LOGIN_REQUIRED'
          state = loginExpired ? noAccount
            : error instanceof CredentialStorageError ? { state: 'unavailable', uid: credential?.uid, message: error.message }
              : { ...unavailable, uid: credential?.uid }
          if (!loginExpired || previous !== 'login_required') onError?.(error)
        }
      }
      return status()
    })().finally(() => { checking = undefined })
    return checking
  }

  function startLogin({ uid }: { uid?: string } = {}) {
    if (signingIn || signingOut || service.signal.aborted) return status()
    const expectedUid = accountId(uid)
    const previous = state
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, service.signal])
    const generation = ++revision
    const attempt: LoginAttempt = { controller }
    signingIn = attempt
    state = { state: 'logging_in', message: '请在已打开的浏览器窗口登录微博' }
    attempt.done = (async () => {
      try {
        const session = await openLogin({
          signal,
          report(message) { if (generation === revision) state = { state: 'logging_in', message } },
          verify(candidate) { return verifyMobile(candidate, fetchImpl, signal) },
        })
        const candidate = { cookies: pickCookies(session.cookies), userAgent: userAgent(session.userAgent) }
        const result = await verifyMobile(candidate, fetchImpl, signal)
        if (expectedUid && result.uid !== expectedUid) {
          throw new WeiboAuthError('WRONG_ACCOUNT', '请登录创建备份任务时使用的微博账号')
        }
        signal.throwIfAborted()
        const saved = { ...candidate, uid: result.uid }
        await verifyDesktop(saved, fetchImpl, signal)
        await store.save(saved)
        if (generation === revision) {
          credential = saved
          state = { state: 'authenticated', uid: result.uid }
        }
      } catch (error) {
        if (generation === revision && !signal.aborted) {
          const message = error instanceof WeiboAuthError || error instanceof CredentialStorageError
            ? error.message : '微博登录未完成，请重新打开登录窗口'
          state = previous.state === 'authenticated' ? { ...previous, message } : { ...noAccount, message }
          onError?.(error)
        }
      } finally {
        if (signingIn === attempt) signingIn = undefined
      }
    })()
    return status()
  }

  function logout() {
    if (signingOut) return signingOut
    ++revision
    signingIn?.controller.abort()
    credential = undefined
    state = noAccount
    signingOut = (async () => {
      await signingIn?.done
      await store.clear()
      return status()
    })().finally(() => { signingOut = undefined })
    return signingOut
  }

  return {
    status,
    check,
    startLogin,
    logout,
    async dispose() {
      service.abort()
      await Promise.allSettled([checking, signingIn?.done, signingOut])
    },
    requireLogin(uid: string) {
      if (credential?.uid === uid && !signingIn) state = noAccount
    },
    cookieHeader(input: string | URL) {
      return credential && isWeiboEndpoint(input) ? formatCookieHeader(cookiesFor(credential.cookies, new URL(input))) : ''
    },
    async request(input: string | URL, init: RequestInit = {}) {
      const current = credential
      if (!current) throw loginRequired({ endpoint: URL.parse(String(input))?.pathname })
      const signal = init.signal ? AbortSignal.any([init.signal, service.signal]) : service.signal
      try {
        return await requestWeibo(input, { ...init, signal }, current, fetchImpl)
      } catch (error) {
        if (error instanceof WeiboAuthError && error.code === 'LOGIN_REQUIRED' && current === credential && !signingIn) {
          state = noAccount
        }
        throw error
      }
    },
  }
}
