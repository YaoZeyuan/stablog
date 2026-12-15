import { fork, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createDiagnostics, type Diagnosis } from './diagnostics.js'
import { attachDiagnosis } from './diagnosis-ipc.js'
import { diagnoseWithDsh, type DiagnosisContext } from './dsh-diagnosis.js'

export const name = 'stablog-host'
export const inject = ['webServer', 'connection']

const prefix = '/stablog'
// 首次启动时加载原生模块、打开本地档案可能较慢。两种分发方式都以子进程的 ready 为准。
const startupTimeoutMs = 60_000
const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i
const artifactId = '[a-zA-Z0-9_-]{1,100}'
const allowedDownload = new RegExp(`^/stablog/artifacts/${artifactId}/${artifactId}$`)

function isArchiveExport(url: URL) {
  if (!/^\/stablog\/archives\/\d{1,25}\/export$/.test(url.pathname)) return false
  // 只转发两个可选日期，不允许同一个参数出现多次。实际日期及其顺序由工作台校验。
  const seen = new Set<string>()
  for (const [key, value] of url.searchParams) {
    if ((key !== 'from' && key !== 'to') || seen.has(key) || (value && !/^\d{4}-\d{2}-\d{2}$/.test(value))) return false
    seen.add(key)
  }
  return true
}

type Context = {
  get<K extends keyof DiagnosisContext>(key: K): DiagnosisContext[K] | undefined
  connection: { admit(request: IncomingMessage): { peer: object } | { rejection: 401 | 403 | 503 } }
  webServer: {
    register(route: {
      kind: 'prefix'
      path: string
      auth: 'required'
      handler(request: IncomingMessage, response: ServerResponse, peer?: object): Promise<void>
    }): () => void
  }
  effect(setup: () => () => Promise<void>): void
}

type Status = {
  state: 'stopped' | 'starting' | 'running' | 'stopping' | 'failed'
  url?: string
  message?: string
}

export class WorkbenchService {
  private child?: ChildProcess
  private session?: string
  private opening?: Promise<void>
  private stopping?: Promise<void>
  private disposed = false
  private current: Status = { state: 'stopped' }

  constructor(
    private readonly dataDir: string,
    private readonly entry = fileURLToPath(new URL('./server.js', import.meta.url)),
    private readonly diagnose?: Diagnosis,
    private readonly distribution: 'dsh' | 'electron' = 'dsh',
  ) {}

  status() { return this.current }

  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('工作台插件已停用'))
    if (this.stopping) return this.stopping.then(() => this.start())
    if (this.opening) return this.opening
    if (this.current.state === 'running') return Promise.resolve()
    this.current = { state: 'starting' }
    const { record } = createDiagnostics(this.dataDir)
    const session = randomBytes(32).toString('hex')
    const startedAt = Date.now()
    const child = fork(this.entry, [], {
      env: {
        ...process.env,
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        STABLOG_DSH_DATA_DIR: this.dataDir,
        STABLOG_DISTRIBUTION: this.distribution,
        STABLOG_WORKBENCH_SESSION: session,
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      execArgv: [],
    })
    this.child = child
    child.stderr.setEncoding('utf8').on('data', text => record('service', { event: 'child_stderr', text }))
    if (this.distribution === 'dsh') attachDiagnosis(child, this.diagnose)
    this.opening = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => fail('稳部落服务启动超时'), startupTimeoutMs)
      let ready = false
      let settled = false
      const fail = (message: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.current.state !== 'stopping') this.current = { state: 'failed', message }
        record('service', { event: 'startup_failed', message, durationMs: Date.now() - startedAt, timeoutMs: startupTimeoutMs })
        child.kill()
        reject(new Error(message))
      }
      child.on('message', (message: { type?: string; port?: number; message?: string }) => {
        if (message?.type === 'startup-error') {
          fail(message.message || '稳部落服务启动失败')
          return
        }
        if (message?.type !== 'ready' || settled) return
        const port = message.port
        if (!Number.isInteger(port) || port < 1 || port > 65535) return
        settled = ready = true
        clearTimeout(timer)
        record('service', { event: 'startup_ready', durationMs: Date.now() - startedAt })
        this.session = session
        if (this.current.state !== 'stopping') {
          this.current = { state: 'running', url: `http://127.0.0.1:${port}/#${session}` }
        }
        resolve()
      })
      child.on('error', error => {
        record('service', { event: 'child_error', error })
        fail('无法启动稳部落本机服务')
      })
      child.once('close', (code, signal) => {
        record('service', { event: 'child_exit', code, signal, state: this.current.state })
        if (!ready) fail('稳部落服务未能就绪')
        if (this.child !== child) return
        this.child = undefined
        this.session = undefined
        if (this.current.state === 'running') this.current = { state: 'failed', message: '稳部落服务已退出' }
      })
    }).finally(() => { this.opening = undefined })
    return this.opening
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    const child = this.child
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
      this.current = { state: 'stopped' }
      return Promise.resolve()
    }
    this.current = { state: 'stopping' }
    this.stopping = new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        child.kill()
        resolve()
      }, 8000)
      child.once('close', () => { clearTimeout(timer); resolve() })
      if (child.connected) child.send({ type: 'shutdown' }, error => { if (error) child.kill() })
      else child.kill()
    }).finally(() => {
      this.stopping = undefined
      this.current = { state: 'stopped' }
    })
    return this.stopping
  }

  dispose() {
    this.disposed = true
    return this.stop()
  }

  async download(path: string, response: ServerResponse) {
    if (this.current.state !== 'running' || !this.current.url || !this.session) return json(response, 409, { error: '请先启动稳部落' })
    const target = new URL('/api' + path.slice(prefix.length), this.current.url)
    const signal = new AbortController()
    const abort = () => { if (!response.writableFinished) signal.abort() }
    response.once('close', abort)
    try {
      const result = await fetch(target, { headers: { 'x-stablog-session': this.session }, signal: signal.signal, redirect: 'error' })
      if (!result.ok || !result.body) {
        await result.body?.cancel()
        return json(response, result.status, { error: '无法读取导出文件' })
      }
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
      for (const key of ['content-type', 'content-disposition', 'content-length', 'x-stablog-record-count']) {
        const value = result.headers.get(key)
        if (value) headers[key] = value
      }
      response.writeHead(200, headers)
      await pipeline(Readable.fromWeb(result.body as import('node:stream/web').ReadableStream), response, { signal: signal.signal })
    } finally {
      response.off('close', abort)
    }
  }
}

function json(response: ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(JSON.stringify(payload))
}

export function createRoute(service: WorkbenchService, connection: Context['connection']) {
  return async (request: IncomingMessage, response: ServerResponse, peer?: object) => {
    try {
      const { host, origin } = request.headers
      const remoteAddress = request.socket.remoteAddress?.replace(/^::ffff:/, '')
      const sameOrigin = origin === undefined || ['http:', 'https:'].some(protocol => origin.toLowerCase() === `${protocol}//${host?.toLowerCase()}`)
      if (!loopback.test(host || '') || (remoteAddress !== '127.0.0.1' && remoteAddress !== '::1')
          || !sameOrigin || request.headers['sec-fetch-site'] === 'cross-site') {
        return json(response, 403, { error: '请通过本机 DSH 打开稳部落' })
      }
      // DSH 0.3 在分发前完成认证并传入 Peer。0.2.2 的路由只有两个参数，需自行请求认证。
      if (!peer) {
        const admission = connection.admit(request)
        if ('rejection' in admission) return json(response, admission.rejection, { error: 'DSH 未授权本次请求' })
        if (!admission.peer) return json(response, 503, { error: 'DSH 认证服务暂不可用' })
      }

      const url = new URL(request.url || '/', 'http://127.0.0.1')
      const path = url.pathname
      if (request.method === 'GET' && path === prefix + '/status') return json(response, 200, service.status())
      if (request.method === 'GET' && allowedDownload.test(path)) return await service.download(path, response)
      if (request.method === 'GET' && request.url === path + url.search && isArchiveExport(url)) {
        return await service.download(path + url.search, response)
      }
      if (request.method === 'POST' && request.headers['x-stablog-control'] === '1') {
        if (path === prefix + '/start') {
          await service.start()
          return json(response, 200, service.status())
        }
        if (path === prefix + '/stop') {
          await service.stop()
          return json(response, 200, service.status())
        }
      }
      return json(response, 404, { error: '稳部落接口不存在' })
    } catch {
      if (response.headersSent) response.destroy()
      else json(response, 503, { error: service.status().message || '稳部落服务暂不可用' })
    }
  }
}

export function apply(ctx: Context, config: { dataDir?: string } = {}) {
  const xdgDataHome = process.env.XDG_DATA_HOME
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
      : xdgDataHome && isAbsolute(xdgDataHome) ? xdgDataHome : join(homedir(), '.local', 'share')
  const dataDir = config.dataDir ?? join(base, 'stablog')
  if (!isAbsolute(dataDir)) throw new Error('稳部落数据目录必须为绝对路径')
  const service = new WorkbenchService(dataDir, undefined, (id, prompt, signal) => diagnoseWithDsh({
    agents: ctx.get('agents'),
    agentDefaultModel: ctx.get('agentDefaultModel'),
  }, prompt, join(dataDir, 'diagnostics', id), signal))
  ctx.effect(() => {
    const unregister = ctx.webServer.register({
      kind: 'prefix',
      path: prefix,
      auth: 'required',
      handler: createRoute(service, ctx.connection),
    })
    void service.start().catch(() => undefined)
    return async () => {
      unregister()
      await service.dispose()
    }
  })
}
