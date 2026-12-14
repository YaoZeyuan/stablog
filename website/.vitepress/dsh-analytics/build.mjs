import { buildSync } from 'esbuild'
import { fileURLToPath } from 'node:url'

// 独立打包，不加载会自动统计导航的 VitePress 主题。
function renderPage(env) {
  const { outputFiles } = buildSync({
    entryPoints: [fileURLToPath(new URL('./receiver.ts', import.meta.url))],
    bundle: true,
    write: false,
    minify: true,
    define: {
      'import.meta.env': JSON.stringify({
        VITE_VERCEL_OBSERVABILITY_BASEPATH: env.VITE_VERCEL_OBSERVABILITY_BASEPATH,
        VITE_VERCEL_OBSERVABILITY_CLIENT_CONFIG: env.VITE_VERCEL_OBSERVABILITY_CLIENT_CONFIG,
      }),
    },
  })
  return `<!doctype html>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>稳部落工作台浏览统计</title>
<script>${outputFiles[0].text}</script>`
}

export function dshAnalytics() {
  let html
  return {
    name: 'stablog-dsh-analytics',
    apply: 'build',
    configResolved({ build, isProduction, env }) {
      html = isProduction && !build.ssr ? renderPage(env) : undefined
    },
    generateBundle() {
      if (!html) return
      for (const fileName of ['dsh-analytics.html', 'electron-analytics.html']) {
        this.emitFile({ type: 'asset', fileName, source: html })
      }
    },
  }
}
