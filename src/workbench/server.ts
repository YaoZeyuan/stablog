import { mkdir, readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createWeiboAuth } from './auth.js'
import { hasPdfBrowser } from './system-browser.js'
import { createArchivePreview } from './archive-preview.js'
import { createArchivePages } from './archive-pages.js'
import { locateArchivePage, searchArchive } from './archive-search.js'
import { countArchiveExport, exportArchive, importArchive } from './archive-transfer.js'
import { openArtifact, openTaskFolder, sendArtifact, sendAllArtifacts } from './artifact-download.js'
import { createCache } from './cache.js'
import { createDiagnostics } from './diagnostics.js'
import { openDiagnosticFile, responseFilename } from './diagnostic-file.js'
import { requestDiagnosis } from './diagnosis-ipc.js'
import { dailyReport, rangeReport } from './range-scan.js'
import { renderHtml } from './html.js'
import { createJobs, DEFAULT_REQUEST_INTERVAL_MS } from './jobs.js'
import { resolveWeiboTargets } from './weibo-targets.js'
import { createVersionCheck } from './version-check.js'
import { pruneLogs } from './log-retention.js'

const require = createRequire(import.meta.url)
const directory = fileURLToPath(new URL('../', import.meta.url))
const web = new URL('./web/', import.meta.url)
const assetTypes = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/archive-pager.js', ['archive-pager.js', 'text/javascript; charset=utf-8']],
  ['/archive-pager.css', ['archive-pager.css', 'text/css; charset=utf-8']],
  ['/log-events.js', ['log-events.js', 'text/javascript; charset=utf-8']],
  ['/image-viewer.js', ['image-viewer.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
])

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(JSON.stringify(value))
}

async function readJson(request: IncomingMessage, limit = 128 * 1024) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, '文件超过允许大小')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    throw new HttpError(400, 'JSON 格式无效')
  }
}

function integer(input: unknown, fallback: number, min: number, max: number) {
  if (input === null || input === undefined) return fallback
  const value = Number(input)
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new HttpError(400, '数值超出允许范围')
  return value
}

function hasSession(request: IncomingMessage, expected: string) {
  const actual = request.headers['x-stablog-session']
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual)
    && timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

function dataLease(dataDir: string) {
  const BetterSqlite = require('better-sqlite3')
  const lock = new BetterSqlite(join(dataDir, 'workbench.lock.sqlite'), { timeout: 0 })
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;')
    return lock
  } catch {
    lock.close()
    throw new Error('另一个稳部落工作台已打开同一个数据目录')
  }
}

type DevOptions = {
  readWebAsset(file: string): Promise<string>
  ready(): { loadMs: number; initMs: number; durationMs: number }
}

// 部分 Windows 主机的动态端口范围包含 6665～6669 等浏览器保留端口。
// 即使 listen 成功，Chromium 与 fetch 也会拒绝连接。见 https://fetch.spec.whatwg.org/#port-blocking
const reservedPorts = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])

export async function listenForWorkbench(server: ReturnType<typeof createServer>) {
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    const address = server.address()
    if (address && typeof address !== 'string' && address.port >= 1024 && !reservedPorts.has(address.port)) {
      return address.port
    }
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  throw new Error('无法分配可供浏览器访问的本机端口')
}

export async function startWorkbench(dataDir: string, session: string, authFactory = createWeiboAuth,
  requestIntervalMs = DEFAULT_REQUEST_INTERVAL_MS, dev?: DevOptions, distribution: 'dsh' | 'electron' = 'dsh') {
  if (!isAbsolute(dataDir) || !/^[a-f0-9]{64}$/.test(session)) throw new Error('启动参数无效')
  process.env.STABLOG_DSH_DATA_DIR = dataDir
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const lease = dataLease(dataDir)
  const knex = require('../library/knex.js').default as typeof import('../library/knex.js').default
  const diagnostics = createDiagnostics(dataDir)
  const { version } = diagnostics.environment
  // DSH Desktop 也使用 Electron。按启动入口区分，桌面安装包由主进程检查更新。
  const desktop = distribution === 'electron'
  const updates = desktop ? undefined : createVersionCheck(dataDir, version)
  const pageviews = dev ? undefined : true
  const frameSources = dev ? "'self'" : `'self' https://stablog.yaozeyuan.online/${distribution}-analytics.html`
  diagnostics.record('service', { event: 'service_started', distribution, ...diagnostics.environment })
  const auth = authFactory({ dataDir, onError: error => diagnostics.record('service', { event: 'auth_failed', error }) })
  try {
    const config = require('../config/path.js').default
    const archiveDatabase = require('../config/database.js').default.uri
    const cache = createCache(dataDir, config, error => diagnostics.record('service', { event: 'cache_size_failed', error }))
    const cachePath = await cache.prepare()
    await mkdir(config.outputPath, { recursive: true })
    const preview = createArchivePreview(config.resourcePath, config.imgCachePath, session)
    const archivePages = createArchivePages(knex, preview)
    const Fetcher = require('../command/fetch/customer.js').default as typeof import('../command/fetch/customer.js').default
    const logger = require('../library/logger.js').default as typeof import('../library/logger.js').default
    const accounts = require('../model/mblog_user.js').default as typeof import('../model/mblog_user.js').default
    const jobs = await createJobs({
      knex, auth, dataDir, runtimeDirectory: directory, requestIntervalMs,
      avatarUrl: preview.jobAvatar,
      beforeStart: () => pruneLogs(dataDir),
      renderHtml: options => logger.forJob(
        (level, message) => diagnostics.record(options.jobId, { event: 'html_log', level, message }),
        () => renderHtml(options),
      ),
      onEvent(id, event) {
        diagnostics.record(id, event)
        if (['job_complete', 'needs_rescan', 'job_stopped'].includes(event.event)
          || event.event === 'job_status' && event.status !== 'paused' && event.status !== 'interrupted') cache.refresh()
      },
      createFetcher: id => new Fetcher((url, init) => auth.request(url, init), diagnostics.traceRequest(id)),
      schemaSql: await readFile(join(directory, 'command/init.sql'), 'utf8'),
    })

    const initialLoginCheck = auth.check().catch(error => diagnostics.record('service', { event: 'auth_failed', error }))

    const server = createServer(async (request, response) => {
      try {
        if (request.headers.host !== `127.0.0.1:${port}`) throw new HttpError(403, '请求来源无效')
        const url = new URL(request.url || '/', 'http://127.0.0.1')
        const path = url.pathname
        const method = request.method
        if (method === 'GET' && assetTypes.has(path)) {
          const [file, type] = assetTypes.get(path)
          const asset = dev && (file.endsWith('.js') || file === 'archive-pager.css')
            ? await dev.readWebAsset(file) : await readFile(new URL(file, web))
          response.writeHead(200, {
            'Content-Type': type,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': `default-src 'self'; script-src 'self'; frame-src ${frameSources}; style-src 'self'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'`,
          })
          return response.end(asset)
        }
        const servePreview = () => preview.serve(path, request, response)
        if (await (path.startsWith('/archive-images/') ? cache.use(servePreview) : servePreview())) return
        if (!hasSession(request, session) || request.headers['sec-fetch-site'] === 'cross-site') {
          throw new HttpError(403, desktop ? '请重新打开稳部落' : '请通过 DSH 打开稳部落')
        }
        if (method === 'GET' && path === '/api/state') {
          const params = url.searchParams
          const result = params.has('jobPage') || params.has('jobFilter') || params.has('focusJob')
            ? await jobs.page(integer(params.get('jobPage'), 1, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
              params.get('jobFilter') ?? 'all', params.get('focusJob') ?? undefined)
            : { jobs: await jobs.list() }
          const watch = params.get('preview')
          const changes = watch ? await archivePages.refresh(watch, result.jobs).catch(error => {
            diagnostics.record('service', { event: 'archive_preview_failed', error })
          }) : undefined
          return json(response, { auth: auth.status(), ...result, preview: changes, requestIntervalMs, version, distribution, pageviews, cachePath, ...cache.usage })
        }
        if (method === 'POST' && path === '/api/cache/open') {
          if (url.search || request.headers['transfer-encoding'] || Number(request.headers['content-length'])) {
            throw new HttpError(400, '打开数据目录不接受参数')
          }
          await cache.open()
          return json(response, { opened: true })
        }
        if (method === 'POST' && path === '/api/cache/clear') {
          const body = await readJson(request, 256)
          if (url.search || body?.confirmed !== true || Object.keys(body).some(key => !['confirmed', 'includeBooks'].includes(key))
            || ('includeBooks' in body && typeof body.includeBooks !== 'boolean')) {
            throw new HttpError(400, '请确认清空缓存和日志')
          }
          const usage = await cache.clear(jobs.hasActiveJobs, body.includeBooks === true, jobs.forgetArtifacts)
          diagnostics.clearEvidence()
          return json(response, usage)
        }
        if (method === 'GET' && path === '/api/pdf/browser') {
          return json(response, { available: await hasPdfBrowser() })
        }
        if (method === 'GET' && path === '/api/version') {
          if (!updates) return json(response, { current: version, distribution, homepageUrl: 'https://stablog.yaozeyuan.online/desktop.html' })
          try {
            return json(response, await updates.check(url.searchParams.get('refresh') === '1'))
          } catch (error) {
            diagnostics.record('service', { event: 'version_check_failed', error })
            return json(response, { error: '暂时无法获取版本信息，请稍后重试。' }, 502)
          }
        }
        if (updates && method === 'POST' && path === '/api/version/dismiss') {
          const body = await readJson(request, 256)
          if (!await updates.dismiss(body?.version)) throw new HttpError(400, '更新提示已失效')
          return json(response, { dismissed: true })
        }
        if (method === 'POST' && path === '/api/login') return json(response, await auth.startLogin())
        if (method === 'POST' && path === '/api/login/check') return json(response, await auth.check())
        if (method === 'POST' && path === '/api/logout') return json(response, await auth.logout())

        if (method === 'POST' && path === '/api/jobs') {
          const task = await resolveWeiboTargets(await readJson(request), auth)
          return json(response, await cache.use(() => jobs.create(task)), 201)
        }
        const daily = /^\/api\/jobs\/([a-f0-9-]{36})\/daily\/(\d{1,25})$/.exec(path)
        if (method === 'GET' && daily) {
          const years = url.searchParams.getAll('year')
          const months = url.searchParams.getAll('month')
          if (years.length + months.length !== 1 || (years.length ? years[0].length !== 4 : months[0].length !== 7)) {
            throw new HttpError(400, '请指定一个年份（YYYY）或月份（YYYY-MM）')
          }
          return json(response, await dailyReport(knex, daily[1], daily[2], years[0] ?? months[0]))
        }
        const ranges = /^\/api\/jobs\/([a-f0-9-]{36})\/ranges\/(\d{1,25})(?:\/(\d+)\/retry)?$/.exec(path)
        if (method === 'GET' && ranges && !ranges[3]) {
          return json(response, await rangeReport(knex, ranges[1], ranges[2]))
        }
        if (method === 'POST' && ranges?.[3]) {
          const rangeId = integer(ranges[3], 0, 1, Number.MAX_SAFE_INTEGER)
          return json(response, await cache.use(() => jobs.retryRange(ranges[1], ranges[2], rangeId)), 201)
        }
        const job = /^\/api\/jobs\/([a-zA-Z0-9_-]{1,100})\/(resume|pause|retry-details|delete)$/.exec(path)
        if (method === 'POST' && job?.[2] === 'delete') return json(response, await jobs.remove(job[1]))
        if (method === 'POST' && job?.[2] === 'retry-details') {
          return json(response, await cache.use(() => jobs.retryDetails(job[1])), 201)
        }
        if (method === 'POST' && job) {
          return json(response, await (job[2] === 'resume' ? cache.use(() => jobs.resume(job[1])) : jobs.pause(job[1])))
        }
        const artifact = /^\/api\/artifacts\/([a-zA-Z0-9_-]{1,100})\/([a-zA-Z0-9_-]{1,100})(\/open|\/folder)?$/.exec(path)
        if (method === 'POST' && artifact && artifact[3] === (artifact[2] === 'all' ? '/folder' : '/open')) {
          if (url.search || request.headers['transfer-encoding'] || Number(request.headers['content-length'])) {
            throw new HttpError(400, '打开电子书不接受参数')
          }
          await cache.use(async () => {
            if (artifact[2] === 'all') {
              const files = await jobs.listArtifacts(artifact[1])
              return openTaskFolder(config.htmlOutputPath, artifact[1], files[0])
            }
            const file = await jobs.getArtifact(artifact[1], artifact[2])
            await openArtifact(config.htmlOutputPath, artifact[1], file)
          })
          return json(response, { opened: true })
        }
        if (method === 'GET' && artifact && !artifact[3]) return await cache.use(async () => {
          if (artifact[2] === 'all') {
            const files = await jobs.listArtifacts(artifact[1])
            return await sendAllArtifacts(response, config.htmlOutputPath, artifact[1], files)
          }
          const result = await jobs.getArtifact(artifact[1], artifact[2])
          return await sendArtifact(response, config.htmlOutputPath, artifact[1], result)
        })

        if (method === 'GET' && path === '/api/archives') return json(response, { users: await accounts.asyncGetUserList() })
        if (method === 'POST' && path === '/api/archives/import') {
          const result = await importArchive(archiveDatabase, request)
          diagnostics.record('service', { event: 'archive_imported', ...result })
          return json(response, result)
        }
        const download = /^\/api\/archives\/(\d{1,25})\/export(-count)?$/.exec(path)
        if (method === 'GET' && download) {
          if (download[2]) return json(response, await countArchiveExport(knex, download[1], url.searchParams))
          return await exportArchive(archiveDatabase, download[1], url.searchParams, response,
            event => diagnostics.record('service', event))
        }
        if (method === 'GET' && path === '/api/log') {
          const id = url.searchParams.get('jobId') || undefined
          if (id && !/^(?:service|[a-f0-9-]{36})$/.test(id)) throw new HttpError(400, '无效的任务编号')
          return json(response, { ...await diagnostics.logs(id), dshConnected: !desktop && Boolean(process.send && process.connected) })
        }
        const raw = /^\/api\/diagnostics\/(service|[a-f0-9-]{36})\/responses\/([^/]+)$/.exec(path)
        if (method === 'GET' && raw && responseFilename.test(raw[2])) {
          const { file, stat } = await openDiagnosticFile(join(dataDir, 'diagnostics', raw[1]), raw[2])
            .catch(() => { throw new HttpError(404, '没有找到这次请求的返回原文') })
          try {
            response.writeHead(200, {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Length': stat.size,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': "default-src 'none'; sandbox",
            })
            return await pipeline(file.createReadStream({ autoClose: false }), response)
          } finally {
            await file.close()
          }
        }
        if (method === 'POST' && path === '/api/developer') {
          const enabled = (await readJson(request))?.enabled
          if (typeof enabled !== 'boolean') throw new HttpError(400, '开发者开关必须为布尔值')
          diagnostics.setDeveloper(enabled)
          return json(response, { enabled })
        }
        const diagnosis = /^\/api\/diagnostics\/(service|[a-f0-9-]{36})\/(report|analyze)$/.exec(path)
        if (method === 'POST' && diagnosis) {
          if (desktop && diagnosis[2] === 'analyze') throw new HttpError(403, '桌面版请复制排障信息')
          if (!diagnostics.enabled) throw new HttpError(403, '请先开启开发者模式')
          return await cache.use(async () => {
            const id = diagnosis[1]
            const job = id === 'service' ? undefined : await jobs.inspect(id)
            const report = await diagnostics.report(id, job, auth.status())
            if (diagnosis[2] === 'report') return json(response, report)
            return json(response, { text: await diagnostics.analyze(id, report.prompt, requestDiagnosis) })
          })
        }
        const archive = /^\/api\/archives\/(\d{1,25})(\/preview|\/search)?$/.exec(path)
        if (archive && method === 'GET') {
          const order = url.searchParams.get('order') ?? 'asc'
          if (order !== 'asc' && order !== 'desc') throw new HttpError(400, '排序方式应为 asc 或 desc')
          const uid = archive[1]
          if (archive[2] === '/search') {
            const query = url.searchParams.get('q')?.trim()
            if (!query || query.length > 128) throw new HttpError(400, '请输入 1 至 128 个字符的关键词')
            const controller = new AbortController()
            response.once('close', () => controller.abort())
            const results = await searchArchive(knex, uid, query, order, controller.signal)
            if (controller.signal.aborted) return
            return json(response, { results })
          }
          if (archive[2] && url.searchParams.has('ids')) {
            const ids = url.searchParams.get('ids').split(',')
            if (ids.length > 20 || ids.some(id => !/^\d{1,25}$/.test(id))) {
              throw new HttpError(400, '请提供 1 至 20 个微博 ID')
            }
            const records = await knex('total_mblog').where('account_uid', uid).whereIn('id', ids).pluck('raw_json')
            return json(response, { html: preview.render(records.map(value => JSON.parse(value))), total: records.length })
          }
          const params = url.searchParams
          const pageSize = integer(params.get('pageSize') ?? params.get('limit'), archive[2] ? 20 : 30, 1, 100)
          const anchor = url.searchParams.get('anchor')
          if (anchor !== null && !/^\d{1,25}$/.test(anchor)) throw new HttpError(400, '微博 ID 无效')
          const { rows, total, offset } = await knex.transaction(async trx => {
            const filter = trx('total_mblog').where('account_uid', uid)
            const total = Number((await filter.clone().count({ total: '*' }).first())?.total ?? 0)
            // 在同一个快照里确定目标页和边界。删除、重抓后原页码可能已经不存在。
            const page = Math.min(integer(params.get('page'), 1, 1, Number.MAX_SAFE_INTEGER), Math.max(1, Math.ceil(total / pageSize)))
            const offset = anchor ? await locateArchivePage(trx, uid, anchor, order, pageSize)
              : params.has('page') ? (page - 1) * pageSize : integer(params.get('offset'), 0, 0, 10000000)
            if (offset === undefined) throw new HttpError(404, '该微博已不在当前档案中，请重新搜索')
            const rows = await filter.select('raw_json').orderBy('post_publish_at', order).orderBy('id', order).limit(pageSize).offset(offset)
            return { rows, total, offset }
          })
          const posts = rows.map(row => JSON.parse(row.raw_json))
          if (!archive[2]) return json(response, { posts, total })
          const result = await archivePages.render(uid, posts)
          return json(response, { ...result, total, offset, page: Math.floor(offset / pageSize) + 1, pageSize })
        }
        throw new HttpError(404, '稳部落接口不存在')
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 403)) {
          diagnostics.record('service', { event: 'http_error', method: request.method, url: request.url, error })
        }
        if (response.headersSent) return response.destroy()
        const known = error instanceof Error && 'status' in error && Number.isInteger(error.status)
        const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
        return json(response, { error: known ? error.message : missing ? '导出文件不存在' : '稳部落操作失败' },
          known ? Number(error.status) : missing ? 404 : 500)
      }
    })
    const port = await listenForWorkbench(server)
    if (dev) diagnostics.record('service', { event: 'dev_ready', ...dev.ready() })
    cache.refresh()
    let closing: Promise<void>
    return {
      port,
      close() {
        closing ??= (async () => {
          diagnostics.dispose()
          const closed = new Promise<void>(resolve => server.close(() => resolve()))
          await Promise.allSettled([jobs.shutdown(), auth.dispose(), initialLoginCheck, closed, cache.dispose()])
          await knex.destroy()
          lease.close()
        })()
        return closing
      },
    }
  } catch (error) {
    diagnostics.record('service', { event: 'startup_error', error })
    await Promise.allSettled([auth.dispose(), knex.destroy()])
    lease.close()
    throw error
  }
}

if (process.send && process.env.STABLOG_WORKBENCH_SESSION) {
  let stopping = false
  const workbench = startWorkbench(process.env.STABLOG_DSH_DATA_DIR, process.env.STABLOG_WORKBENCH_SESSION,
    undefined, undefined, undefined, process.env.STABLOG_DISTRIBUTION === 'electron' ? 'electron' : 'dsh')
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    const service = await workbench.catch(() => undefined)
    await service?.close()
    process.exit()
  }
  process.once('disconnect', shutdown)
  process.once('SIGTERM', shutdown)
  process.on('message', (message: { type?: string }) => { if (message?.type === 'shutdown') void shutdown() })
  void workbench.then(({ port }) => {
    if (process.connected && !stopping) process.send({ type: 'ready', port })
  }, error => {
    console.error(error)
    const message = error instanceof Error && error.message.startsWith('另一个稳部落')
      ? error.message : '稳部落运行环境或数据目录初始化失败'
    if (process.connected) process.send({ type: 'startup-error', message }, () => process.exit(1))
    else process.exit(1)
  })
}
