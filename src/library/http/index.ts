import { setTimeout as delay } from 'node:timers/promises'

export function isWeiboImageUrl(url: URL) {
  return ['https:', 'http:'].includes(url.protocol) && !url.port && !url.username && !url.password
    && /(^|\.)(sinaimg|sinajs)\.cn$/i.test(url.hostname)
}

const imageTimeoutMs = 10_000
const imageRetryDelayMs = 5_000
const imageMaxAttempts = 5 // 包含首次请求
const networkErrors = new Set([
  'ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ERR_STREAM_PREMATURE_CLOSE',
])

function transientFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('status' in error) return [500, 502, 503, 504].includes(Number(error.status))
  if ('code' in error && networkErrors.has(String(error.code))) return true
  if (error instanceof Error && error.name === 'TimeoutError') return true
  // Node fetch wraps socket errors from both the TLS handshake and body stream.
  if (error instanceof AggregateError) return error.errors.some(transientFailure)
  return 'cause' in error && transientFailure(error.cause)
}

class Http {
  static async downloadImg(url: URL, signal?: AbortSignal, onRetry?: (error: unknown, waitMs: number) => void): Promise<Buffer> {
    const restrictToWeibo = isWeiboImageUrl(url)
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted()
      const timeout = AbortSignal.timeout(imageTimeoutMs)
      const downloadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        return await Http.downloadOnce(url, downloadSignal, restrictToWeibo)
      } catch (error) {
        signal?.throwIfAborted()
        const reason = timeout.aborted ? timeout.reason : error
        if (!restrictToWeibo || attempt >= imageMaxAttempts || !transientFailure(reason)) throw reason
        onRetry?.(reason, imageRetryDelayMs)
        await delay(imageRetryDelayMs, undefined, { signal })
      }
    }
  }

  private static async downloadOnce(url: URL, downloadSignal: AbortSignal, restrictToWeibo: boolean) {
    let current = url
    for (let redirects = 0; redirects <= 20; redirects++) {
      const response = await fetch(current, {
        signal: downloadSignal,
        headers: isWeiboImageUrl(current) ? { Referer: 'https://weibo.com/' } : undefined,
        redirect: 'manual',
      })
      const location = response.headers.get('location')
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel()
        const target = URL.parse(location, current)
        if (!target || !['https:', 'http:'].includes(target.protocol) || target.username || target.password
          || (restrictToWeibo && !isWeiboImageUrl(target))) {
          throw new Error('图片地址重定向到了不支持的地址')
        }
        current = target
        continue
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw Object.assign(new Error(`图片下载失败（HTTP ${response.status}）`), { status: response.status })
      }
      const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (contentType && !contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
        await response.body?.cancel()
        throw new Error('图片地址返回了其他类型的内容')
      }
      const content = Buffer.from(await response.arrayBuffer())
      if (!content.length) throw new Error('图片内容为空')
      return content
    }
    throw new Error('图片地址重定向次数过多')
  }
}

export default Http
