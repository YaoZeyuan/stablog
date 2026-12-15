import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import semver from 'semver'
import { z } from 'zod'

const manifestUrl = 'https://stablog.yaozeyuan.online/version.json'
// 短时间重复打开工作台复用同一次查询。缓存有效期短于页面每 6 小时的定时检查。
const cacheMs = 60 * 60 * 1000
// DSH 通过 npm 更新插件，版本检查只读取发布信息，忽略新旧清单中的下载地址。
const manifest = z.object({
  schemaVersion: z.literal(1),
  version: z.string().refine(value => /^\d/.test(value) && value.trim() === value && !!semver.valid(value)),
  publishedAt: z.string().trim().min(1),
  changes: z.array(z.string().trim().min(1)).min(1),
  homepageUrl: z.literal('https://stablog.yaozeyuan.online/'),
})

type Release = {
  current: string
  update?: string
  publishedAt?: string
  changes?: string[]
  homepageUrl?: string
}

export function createVersionCheck(dataDir: string, current: string, fetcher = fetch) {
  // 工作台监听端口会变化，按本机数据目录记住已关闭的版本。
  const dismissedFile = join(dataDir, 'dismissed-version.txt')
  let last: Release | undefined
  let expires = 0
  let checking: Promise<Release> | undefined

  async function load(): Promise<Release> {
    const response = await fetcher(manifestUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000), redirect: 'error', cache: 'no-store', credentials: 'omit',
    })
    if (!response.ok) throw new Error('版本清单请求失败，HTTP ' + response.status)
    const { version, publishedAt, changes, homepageUrl } = manifest.parse(await response.json())
    if (!semver.gt(version, current)) return { current }
    return { current, update: version, publishedAt, changes, homepageUrl }
  }

  async function check(manual = false) {
    if (manual || checking || !last || Date.now() >= expires) {
      checking ??= load().then(result => {
        last = result
        expires = Date.now() + cacheMs
        return result
      }).finally(() => { checking = undefined })
      await checking
    }
    if (!last.update) return last
    const dismissed = await readFile(dismissedFile, 'utf8').catch(() => '')
    return { ...last, dismissed: dismissed === last.update }
  }

  async function dismiss(version: string) {
    if (!version || version !== last?.update) return false
    await writeFile(dismissedFile, version, { mode: 0o600 })
    return true
  }
  return { check, dismiss }
}
