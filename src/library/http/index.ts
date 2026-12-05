import type { AxiosRequestConfig } from 'axios'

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
    const isWeiboCdn = /(^|\.)(sinaimg|sinajs)\.cn$/i.test(url.hostname)
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: isWeiboCdn ? { Referer: 'https://weibo.com/' } : undefined,
    })
    if (!response.ok) throw new Error(`图片下载失败（HTTP ${response.status}）`)
    const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (contentType && !contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
      throw new Error('图片地址返回了其他类型的内容')
    }
    const content = Buffer.from(await response.arrayBuffer())
    if (!content.length) throw new Error('图片内容为空')
    return content
  }
}

export default Http
