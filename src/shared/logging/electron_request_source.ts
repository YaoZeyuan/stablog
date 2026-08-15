export type ElectronRequestSource = 'weibo_page' | 'app_renderer' | 'main_process_or_unknown'

export function classifyElectronRequestSource(
  webContentsId: number | undefined,
  url: string,
  mainWebContentsId: number | undefined,
  renderWebContentsId: number | undefined,
): ElectronRequestSource {
  if (webContentsId === mainWebContentsId) return 'app_renderer'
  // webview guests have their own webContents id and are not necessarily the
  // hidden render window itself. Any non-main renderer hitting Weibo is page traffic.
  if (webContentsId !== undefined && webContentsId !== mainWebContentsId && isWeiboUrl(url)) return 'weibo_page'
  return 'main_process_or_unknown'
}

export function electronRequestSourceLabel(source: ElectronRequestSource): string {
  if (source === 'weibo_page') return '微博页面自身请求'
  if (source === 'app_renderer') return '应用前端请求'
  return '主进程或未知来源请求'
}

function isWeiboUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase()
    return hostname === 'weibo.com' || hostname.endsWith('.weibo.com')
      || hostname === 'weibo.cn' || hostname.endsWith('.weibo.cn')
  } catch {
    return false
  }
}
