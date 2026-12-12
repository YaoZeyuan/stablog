import { inject } from '@vercel/analytics'
import { inBrowser } from 'vitepress'
import DefaultTheme from 'vitepress/theme-without-fonts'
import Layout from './Layout.vue'
import './jinkai.css'
import './style.css'

export default {
  extends: DefaultTheme,
  Layout,
  enhanceApp() {
    if (!inBrowser || !import.meta.env.PROD || location.hostname !== 'stablog.yaozeyuan.online') return
    // VitePress 使用自己的路由，通用 SDK 会自动跟踪浏览器的页面导航。
    inject({
      framework: 'vitepress',
      basePath: import.meta.env.VITE_VERCEL_OBSERVABILITY_BASEPATH,
    }, import.meta.env.VITE_VERCEL_OBSERVABILITY_CLIENT_CONFIG)
  },
}
