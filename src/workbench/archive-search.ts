import type { Knex } from 'knex'
import { setImmediate } from 'node:timers/promises'
import { archiveSearchText } from '../library/archive-search-text.js'

type IndexedText = { body: string; quote: string; article: string; quote_article: string }
type SearchRow = IndexedText & { id: string; post_publish_at: number; raw: string | null }
type SearchHit = { id: string; createdAt: number; matches: { source: string; snippet: string }[] }
const fields = { body: '正文', quote: '转发原文', article: '文章', quote_article: '转发文章' }

function excerpt(text: string, spans: [number, number][]) {
  // 相邻的词共用一个片段，长文里相隔较远的词分别展示上下文。
  let cursor = 0
  let result = ''
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    const left = Math.max(0, start - 22)
    const right = Math.min(text.length, end + 24)
    if (right <= cursor) continue
    if (left > cursor) result += '…'
    result += text.slice(Math.max(cursor, left), right)
    cursor = right
  }
  return result + (cursor < text.length ? '…' : '')
}

function match(row: SearchRow, terms: string[]): SearchHit | undefined {
  const missing = new Set(terms)
  const matches: SearchHit['matches'] = []
  for (const key of Object.keys(fields) as (keyof IndexedText)[]) {
    if (!row[key]) continue
    const text = row[key].replace(/\s+/gu, ' ').trim()
    const lower = text.toLowerCase()
    const spans: [number, number][] = []
    for (const term of terms) {
      const start = lower.indexOf(term)
      if (start < 0) continue
      spans.push([start, start + term.length])
      missing.delete(term)
    }
    if (spans.length) matches.push({ source: fields[key], snippet: excerpt(text, spans) })
  }
  if (!missing.size) return { id: row.id, createdAt: row.post_publish_at, matches }
}

export async function searchArchive(db: Knex, uid: string, query: string, order: 'asc' | 'desc', signal: AbortSignal) {
  const terms = [...new Set(query.trim().toLowerCase().split(/\s+/u))]
  const results: SearchHit[] = []
  const size = 128
  let cursor: SearchRow | undefined
  while (!signal.aborted && results.length < 10) {
    // 只为实际翻到的记录提取正文。小批次事务防止补全写入与缓存更新交错。
    const rows = await db.transaction(async trx => {
      const list = trx('total_mblog as m')
        .leftJoin('archive_search as s', 'm.id', 's.post_id')
        .where('m.account_uid', uid)
        .select('m.id', 'm.post_publish_at', 's.body', 's.quote', 's.article', 's.quote_article',
          trx.raw('CASE WHEN s.post_id IS NULL THEN m.raw_json END AS raw'))
        .orderBy('m.post_publish_at', order).orderBy('m.id', order).limit(size)
      if (cursor) list.whereRaw(`(m.post_publish_at, m.id) ${order === 'asc' ? '>' : '<'} (?, ?)`,
        [cursor.post_publish_at, cursor.id])
      const batch: SearchRow[] = await list
      const fresh = []
      for (const row of batch) {
        if (row.raw !== null) {
          const { body, quote, article, quoteArticle } = archiveSearchText(JSON.parse(row.raw))
          const text = { body, quote, article, quote_article: quoteArticle }
          Object.assign(row, text)
          fresh.push({ account_uid: uid, post_id: row.id, ...text })
        }
        const hit = match(row, terms)
        if (hit) results.push(hit)
        if (results.length === 10) break
      }
      if (fresh.length) await trx('archive_search').insert(fresh)
      return batch
    })
    if (rows.length < size) break
    cursor = rows.at(-1)
    await setImmediate()
  }
  return results
}

// 点击时按当前账号和排序重新确定所在页，避免搜索后补抓新微博导致偏移量过期。
export async function locateArchivePage(db: Knex, uid: string, id: string, order: 'asc' | 'desc', limit: number) {
  const account = db('total_mblog').where('account_uid', uid)
  const target = await account.clone().where('id', id).first('post_publish_at')
  if (!target) return undefined
  const before = await account.whereRaw(`(post_publish_at, id) ${order === 'asc' ? '<' : '>'} (?, ?)`,
    [target.post_publish_at, id]).count({ n: '*' }).first()
  return Math.floor(Number(before.n) / limit) * limit
}
