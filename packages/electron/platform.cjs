const semver = require('semver')

const manifestUrl = 'https://stablog.yaozeyuan.online/version.json'
const targets = [
  { id: 'win-x64', platform: 'win32', arch: 'x64', extension: 'exe' },
  { id: 'mac-arm64', platform: 'darwin', arch: 'arm64', extension: 'dmg' },
  { id: 'mac-x64', platform: 'darwin', arch: 'x64', extension: 'dmg' },
]

function desktopTarget(platform = process.platform, arch = process.arch) {
  const target = targets.find(item => item.platform === platform && item.arch === arch)
  if (!target) throw new Error(`桌面版暂不支持 ${platform} ${arch}，请使用 Windows x64 或 macOS arm64 / x64`)
  return target
}

function installerName(target, version) {
  if (typeof version !== 'string' || semver.valid(version) !== version) {
    throw new Error('请使用有效的版本号，如 4.3.0 或 4.3.0-beta.1')
  }
  return `stablog-${version}-${target.id}.${target.extension}`
}

// 一版只有一份说明。没有当前平台的地址时，不把其他平台的包当作可用更新。
function desktopRelease(manifest, target) {
  if (manifest?.schemaVersion !== 1) throw new Error('无法识别版本清单')
  const { version, publishedAt, changes, downloads } = manifest
  const downloadUrl = downloads?.[target.id]
  if (downloadUrl == null || downloadUrl === '') return null
  const name = installerName(target, version)
  const url = typeof downloadUrl === 'string' && URL.parse(downloadUrl)
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      (url.hostname === 'github.com' && url.pathname.includes('/actions/')) ||
      (/\.(?:dmg|exe|tgz|zip)$/i.test(url.pathname) && !url.pathname.endsWith('.' + target.extension)) ||
      (/-(?:win-x64|mac-x64|mac-arm64)\.(?:dmg|exe)$/.test(url.pathname) && !url.pathname.endsWith('/' + name)) ||
      typeof publishedAt !== 'string' || !publishedAt.trim() ||
      !Array.isArray(changes) || !changes.length || changes.some(text => typeof text !== 'string' || !text.trim())) {
    throw new Error('请检查 version.json 中的版本信息和 downloads.' + target.id)
  }
  return { version, downloadUrl: url.href, publishedAt, changes }
}

module.exports = { manifestUrl, targets, desktopTarget, desktopRelease, installerName }
