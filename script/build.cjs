const { spawnSync } = require('node:child_process')
const { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { basename, dirname, join, resolve } = require('node:path')

const root = resolve(__dirname, '..')
const source = join(root, 'src')
const target = join(root, 'dist')

function copyAssets(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const input = join(from, entry.name)
    const output = join(to, entry.name)
    if (output === preservedAsset) continue
    if (entry.isDirectory()) {
      copyAssets(input, output)
    } else if (!/\.[cm]?tsx?$/.test(entry.name)) {
      cpSync(input, output)
    }
  }
}

if (dirname(target) !== root || basename(target) !== 'dist' || lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
  throw new Error('Invalid build output directory')
}

// 在 Windows 上，预览表情的工作台会一直持有这个只读 SQLite 文件。
// 只保留内容完全相同的普通文件，其他构建产物仍然清理后重新生成。
const publicDir = join(target, 'public')
const library = join(publicDir, 'weibo-emotions.db')
const preservedAsset = lstatSync(publicDir, { throwIfNoEntry: false })?.isDirectory()
  && lstatSync(library, { throwIfNoEntry: false })?.isFile()
  && readFileSync(library).equals(readFileSync(join(source, 'public', 'weibo-emotions.db'))) ? library : undefined
if (preservedAsset) {
  for (const dir of [target, publicDir]) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (path !== publicDir && path !== preservedAsset) rmSync(path, { recursive: true, force: true })
    }
  }
} else {
  rmSync(target, { recursive: true, force: true })
}
const compiler = require.resolve('typescript/bin/tsc')
const result = spawnSync(process.execPath, [compiler, '-p', join(root, 'tsconfig.json')], { stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
copyAssets(source, target)
const buildUi = require('./build-ui.cjs')
for (const [file, contents] of Object.entries(buildUi())) {
  writeFileSync(join(target, 'workbench/web', file), contents)
}
writeFileSync(join(publicDir, 'offline-viewer.js'), buildUi.buildOfflineViewer())
