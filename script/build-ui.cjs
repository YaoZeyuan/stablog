const { join, basename } = require('node:path')
const { buildSync } = require('esbuild')

// 只打包浏览器需要的组件与样式，桌面版和 DSH 运行时无需安装 Arco。
module.exports = function buildUi() {
  const { outputFiles } = buildSync({
    entryPoints: [join(__dirname, '../src/workbench/web/archive-pager.tsx')],
    outdir: 'web', bundle: true, write: false, minify: true,
    platform: 'browser', target: 'es2022', format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  return Object.fromEntries(outputFiles.map(file => [basename(file.path), file.text]))
}

// 解压后用 file:// 直接打开，不依赖模块加载器或工作台服务。
module.exports.buildOfflineViewer = function buildOfflineViewer() {
  return buildSync({
    entryPoints: [join(__dirname, '../src/workbench/web/offline-viewer.ts')],
    bundle: true, write: false, minify: true, platform: 'browser', target: 'es2020', format: 'iife',
  }).outputFiles[0].text
}
