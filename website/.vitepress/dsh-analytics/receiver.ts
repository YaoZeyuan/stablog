import { inject, pageview } from '@vercel/analytics'

// 两个统计页共用同一份脚本。只从完整页面地址确定来源，不接收工作台传来的路径或宿主名。
const prefix = new Map([
  ['https://stablog.yaozeyuan.online/dsh-analytics.html', '/dsh'],
  ['https://stablog.yaozeyuan.online/electron-analytics.html', '/electron'],
]).get(location.href)
const paths = new Map([
  ['config', '/config'],
  ['jobs', '/jobs'],
  ['archives', '/archives'],
  ['logs', '/logs'],
])

// 父页面必须使用 referrerpolicy="no-referrer"，避免 SDK 读取本机地址。
if (prefix && window.parent !== window && !document.referrer) {
  let lastPath: string | undefined
  window.addEventListener('message', ({ source, origin, data }) => {
    const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin)?.[1]
    if (source !== window.parent || !port || Number(port) > 65535) return
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2 ||
        !Object.hasOwn(data, 'type') || data.type !== 'stablog:pageview' ||
        !Object.hasOwn(data, 'view') || typeof data.view !== 'string') return

    const suffix = paths.get(data.view)
    if (!suffix) return
    const path = prefix + suffix
    if (path === lastPath) return
    if (!lastPath) {
      inject({
        disableAutoTrack: true,
        framework: 'vitepress',
        basePath: import.meta.env.VITE_VERCEL_OBSERVABILITY_BASEPATH,
      }, import.meta.env.VITE_VERCEL_OBSERVABILITY_CLIENT_CONFIG)
    }
    pageview({ route: path, path })
    lastPath = path
  })
}
