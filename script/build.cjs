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

// 复用官网素材。Chromium 会把 WebP 解码后写进每卷 PDF，预先转成 JPEG 可直接嵌入压缩数据。
async function buildPdfCover() {
  const sharp = require('sharp')
  const assets = join(root, 'website/public')
  const image = await sharp(join(assets, 'archive-cover.webp')).resize(1152).jpeg({ quality: 88 }).toBuffer()
  const icon = readFileSync(join(assets, 'favicon.svg'), 'base64')
  const template = readFileSync(join(source, 'public/pdf-cover.html'), 'utf8')
  writeFileSync(join(publicDir, 'pdf-cover.html'), template
    .replace('../../website/public/archive-cover.webp', 'data:image/jpeg;base64,' + image.toString('base64'))
    .replace('../../website/public/favicon.svg', 'data:image/svg+xml;base64,' + icon))
}

buildPdfCover().catch(error => {
  console.error(error)
  process.exitCode = 1
})
