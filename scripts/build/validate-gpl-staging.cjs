const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const root = path.resolve(__dirname, '../..')
const expected = new Map([
  ['node_modules/pandoc-wasm/src/pandoc.wasm', 'B47C9DE52B5B45F103C2DAC6FEA52591AEAFE3DD6CAFED13331B67575233A2FF'],
  ['third_party/source/pandoc-wasm-1.1.0.tar.gz', 'B90B7D2ADE9AC6897D4BFBE4E05E752DBB80220758EBE9A04C20D3144091332C'],
  ['third_party/source/pandoc-3.10.tar.gz', 'FC82815542C29802D087C25E2C1421146030806B71255EC40FC0E828FE1DF877'],
])

for (const required of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'third_party/SOURCE.md', 'node_modules/pandoc-wasm/LICENSE']) {
  if (!fs.existsSync(path.resolve(root, required))) throw new Error(`GPL staging 缺少文件：${required}`)
}
for (const [relative, digest] of expected) {
  const uri = path.resolve(root, relative)
  if (!fs.existsSync(uri)) throw new Error(`GPL staging 缺少文件：${relative}`)
  const actual = crypto.createHash('sha256').update(fs.readFileSync(uri)).digest('hex').toUpperCase()
  if (actual !== digest) throw new Error(`GPL staging 校验失败：${relative}`)
}
const pkg = JSON.parse(fs.readFileSync(path.resolve(root, 'node_modules/pandoc-wasm/package.json'), 'utf8'))
if (pkg.version !== '1.1.0' || pkg.license !== 'GPL-2.0-or-later') throw new Error('pandoc-wasm 版本或许可不符合发行清单')
console.log('GPL staging 校验通过')
