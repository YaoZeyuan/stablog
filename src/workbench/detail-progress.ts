import type { Knex } from 'knex'
import { needsLongText } from '../library/weibo-long-text.js'
import type { TypeMblog } from '../type/namespace/weibo.js'

type State = 'pending' | 'completed' | 'failed' | null
type DetailRow = {
  post_id: string
  depth: number
  long_text: State
  article: State
}
type Counts = { total: number; completed: number; failed: number }
type DetailProgress = { longText: Counts; article: Counts; pendingPosts: number }

function detailRows(posts: TypeMblog[], unresolved: 'pending' | 'failed') {
  const rows: DetailRow[] = []
  for (const post of posts) {
    let depth = 0
    for (let part = post; part?.user; part = part.retweeted_status) {
      const longText = needsLongText(part) ? unresolved : (part.longTextLoaded || part.longTextUnavailable) ? 'completed' : null
      const article = part.article ? 'completed' : part.page_info?.type === 'article' ? unresolved : null
      if (longText || article) rows.push({ post_id: post.id, depth, long_text: longText, article })
      depth++
    }
  }
  return rows
}

function totals(rows: Iterable<DetailRow>) {
  const counts = {
    long_text_total: 0, long_text_completed: 0, long_text_failed: 0,
    article_total: 0, article_completed: 0, article_failed: 0,
  }
  const pending = new Set<string>()
  for (const row of rows) {
    for (const kind of ['long_text', 'article'] as const) {
      const state = row[kind]
      if (!state) continue
      counts[`${kind}_total`]++
      if (state !== 'pending') counts[`${kind}_${state}`]++
      if (state !== 'completed') pending.add(row.post_id)
    }
  }
  return { ...counts, pending_posts: pending.size }
}

// A repeated list page can rediscover a summary after its full text was saved.
function mergeState(previous: State, current: State) {
  if (previous === 'completed' || !current) return previous
  if (current === 'pending' && previous) return previous
  return current
}

async function updateBatch(db: Knex, jobId: string, uid: string, rows: DetailRow[]) {
  const key = { job_id: jobId, account_uid: uid }
  const ids = [...new Set(rows.map(row => row.post_id))]
  const previous = await db<DetailRow>('backup_detail').where(key).whereIn('post_id', ids)
  const byLayer = new Map(previous.map(row => [`${row.post_id}:${row.depth}`, row]))
  const changed = new Map<string, DetailRow>()
  for (const row of rows) {
    const id = `${row.post_id}:${row.depth}`
    const old = byLayer.get(id)
    const longText = mergeState(old?.long_text ?? null, row.long_text)
    const article = mergeState(old?.article ?? null, row.article)
    if (old && old.long_text === longText && old.article === article) continue
    const updated = { ...row, long_text: longText, article }
    byLayer.set(id, updated)
    changed.set(id, updated)
  }
  if (!changed.size) return

  // The queue and the counters are part of the same page/detail transaction.
  // Only these posts affect the delta, including a post with several missing fields.
  const updates = [...changed.values()].map(row => ({ ...key, ...row }))
  await db('backup_detail').insert(updates).onConflict(['job_id', 'account_uid', 'post_id', 'depth'])
    .merge(['long_text', 'article'])
  const before = totals(previous)
  const after = totals(byLayer.values())
  const delta = Object.fromEntries(Object.keys(after).map(column => [column, after[column] - before[column]]))
  await db('backup_detail_progress').insert(key).onConflict(['job_id', 'account_uid']).ignore()
  await db('backup_detail_progress').where(key).increment(delta)
}

async function saveDetails(db: Knex, jobId: string, uid: string, posts: TypeMblog[], unresolved: 'pending' | 'failed') {
  const rows = detailRows(posts, unresolved)
  if (!rows.length) return
  const save = async (trx: Knex) => {
    // Six bindings per layer. Stay below SQLite's 999-variable and 500-term limits.
    for (let offset = 0; offset < rows.length; offset += 100) {
      await updateBatch(trx, jobId, uid, rows.slice(offset, offset + 100))
    }
  }
  if (db.isTransaction) await save(db)
  else await db.transaction(save)
}

export async function registerDetails(db: Knex, jobId: string, uid: string, posts: TypeMblog[]) {
  await saveDetails(db, jobId, uid, posts, 'pending')
}

export async function recordDetails(db: Knex, jobId: string, uid: string, post: TypeMblog) {
  await saveDetails(db, jobId, uid, [post], 'failed')
}

export async function detailProgress(db: Knex, jobId: string) {
  const rows = await db('backup_target AS target')
    .leftJoin('backup_detail_progress AS progress', function () {
      this.on('progress.job_id', 'target.job_id').andOn('progress.account_uid', 'target.account_uid')
    })
    .where('target.job_id', jobId).select('target.account_uid AS target_uid', 'progress.*')
  const result = new Map<string, DetailProgress>()
  for (const row of rows) {
    result.set(row.target_uid, {
      longText: { total: row.long_text_total ?? 0, completed: row.long_text_completed ?? 0, failed: row.long_text_failed ?? 0 },
      article: { total: row.article_total ?? 0, completed: row.article_completed ?? 0, failed: row.article_failed ?? 0 },
      pendingPosts: row.pending_posts ?? 0,
    })
  }
  return result
}
