import { createReadStream, realpathSync } from 'node:fs'
import { mkdir, open, readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createWeiboAuth, isWeiboEndpoint } from './auth.js'
import { createArchivePreview } from './archive-preview.js'
import { renderHtml } from './html.js'
import { createJobs } from './jobs.js'
import { resolveWeiboTargets } from './weibo-targets.js'

const require = createRequire(import.meta.url)
const directory = fileURLToPath(new URL('../', import.meta.url))
const web = new URL('./web/', import.meta.url)
const assetTypes = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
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

async function sendFile(response: ServerResponse, dataDir: string, file: string, filename: string, type: string) {
  const root = realpathSync(dataDir)
  const resolved = realpathSync(file)
  const inside = relative(root, resolved)
  if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep)) throw new HttpError(404, '导出文件不存在')
  const metadata = await stat(resolved)
  if (!metadata.isFile()) throw new HttpError(404, '导出文件不存在')
  response.writeHead(200, {
    'Content-Type': type,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()]/g, char => '%' + char.charCodeAt(0).toString(16))}`,
    'Content-Length': metadata.size,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  await pipeline(createReadStream(resolved), response)
}

async function logTail(filename: string) {
  const handle = await open(filename, 'r').catch(() => undefined)
  if (!handle) return ''
  try {
    const { size } = await handle.stat()
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length)
    const result = buffer.subarray(0, bytesRead).toString('utf8')
    return size > buffer.length ? result.slice(result.indexOf('\n') + 1) : result
  } finally {
    await handle.close()
  }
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

export async function startWorkbench(dataDir: string, session: string, authFactory = createWeiboAuth) {
  if (!isAbsolute(dataDir) || !/^[a-f0-9]{64}$/.test(session)) throw new Error('启动参数无效')
  process.env.STABLOG_DSH_DATA_DIR = dataDir
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const lease = dataLease(dataDir)
  const knex = require('../library/knex.js').default as typeof import('../library/knex.js').default
  const auth = authFactory({ dataDir })
  try {
    const config = require('../config/path.js').default
    await Promise.all(config.allPathList.map((path: string) => mkdir(path, { recursive: true })))
    const preview = createArchivePreview(config.resourcePath, config.imgCachePath, session)
    const http = require('../library/http/index.js').default as typeof import('../library/http/index.js').default
    const Fetcher = require('../command/fetch/customer.js').default as typeof import('../command/fetch/customer.js').default
    const accounts = require('../model/mblog_user.js').default as typeof import('../model/mblog_user.js').default
    const jobs = await createJobs({
      knex, auth, renderHtml, runtimeDirectory: directory,
      createFetcher: (st: string) => {
        const fetcher = new Fetcher()
        fetcher.requestConfig.st = st
        return fetcher
      },
      schemaSql: await readFile(join(directory, 'command/init.sql'), 'utf8'),
    })
    http.setWorkbenchTransport(async (input, options) => {
      const url = new URL(input)
      for (const [name, value] of Object.entries(options.params ?? {})) {
        if (value !== null && value !== undefined) url.searchParams.set(name, String(value))
      }
      const headers = new Headers()
      for (const [name, value] of Object.entries(options.headers ?? {})) {
        if ((typeof value === 'string' || typeof value === 'number') && name.toLowerCase() !== 'cookie') headers.set(name, String(value))
      }
      const timeout = AbortSignal.timeout(20000)
      const signal = options.signal instanceof AbortSignal ? AbortSignal.any([options.signal, timeout]) : timeout
      const result = isWeiboEndpoint(url) ? await auth.request(url, { headers, signal })
        : await fetch(url, { redirect: 'error', signal })
      if (!result.ok) throw new HttpError(result.status, '无法读取微博响应')
      if (options.responseType === 'text') return result.text()
      const content = await result.text()
      try { return JSON.parse(content) } catch { return content }
    })

    let recovery = auth.check().then(() => jobs.recover()).catch(() => undefined)
    function recover() {
      recovery = recovery.then(() => jobs.recover()).catch(() => undefined)
      return recovery
    }

    const server = createServer(async (request, response) => {
      try {
        if (request.headers.host !== `127.0.0.1:${port}`) throw new HttpError(403, '请求来源无效')
        const url = new URL(request.url || '/', 'http://127.0.0.1')
        const path = url.pathname
        const method = request.method
        if (method === 'GET' && assetTypes.has(path)) {
          const [file, type] = assetTypes.get(path)
          response.writeHead(200, {
            'Content-Type': type,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'",
          })
          return response.end(await readFile(new URL(file, web)))
        }
        if (await preview.serve(path, request, response)) return
        if (!hasSession(request, session) || request.headers['sec-fetch-site'] === 'cross-site') {
          throw new HttpError(403, '请通过 DSH 打开稳部落')
        }
        if (method === 'GET' && path === '/api/state') {
          if (auth.status().state === 'authenticated') await recover()
          return json(response, { auth: auth.status(), jobs: await jobs.list() })
        }
        if (method === 'POST' && path === '/api/login') return json(response, await auth.startLogin())
        if (method === 'POST' && path === '/api/login/check') {
          const state = await auth.check()
          if (state.state === 'authenticated') await recover()
          return json(response, state)
        }
        if (method === 'POST' && path === '/api/logout') return json(response, await auth.logout())

        if (method === 'POST' && path === '/api/jobs') {
          const task = await resolveWeiboTargets(await readJson(request), auth)
          return json(response, await jobs.create(task), 201)
        }
        const job = /^\/api\/jobs\/([a-zA-Z0-9_-]{1,100})\/(resume|pause)$/.exec(path)
        if (method === 'POST' && job) return json(response, await (job[2] === 'resume' ? jobs.resume(job[1]) : jobs.pause(job[1])))
        const artifact = /^\/api\/artifacts\/([a-zA-Z0-9_-]{1,100})\/([a-zA-Z0-9_-]{1,100})$/.exec(path)
        if (method === 'GET' && artifact) {
          const result = await jobs.getArtifact(artifact[1], artifact[2])
          if (!result) throw new HttpError(404, '导出文件不存在')
          return await sendFile(response, config.htmlOutputPath, result.archivePath, result.filename, 'application/zip')
        }

        if (method === 'GET' && path === '/api/archives') return json(response, { users: await accounts.asyncGetUserList() })
        if (method === 'GET' && path === '/api/log') return json(response, { text: await logTail(config.runtimeLogUri) })
        const archive = /^\/api\/archives\/(\d{1,24})(\/preview)?$/.exec(path)
        if (archive && method === 'GET') {
          const limit = integer(url.searchParams.get('limit'), 30, 1, 100)
          const offset = integer(url.searchParams.get('offset'), 0, 0, 10000000)
          const filter = knex('total_mblog').where('author_uid', archive[1])
          const total = await filter.clone().count({ total: '*' }).first()
          const rows = await filter.clone().select('raw_json').orderBy('post_publish_at', 'desc').orderBy('id', 'desc').limit(limit).offset(offset)
          const posts = rows.map(row => JSON.parse(row.raw_json))
          const count = Number(total?.total ?? 0)
          return json(response, archive[2] ? { html: preview.render(posts), total: count } : { posts, total: count })
        }
        throw new HttpError(404, '稳部落接口不存在')
      } catch (error) {
        if (response.headersSent) return response.destroy()
        const known = error instanceof Error && 'status' in error && Number.isInteger(error.status)
        const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
        return json(response, { error: known ? error.message : missing ? '导出文件不存在' : '稳部落操作失败' },
          known ? Number(error.status) : missing ? 404 : 500)
      }
    })
    let port = 0
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('无法启动稳部落监听端口')
    port = address.port
    let closing: Promise<void>
    return {
      port,
      close() {
        closing ??= (async () => {
          const closed = new Promise<void>(resolve => server.close(() => resolve()))
          await Promise.allSettled([jobs.shutdown(), auth.dispose(), recovery, closed])
          await knex.destroy()
          lease.close()
        })()
        return closing
      },
    }
  } catch (error) {
    await Promise.allSettled([auth.dispose(), knex.destroy()])
    lease.close()
    throw error
  }
}

if (process.send && process.env.STABLOG_WORKBENCH_SESSION) {
  let stopping = false
  const workbench = startWorkbench(process.env.STABLOG_DSH_DATA_DIR, process.env.STABLOG_WORKBENCH_SESSION)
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
    const message = error instanceof Error && error.message.startsWith('另一个稳部落')
      ? error.message : '稳部落运行环境或数据目录初始化失败'
    if (process.connected) process.send({ type: 'startup-error', message }, () => process.exit(1))
    else process.exit(1)
  })
}
