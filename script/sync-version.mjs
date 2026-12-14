import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { readBuildSource, readDesktopBuild } from './desktop-build.mjs'
import { githubDownloadUrl, pluginDownloadUrl } from './github-release.mjs'

export const registry = 'https://registry.npmjs.org/'
export const versionFile = 'website/public/version.json'
export const changelogFile = 'website/changelog.md'
const changelog = new URL('../' + changelogFile, import.meta.url)
const siteFile = new URL('../' + versionFile, import.meta.url)

export async function readRegistry(name) {
  const response = await fetch(new URL(encodeURIComponent(name), registry), {
    // npm 的精简安装元数据没有逐版本的发布时间。
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  })
  if (response.status === 404) return { versions: {}, tags: {}, time: {} }
  if (!response.ok) throw new Error('npm 官方仓库返回 HTTP ' + response.status)
  const data = await response.json()
  if (!data.versions || !data['dist-tags']) throw new Error('无法读取 npm 官方仓库中的版本和标签')
  return { versions: data.versions, tags: data['dist-tags'], time: data.time }
}

function changesFor(text, version) {
  let found = false
  const changes = []
  for (const line of text.split(/\r?\n/)) {
    // 二级标题标记版本，兼容旧版一级标题。下一个标题起的详情不进更新弹窗。
    const heading = /^(#{1,6})[ \t]+(.+)$/.exec(line)
    if (heading) {
      if (found) break
      found = heading[1].length <= 2 && heading[2].trim() === version
    } else if (found) {
      const item = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)
      if (item?.[1].trim()) changes.push(item[1].trim())
    }
  }
  if (!found) return
  if (!changes.length) throw new Error('请在 ' + changelogFile + ' 的 ## ' + version + ' 下用列表填写本版更新说明')
  return changes
}

// 发布之前把草稿归入确定的版本。独立同步只读正式归档的标题，避免复用上次说明。
export function prepareChangelog(text, version) {
  if (changesFor(text, version)) return text
  const next = text.replace(/^(#{1,2})[ \t]+(?:Unreleased|尚未发布)[ \t]*$/m, '$1 ' + version)
  if (!changesFor(next, version)) {
    throw new Error('请在 ' + changelogFile + ' 中添加 ## ' + version + ' 或 ## Unreleased，并用列表填写本版更新说明')
  }
  return next
}

export function versionManifest({ versions, time }, text = readFileSync(changelog, 'utf8')) {
  // 不使用 npm 的发布标签。预发布版本也参与同一套 SemVer 比较。
  const version = Object.keys(versions)
    .filter(value => /^\d/.test(value) && value.trim() === value && semver.valid(value))
    .sort(semver.rcompare)[0]
  if (!version) throw new Error('npm 官方仓库没有有效版本')
  const stamp = time?.[version]
  if (typeof stamp !== 'string' || !Number.isFinite(Date.parse(stamp))) {
    throw new Error('npm 缺少有效的发布时间，请核对 ' + version)
  }
  return releaseManifest(version, stamp, text)
}

function releaseManifest(version, stamp, text) {
  const changes = changesFor(text, version)
  if (!changes) throw new Error('请在 ' + changelogFile + ' 中填写已发布版本 ## ' + version + ' 的更新说明')
  return {
    schemaVersion: 1,
    version,
    publishedAt: new Date(stamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
    changes,
    homepageUrl: 'https://stablog.yaozeyuan.online/',
    downloads: { 'win-x64': null, 'mac-arm64': null, 'mac-x64': null, dsh: null },
  }
}

function existing(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').replaceAll('\r\n', '\n') : ''
}

export function syncVersion(manifest, file = siteFile) {
  const before = existing(file)
  const previous = before.trim() ? JSON.parse(before) : {}
  // 从 npm 同步同一版本时保留已经验收的桌面地址。
  const downloads = { ...manifest.downloads }
  if (previous.version === manifest.version) {
    for (const target of ['win-x64', 'mac-arm64', 'mac-x64']) {
      const url = previous.downloads?.[target]
      if (typeof url === 'string' && url.trim()) downloads[target] = url
    }
  }
  const next = JSON.stringify({ ...manifest, downloads }, null, 2) + '\n'
  if (before === next) return false
  writeFileSync(file, next)
  return true
}

export async function syncPublishedVersion(published, { beforeWrite, file = siteFile, text, lookup = githubDownloadUrl } = {}) {
  const previous = existing(file)
  const manifest = versionManifest(published, text)
  const prior = previous.trim() ? JSON.parse(previous) : {}
  const plugin = prior.version === manifest.version && pluginDownloadUrl(manifest.version, prior.downloads?.dsh)
  manifest.downloads.dsh = plugin && new URL(plugin).hostname !== 'github.com'
    ? plugin
    : await lookup(manifest.version, published.versions[manifest.version].dist?.integrity) ?? null
  beforeWrite?.()
  if (previous !== existing(file)) throw new Error('同步期间文档站版本清单已被修改，未覆盖本地改动')
  return syncVersion(manifest, file)
}

export async function syncDesktopVersion(hash, { file = siteFile, cwd, dryRun = false } = {}) {
  const before = existing(file)
  const previous = before.trim() ? JSON.parse(before) : {}
  const source = readBuildSource(hash, changelogFile, cwd)
  const { commit, version, text } = source
  const { timestamp, downloads } = await readDesktopBuild(source)
  const manifest = releaseManifest(version, timestamp, text)
  manifest.homepageUrl = previous.homepageUrl ?? manifest.homepageUrl
  Object.assign(manifest.downloads, downloads)
  if (previous.version === version) {
    manifest.downloads.dsh = pluginDownloadUrl(version, previous.downloads?.dsh)
  }
  const next = JSON.stringify(manifest, null, 2) + '\n'
  if (!dryRun && next !== before) {
    if (existing(file) !== before) throw new Error('同步期间文档站版本清单已被修改，未覆盖本地改动')
    writeFileSync(file, next)
  }
  return { commit, manifest, changed: next !== before }
}

async function main(args) {
  if (args.length === 0) {
    const { name } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const changed = await syncPublishedVersion(await readRegistry(name))
    console.log(changed ? '已更新 ' + versionFile + '，请检查后提交并部署文档站。' : '文档站版本信息已同步。')
    return
  }
  const [flag, hash, option] = args
  if (flag !== '--commit' || !hash || args.length > 3 || (option !== undefined && option !== '--dry-run')) {
    throw new Error('用法：pnpm run sync-version [--commit <提交哈希> [--dry-run]]')
  }
  const dryRun = option === '--dry-run'
  const { commit, manifest, changed } = await syncDesktopVersion(hash, { dryRun })
  console.log('桌面构建 ' + commit)
  console.log(JSON.stringify(manifest, null, 2))
  if (dryRun) console.log('仅预览，未写入 ' + versionFile)
  else console.log(changed ? '已更新 ' + versionFile + '，请检查后提交并部署文档站。' : '文档站版本信息已同步。')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    if (process.argv.length === 2) console.error('请核对变更说明和工作区，修复后重新运行 pnpm run sync-version，无需再次发布 npm。')
    process.exitCode = 1
  }
}
