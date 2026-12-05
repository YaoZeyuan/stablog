import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifestFile = join(root, 'package.json')
const registry = 'https://registry.npmjs.org/'
const requiredArchiveFiles = [
  'cordis.patch.yml',
  'dist/workbench/host.js',
  'dist/workbench/web/index.html',
  ...['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64']
    .map(platform => `node_modules/better-sqlite3/prebuilds/${platform}.node`),
]

async function readRegistry(name) {
  const response = await fetch(new URL(encodeURIComponent(name), registry), {
    headers: { Accept: 'application/vnd.npm.install-v1+json', 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(15000),
  })
  if (response.status === 404) return { versions: {}, tags: {} }
  if (!response.ok) throw new Error(`npm 官方仓库返回 HTTP ${response.status}`)
  const data = await response.json()
  if (!data.versions || !data['dist-tags']) throw new Error('无法读取 npm 官方仓库中的版本和标签')
  return { versions: data.versions, tags: data['dist-tags'] }
}

function run(command, args, { capture = false } = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${basename(command)} ${args[0]} 执行失败`)
  return result.stdout ?? ''
}

function npmCommand() {
  if (process.platform !== 'win32') return ['npm']
  const defaultNpm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (existsSync(defaultNpm)) return [process.execPath, defaultNpm]
  const found = spawnSync('where.exe', ['npm.cmd'], { encoding: 'utf8' })
  for (const shim of (found.stdout ?? '').split(/\r?\n/).filter(Boolean)) {
    const npmCli = join(dirname(shim), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (existsSync(npmCli)) return [process.execPath, npmCli]
  }
  throw new Error('找不到 npm，请使用随 Node.js 安装的 npm 执行发布')
}

function gitStatus() {
  return run('git', ['status', '--porcelain=v1', '--untracked-files=normal'], { capture: true })
    .trimEnd().split(/\r?\n/).filter(Boolean)
}

function gitHead() {
  return run('git', ['rev-parse', 'HEAD'], { capture: true }).trim()
}

function pack(npm, name, version) {
  const directory = join(root, 'release')
  mkdirSync(directory, { recursive: true })
  const [artifact] = JSON.parse(npm(['pack', '--pack-destination', directory, '--json', '--ignore-scripts'], { capture: true }))
  if (artifact?.name !== name || artifact.version !== version || !artifact.integrity
      || !artifact.filename?.endsWith('.tgz') || artifact.filename !== basename(artifact.filename)) {
    throw new Error('打包结果与预期的发布版本不一致')
  }
  const files = new Set(artifact.files.map(file => file.path))
  const missing = requiredArchiveFiles.filter(file => !files.has(file))
  if (missing.length) throw new Error(`安装包缺少发布文件：${missing.join(', ')}`)
  return { path: join(directory, artifact.filename), integrity: artifact.integrity }
}

async function verifyRelease(name, version, artifact, tag, preservedTag, previousTags) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await readRegistry(name).catch(() => undefined)
    if (current?.tags[tag] === version && current.versions[version]?.dist?.integrity === artifact.integrity) {
      if (preservedTag && current.tags[preservedTag] !== previousTags[preservedTag]) {
        throw new Error(`安装包已上传，npm 的 ${preservedTag} 标签与发布前不同，请核对官方仓库`)
      }
      return
    }
    if (attempt < 4) await delay(1500)
  }
  throw new Error(`上传命令已成功，暂时无法核对 npm 的 ${tag} 标签及安装包，请稍后查验`)
}

async function main(args, { commandName, tag, plan, preservedTag }) {
  const preview = args.length === 1 && args[0] === '--dry-run'
  if (args.length && !preview) throw new Error(`用法：pnpm run ${commandName} [--dry-run]`)

  const previousText = readFileSync(manifestFile, 'utf8')
  const manifest = JSON.parse(previousText)
  const previous = await readRegistry(manifest.name)
  const { version, alreadyPublished } = plan(manifest.version, previous)
  const release = `${manifest.name}@${version}`
  if (preview) {
    console.log(`${release} → ${registry}（${tag} 标签${alreadyPublished ? '，已发布' : ''}）`)
    return
  }
  if (alreadyPublished) {
    console.log(`${release} 已发布，npm 的 ${tag} 标签已指向该版本`)
    return
  }
  if (gitStatus().length) throw new Error(`请先提交待发布的改动，再运行 ${commandName}`)

  const head = gitHead()
  const changed = version !== manifest.version
  const nextText = JSON.stringify({ ...manifest, version }, null, 2) + '\n'
  const [command, ...prefix] = npmCommand()
  const npm = (args, options) => run(command, [...prefix, ...args], options)
  let committed = false
  try {
    if (changed) writeFileSync(manifestFile, nextText)
    npm(['test'])
    const artifact = pack(npm, manifest.name, version)
    const recent = await readRegistry(manifest.name)
    const ready = plan(manifest.version, recent)
    if (ready.version !== version || ready.alreadyPublished) {
      throw new Error(`打包期间 npm 的发布版本发生变化，请重新运行 ${commandName}`)
    }
    const changes = gitStatus()
    if (gitHead() !== head || (changed ? changes.length !== 1 || changes[0] !== ' M package.json' : changes.length)
        || readFileSync(manifestFile, 'utf8') !== (changed ? nextText : previousText)) {
      throw new Error('测试期间工作区发生变化，请核对后重新运行')
    }
    if (changed) {
      run('git', ['commit', '--only', '-m', `chore(release): ${release}`, '--', 'package.json'])
      committed = true
    }
    if (gitStatus().length) throw new Error('发布前发现未提交的改动，请核对后重新运行')
    npm(['publish', artifact.path, '--registry', registry, '--tag', tag, '--ignore-scripts'])
    await verifyRelease(manifest.name, version, artifact, tag, preservedTag, recent.tags)
    console.log(`已发布 ${release}，${tag} 标签已更新`)
  } catch (error) {
    if (changed && !committed && gitHead() === head && readFileSync(manifestFile, 'utf8') === nextText) {
      writeFileSync(manifestFile, previousText)
    }
    throw error
  }
}

export function runRelease(entry, options) {
  if (!process.argv[1] || resolve(process.argv[1]) !== fileURLToPath(entry)) return
  main(process.argv.slice(2), options).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
