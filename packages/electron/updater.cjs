const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const semver = require('semver')
const { manifestUrl, desktopRelease } = require('./platform.cjs')

function createUpdater({ dataDir, show, website, target, currentVersion, fetcher, download }) {
  const dismissedFile = join(dataDir, 'dismissed-version.txt')
  let checking
  let manual = false
  let closed = false

  async function check() {
    let available = false
    try {
      const reply = await fetcher(manifestUrl, {
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000),
      })
      if (!reply.ok) throw new Error('版本清单 HTTP ' + reply.status)
      const release = desktopRelease(await reply.json(), target)
      if (closed) return
      if (!release || !semver.gt(release.version, currentVersion)) {
        if (manual) await show(release ? '当前已是最新版本' : '官网尚未发布此平台的安装包', '', ['知道了'])
        return
      }
      available = true
      const { version, changes, publishedAt, downloadUrl } = release
      const notes = [publishedAt, ...changes].join('\n').slice(0, 1200)
      if (!manual && await readFile(dismissedFile, 'utf8').catch(() => '') === version) return
      if (closed) return
      // 直链和网盘分享页都交给系统浏览器，应用不下载或执行安装程序。
      const type = target.platform === 'win32' ? 'Windows' : 'macOS'
      const hint = `将在浏览器中打开 ${type} 下载地址。请在备份或导出完成后退出稳部落，再手动安装新版。`
      const choice = await show(`发现稳部落 v${version}`, notes + '\n\n' + hint, ['下载新版', '稍后'], 1)
      if (closed) return
      if (choice === 0) await download(downloadUrl)
      else await writeFile(dismissedFile, version, { mode: 0o600 })
    } catch (error) {
      if (closed) return
      console.warn('无法完成桌面版更新', error.message)
      if ((manual || available) && await show(available ? '未能完成更新' : '暂时无法检查更新',
        '请稍后重试，或前往稳部落官网下载对应平台的安装包。', ['前往官网下载', '关闭'], 1) === 0) await website()
    }
  }

  return {
    check(requested = false) {
      if (closed) return Promise.resolve()
      manual ||= requested
      checking ??= check().finally(() => { checking = undefined; manual = false })
      return checking
    },
    dispose() {
      closed = true
    },
  }
}

module.exports = { createUpdater }
