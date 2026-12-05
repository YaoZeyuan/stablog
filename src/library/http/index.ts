import type { AxiosRequestConfig } from 'axios'

export function isWeiboImageUrl(url: URL) {
  return ['https:', 'http:'].includes(url.protocol) && !url.port && !url.username && !url.password
    && /(^|\.)(sinaimg|sinajs)\.cn$/i.test(url.hostname)
}

class Http {
  private static workbenchTransport?: (url: string, config: AxiosRequestConfig) => Promise<any>

  static setWorkbenchTransport(transport: (url: string, config: AxiosRequestConfig) => Promise<any>) {
    Http.workbenchTransport = transport
  }

  static async get(url: string, config: AxiosRequestConfig = {}) {
    if (!Http.workbenchTransport) throw new Error('稳部落网络服务尚未启动')
    return Http.workbenchTransport(url, config)
  }

  static async downloadImg(url: URL, signal?: AbortSignal): Promise<Buffer> {
    const timeout = AbortSignal.timeout(15000)
    const downloadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const restrictToWeibo = isWeiboImageUrl(url)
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
        throw new Error(`图片下载失败（HTTP ${response.status}）`)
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
