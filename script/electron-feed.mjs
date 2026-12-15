import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// VitePress 以 ESM 打包配置，交给 Node 加载桌面应用共用的 CommonJS 模块。
const { desktopRelease, targets } = createRequire(import.meta.url)('../packages/electron/platform.cjs')

export function siteRelease(file) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  const { version, publishedAt, changes, previousDesktop } = manifest
  const fallback = previousDesktop && !targets.some(({ id }) => manifest.downloads?.[id])
  const desktop = fallback
    ? { ...manifest, version: previousDesktop.version, downloads: previousDesktop.downloads }
    : manifest
  const downloads = {}
  for (const target of targets) {
    downloads[target.id] = desktopRelease(desktop, target)?.downloadUrl ?? null
  }
  return { version, publishedAt, changes, downloads, ...(fallback && { desktopVersion: desktop.version }) }
}
