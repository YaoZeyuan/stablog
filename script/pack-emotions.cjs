// 手工更新表情库时才使用。构建和安装直接复制已提交的只读资源，不访问网络。
// node script/pack-emotions.cjs <原图目录>，文件名为 sha256(完整 URL) 加该 URL 的扩展名。
const { createHash } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const { extname, join } = require('node:path')
const Database = require('better-sqlite3')
const catalog = require('../src/library/weibo-emotions.json')

const input = process.argv[2]
if (!input) throw new Error('请指定表情原图目录')
const hash = data => createHash('sha256').update(data).digest('hex')
function extension(data) {
  if (data.toString('hex', 0, 8) === '89504e470d0a1a0a') return '.png'
  if (/^GIF8[79]a$/.test(data.toString('ascii', 0, 6))) return '.gif'
  if (data.toString('hex', 0, 3) === 'ffd8ff') return '.jpg'
  throw new Error('不支持的表情图片格式')
}

const db = new Database(':memory:')
db.exec(`
  PRAGMA page_size = 1024;
  CREATE TABLE assets(filename TEXT PRIMARY KEY, bytes BLOB NOT NULL);
  CREATE TABLE sources(source TEXT PRIMARY KEY, filename TEXT NOT NULL REFERENCES assets(filename)) WITHOUT ROWID;
`)
const addImage = db.prepare('INSERT OR IGNORE INTO assets VALUES (?, ?)')
const addSource = db.prepare('INSERT INTO sources VALUES (?, ?)')
for (const source of Object.keys(catalog).sort()) {
  const path = source.startsWith('/') ? source : '/t4/appstyle/expression/ext/normal/' + source
  const url = 'https://face.t.sinajs.cn' + path
  const bytes = readFileSync(join(input, hash(url) + extname(path)))
  // 一些旧 GIF 地址实际提供 JPEG。以文件内容确定媒体类型和去重键。
  const name = hash(bytes).slice(0, 32) + extension(bytes)
  addImage.run(name, bytes)
  addSource.run(source, name)
}
db.exec('VACUUM')
if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('表情库完整性校验失败')
const output = db.serialize()
writeFileSync(join(__dirname, '../src/public/weibo-emotions.db'), output)
console.log({ sources: Object.keys(catalog).length, assets: db.prepare('SELECT COUNT(*) FROM assets').pluck().get(), size: output.length })
db.close()
