import { execFileSync } from 'node:child_process'
import { appendFileSync, lstatSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { desktopTarget, installerName } from '../packages/electron/platform.cjs'

// 本地和 Actions 使用相同的版本、架构和文件名校验。
export async function prepareArtifact(directory, manifest, target, env = {}) {
  const { version } = manifest
  if (env.EXPECTED_TARGET && target.id !== env.EXPECTED_TARGET) throw new Error('构建机架构和任务指定的平台不符')
  if ((env.GITHUB_ACTIONS || env.GITHUB_REF_TYPE) &&
      (env.GITHUB_REF_TYPE !== 'tag' || env.GITHUB_REF_NAME !== 'v' + version)) {
    throw new Error('桌面构建需要与根目录 package.json 版本一致的标签 v' + version)
  }
  const name = installerName(target, version)
  const path = join(directory, name)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size === 0) throw new Error('没有找到安装包，请先运行 pnpm build:electron')
  return { name, field: 'downloads.' + target.id }
}

async function main() {
  const target = desktopTarget()
  const dir = fileURLToPath(new URL('../packages/electron/', import.meta.url))
  const manifest = JSON.parse(readFileSync(join(dir, '../../package.json'), 'utf8'))
  const { name, field } = await prepareArtifact(join(dir, 'release'), manifest, target, process.env)
  const installer = 'packages/electron/release/' + name
  console.log(installer + ' 对应 website/public/version.json 的 ' + field)
  if (process.env.GITHUB_OUTPUT) {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    appendFileSync(process.env.GITHUB_OUTPUT, `installer=${installer}\nversion=${manifest.version}\ncommit=${commit}\n`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
