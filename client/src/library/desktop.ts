export type DesktopResult<T> =
  | { ok: true; value: T }
  | {
      ok: false
      error: {
        name: 'ApplicationError'
        code: string
        message: string
        serviceLevel: 'S0' | 'S1' | 'S2' | 'S3'
        stage: string
        retryable: boolean
        stack?: string
        details?: Record<string, unknown>
        cause?: {
          name: string
          message: string
          code?: string
          stack?: string
        }
      }
    }

type DesktopBridge = {
  invoke<T>(channel: string, payload?: unknown, metadata?: { traceId?: string }): Promise<DesktopResult<T>>
  log(entry: Record<string, unknown>): void
}

export type WeiboLoginStatus = {
  isLogin: boolean
  uid: string
}

export type WeiboUserSummary = {
  screen_name: string
  statuses_count: number
  total_page_count: number
  followers_count: number
}

declare global {
  interface Window {
    stablog: DesktopBridge
  }
}

function createTraceId(channel: string): string {
  const random = Math.random().toString(36).slice(2, 8)
  return `${channel}-${Date.now()}-${random}`
}

const READ_CACHE_TTL_MS = 1_000
const throttledReadChannels = new Set(['get-path-config', 'get-file-content'])
const readCache = new Map<string, { expiresAt: number; promise: Promise<unknown> }>()

export async function invokeDesktop<T>(channel: string, payload?: unknown): Promise<T> {
  if (channel === 'write-file-content') invalidateFileContentCache(payload)
  if (throttledReadChannels.has(channel) === false) return invokeDesktopUncached<T>(channel, payload)

  const cacheKey = `${channel}:${stablePayloadKey(payload)}`
  const cached = readCache.get(cacheKey)
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.promise as Promise<T>
  const promise = invokeDesktopUncached<T>(channel, payload)
  readCache.set(cacheKey, { expiresAt: Date.now() + READ_CACHE_TTL_MS, promise })
  promise.catch(() => {
    if (readCache.get(cacheKey)?.promise === promise) readCache.delete(cacheKey)
  })
  return promise
}

async function invokeDesktopUncached<T>(channel: string, payload?: unknown): Promise<T> {
  if (window.stablog === undefined) {
    throw new Error('桌面桥接不可用，请通过 Electron 启动稳部落')
  }
  const traceId = createTraceId(channel)
  const startedAt = Date.now()
  window.stablog.log({
    traceId,
    eventCode: 'frontend.operation.start',
    stage: 'ipc',
    status: 'start',
    level: 'debug',
    message: `前端IPC请求开始：${channel}`,
    details: { channel, payload },
  })
  let result: DesktopResult<T>
  try {
    result = await window.stablog.invoke<T>(channel, payload, { traceId })
  } catch (error) {
    window.stablog.log({
      traceId,
      eventCode: 'frontend.operation.failure',
      stage: 'ipc',
      status: 'failure',
      level: 'error',
      durationMs: Date.now() - startedAt,
      message: `前端IPC传输失败：${channel}`,
      details: { channel, errorType: error instanceof Error ? error.name : typeof error },
    })
    throw error
  }
  if (result.ok) {
    window.stablog.log({
      traceId,
      eventCode: 'frontend.operation.success',
      stage: 'ipc',
      status: 'success',
      level: 'debug',
      durationMs: Date.now() - startedAt,
      message: `前端IPC请求完成：${channel}`,
      details: { channel, result: summarizeResult(result.value) },
    })
    return result.value
  }
  window.stablog.log({
    traceId,
    eventCode: 'frontend.operation.failure',
    stage: 'ipc',
    status: 'failure',
    level: 'error',
    durationMs: Date.now() - startedAt,
    message: `前端IPC请求失败：${channel}`,
    details: {
      channel,
      errorCode: result.error.code,
      errorMessage: result.error.message,
      errorStage: result.error.stage,
      retryable: result.error.retryable,
    },
  })
  const error = new Error(result.error.message) as Error & {
    code?: string
    serviceLevel?: string
    stage?: string
    retryable?: boolean
  }
  error.code = result.error.code
  error.serviceLevel = result.error.serviceLevel
  error.stage = result.error.stage
  error.retryable = result.error.retryable
  throw error
}

function stablePayloadKey(payload: unknown): string {
  if (payload === undefined) return ''
  try {
    return JSON.stringify(payload, Object.keys(payload as object).sort())
  } catch {
    return String(payload)
  }
}

function invalidateFileContentCache(payload: unknown): void {
  if (payload === null || typeof payload !== 'object') return
  const uri = (payload as { uri?: unknown }).uri
  if (typeof uri !== 'string') return
  readCache.delete(`get-file-content:${stablePayloadKey({ uri })}`)
}

function summarizeResult(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) return { type: 'array', count: value.length }
  if (value === null) return { type: 'null' }
  if (typeof value === 'object') return { type: 'object', keys: Object.keys(value as object).slice(0, 20) }
  return { type: typeof value }
}
