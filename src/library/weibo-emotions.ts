import { join } from 'node:path'
import aliases from './weibo-emotions.json'

// 2026-12-12 桌面版 /ajax/statuses/config，emoticonRender 优先，
// 再补入 emoticon.ZH_CN 独有的名称。原始路径只用于识别旧档案里的图片。
const base = '/t4/appstyle/expression/ext/normal/'
const prefix = '/emotions/'

function openLibrary() {
  const Database = require('better-sqlite3')
  const db = new Database(join(__dirname, '../public/weibo-emotions.db'), { readonly: true, fileMustExist: true })
  const bySource = new Map<string, string>()
  const byName = new Map<string, string>()
  for (const { source, filename } of db.prepare('SELECT source, filename FROM sources').iterate()) {
    const local = prefix + filename
    bySource.set(source.startsWith('/') ? source : base + source, local)
    for (const name of aliases[source]) byName.set(name, local)
  }
  const read = db.prepare('SELECT bytes FROM assets WHERE filename = ?').pluck()
  return { byName, bySource, read }
}

// 不使用表情时不打开资源库。只读库与用户的备份库完全独立。
let library: ReturnType<typeof openLibrary> | undefined
function catalog() {
  return library ??= openLibrary()
}

export function emotionUrl(label: string) {
  return catalog().byName.get(label)
}

export function emotionSource(source: string): string | undefined {
  if (source.startsWith(prefix)) return isEmotionUrl(source) ? source : undefined
  const url = URL.parse(source.startsWith('//') ? 'https:' + source : source)
  if (!url || !/(^|\.)(?:sinajs|sinaimg)\.cn$/i.test(url.hostname)) return
  return catalog().bySource.get(url.pathname)
}

export function isEmotionUrl(url: string) {
  return /^\/emotions\/[a-f0-9]{32}\.(?:png|gif|jpg)$/.test(url)
}

export function readEmotion(url: string): Buffer | undefined {
  if (isEmotionUrl(url)) return catalog().read.get(url.slice(prefix.length))
}
