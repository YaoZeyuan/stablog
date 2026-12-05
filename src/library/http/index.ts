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

  static async downloadImg(url: string): Promise<Buffer> {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
    if (!response.ok) throw new Error(`图片下载失败（HTTP ${response.status}）`)
    return Buffer.from(await response.arrayBuffer())
  }
}

export default Http
