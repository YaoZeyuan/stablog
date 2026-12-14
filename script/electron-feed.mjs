import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pluginDownloadUrl } from './github-release.mjs'

// VitePress 以 ESM 打包配置，交给 Node 加载桌面应用共用的 CommonJS 模块。
const { desktopRelease, targets } = createRequire(import.meta.url)('../packages/electron/platform.cjs')

export function siteRelease(file) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  const { version, publishedAt, changes } = manifest
  const downloads = {}
  for (const target of targets) {
    downloads[target.id] = desktopRelease(manifest, target)?.downloadUrl ?? null
  }
  downloads.dsh = pluginDownloadUrl(version, manifest.downloads?.dsh)
  return { version, publishedAt, changes, downloads }
}
