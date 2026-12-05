const { spawnSync } = require('node:child_process')
const { cpSync, lstatSync, mkdirSync, readdirSync, rmSync } = require('node:fs')
const { basename, dirname, join, resolve } = require('node:path')

const root = resolve(__dirname, '..')
const source = join(root, 'src')
const target = join(root, 'dist')

function copyAssets(from, to) {
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const input = join(from, entry.name)
    const output = join(to, entry.name)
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

rmSync(target, { recursive: true, force: true })
const compiler = require.resolve('typescript/bin/tsc')
const result = spawnSync(process.execPath, [compiler, '-p', join(root, 'tsconfig.json')], { stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
copyAssets(source, target)
