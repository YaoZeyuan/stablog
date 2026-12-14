import { inject, pageview } from '@vercel/analytics'

const paths = new Map([
  ['config', '/dsh/config'],
  ['jobs', '/dsh/jobs'],
  ['archives', '/dsh/archives'],
  ['logs', '/dsh/logs'],
])

// 父页面必须使用 referrerpolicy="no-referrer"，避免 SDK 读取本机地址。
if (location.href === 'https://stablog.yaozeyuan.online/dsh-analytics.html' &&
    window.parent !== window && !document.referrer) {
  let lastPath: string | undefined
  window.addEventListener('message', ({ source, origin, data }) => {
    const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin)?.[1]
    if (source !== window.parent || !port || Number(port) > 65535) return
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2 ||
        !Object.hasOwn(data, 'type') || data.type !== 'stablog:pageview' ||
        !Object.hasOwn(data, 'view') || typeof data.view !== 'string') return

    const path = paths.get(data.view)
    if (!path || path === lastPath) return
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
