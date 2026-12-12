import { createHash } from 'node:crypto'
import semver from 'semver'

const repository = 'YaoZeyuan/stablog'

// 只在生成官网清单时访问 GitHub。插件本身无需逐次探测 Release。
export async function githubDownloadUrl(version, integrity, fetcher = fetch) {
  if (!semver.valid(version) || !integrity?.startsWith('sha512-')) return
  const tag = 'v' + version
  const filename = 'stablog-4-weibo-' + version + '.tgz'
  const url = `https://github.com/${repository}/releases/download/${tag}/${filename}`
  try {
    const response = await fetcher(`https://api.github.com/repos/${repository}/releases/tags/${tag}`, {
      headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000),
    })
    if (response.status === 404) return
    if (!response.ok) throw new Error('GitHub API HTTP ' + response.status)
    const release = await response.json()
    if (release.draft || release.tag_name !== tag) return
    const asset = release.assets.find(item => item.name === filename && item.state === 'uploaded')
    if (!asset || asset.browser_download_url !== url) return

    // 同名附件可能来自不同构建。仅当公开下载内容与 npm 实际发布的包一致时展示。
    const file = await fetcher(url, { signal: AbortSignal.timeout(60000) })
    if (!file.ok || !file.body) throw new Error('安装包 HTTP ' + file.status)
    const hash = createHash('sha512')
    for await (const chunk of file.body) hash.update(chunk)
    if ('sha512-' + hash.digest('base64') !== integrity) throw new Error('GitHub 附件与 npm 安装包校验值不一致')
    return url
  } catch (error) {
    console.warn('无法核实 GitHub 安装包，更新提示将引导用户打开官网。' + error.message)
  }
}
