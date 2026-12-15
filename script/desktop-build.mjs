import { execFileSync } from 'node:child_process'
import { installerName, targets } from '../packages/electron/platform.cjs'

const cdn = 'https://cdn-stablog.bookflaneur.cn'

// 引入提交索引前仅有这两次 R2 上传。时间戳来自 Actions #3、#4 的成功摘要。
const initialBuilds = new Map([
  ['60af5c8be3afae8ec8a9dc3c8051d9c68e3916a6', 1797266334789],
  ['cd0c440ae10b88b951c3308c8179fbe8ebf65adc', 1797266438519],
])

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function readBuildSource(hash, changelogFile, cwd = new URL('../', import.meta.url)) {
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) throw new Error('请输入 7 至 40 位 Git 提交哈希')
  let commit
  try {
    commit = git(cwd, 'rev-parse', '--verify', '--end-of-options', hash.toLowerCase() + '^{commit}').trim()
  } catch {
    throw new Error('无法在本地确定提交 ' + hash + '，请检查 Git、拉取提交或使用完整哈希')
  }
  if (!commit.startsWith(hash.toLowerCase())) throw new Error('提交哈希不明确，请使用完整哈希')
  try {
    const { version } = JSON.parse(git(cwd, 'show', commit + ':package.json'))
    const text = git(cwd, 'show', commit + ':' + changelogFile)
    return { commit, version, text }
  } catch {
    throw new Error(`无法读取提交 ${commit} 的 package.json 或 ${changelogFile}`)
  }
}

async function request(url, method) {
  try {
    return await fetch(url, {
      method, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
    })
  } catch (error) {
    throw new Error(`无法访问 ${url}，${error.cause?.code ?? error.message}`)
  }
}

export async function readDesktopBuild({ commit, version }) {
  let timestamp = initialBuilds.get(commit)
  let folder
  if (!timestamp) {
    const response = await request(`${cdn}/builds/${commit}.json`, 'GET')
    if (response.status === 404) throw new Error(`未找到 ${commit} 的构建索引，请确认 Actions 已成功上传到 R2`)
    if (!response.ok) throw new Error('读取构建索引失败，HTTP ' + response.status)
    const index = await response.json().catch(() => null)
    if (index?.commit !== commit || index.version !== version ||
        !Number.isSafeInteger(index.timestamp) || !/^[1-9]\d{12}$/.test(String(index.timestamp))) {
      throw new Error('构建索引中的提交、版本或时间戳无效，请核对 R2 上传记录')
    }
    timestamp = index.timestamp
    if (index.folder !== undefined) {
      const date = new Date(timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
      folder = `${version}-${date}-${timestamp}`
      if (index.folder !== folder) throw new Error('构建索引中的目录名与版本或上传时间不符')
    }
  }

  // 早期构建和旧索引没有 folder，继续使用已经公开的原始下载地址。
  folder ??= `${version}-${timestamp}`
  // 只接受固定 CDN 和约定的安装包名称，不从外部索引读取任意下载地址。
  const downloads = await Promise.all(targets.map(async target => {
    const name = installerName(target, version)
    const url = `${cdn}/${folder}/${name}`
    const response = await request(url, 'HEAD')
    if (response.status !== 200 || !(Number(response.headers.get('content-length')) > 0) ||
        /^text\/html\b/i.test(response.headers.get('content-type'))) {
      throw new Error(`无法确认安装包 ${name} 可下载，HTTP ${response.status}，请检查文件和大小`)
    }
    return [target.id, url]
  }))
  return { timestamp, downloads: Object.fromEntries(downloads) }
}
