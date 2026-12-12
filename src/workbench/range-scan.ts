import type { Knex } from 'knex'
import { archiveRow, type FetchOptions, type WorkbenchFetcher } from '../command/fetch/customer.js'
import { weiboDay } from '../library/weibo-date.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'
import type { TypeMblog } from '../type/namespace/weibo.js'
import { datesInMonth, planDailyRanges, planYearRanges, rangeBounds, SEARCH_PROFILE_PAGE_SIZE, splitRange, type DateRange } from './date-range.js'

type RangeRow = {
  id: number
  job_id: string
  uid: string
  parent_id: number | null
  kind: DateRange['kind']
  start_date: string
  end_date: string
  state: 'pending' | 'split' | 'verified' | 'mismatch'
  next_page: number
  expected: number | null
  issue: string
}

export type ScanTarget = {
  job_id: string
  uid: string
  stage: 'pending' | 'fetch' | 'details' | 'complete'
}

type DayCounts = { date: string; expected: number | null; observed: number }
type ReportDay = DayCounts & {
  localCount: number
  status: 'verified' | 'mismatch' | 'pending' | 'grouped'
  issue?: string
}

export async function dailyReport(db: Knex, jobId: string, uid: string, month: string): Promise<{ days: ReportDay[] }> {
  const job = await db('backup_target').join('backup_job', 'backup_job.id', 'backup_target.job_id')
    .where({ job_id: jobId, uid }).first('config')
  if (!job) throw Object.assign(new Error('备份任务或微博账号不存在'), { status: 404 })
  const config: BackupTaskConfig = JSON.parse(job.config)
  const dates = datesInMonth({ startDate: config.fetchStartDate, endDate: config.fetchEndDate }, month)
  if (!dates.length) return { days: [] }
  const first = dates[0]
  const last = dates.at(-1)
  const { startAt, endAt } = rangeBounds(first, last)
  const key = { job_id: jobId, uid }
  // Limit the indexed timestamp scan to one month. Counts include older backups,
  // whereas expected and observed describe only this particular run.
  const { local, stats, ranges } = await db.transaction(async trx => {
    const local = await trx('total_mblog').where({ author_uid: uid }).whereBetween('post_publish_at', [startAt, endAt])
      .select<{ date: string; count: number }[]>(trx.raw("date(post_publish_at, 'unixepoch', '+8 hours') AS date, count(*) AS count"))
      .groupBy('date')
    const stats = await trx<DayCounts>('backup_day').where(key).whereBetween('date', [first, last])
    const ranges = await trx<RangeRow>('backup_range').where(key).whereNot('state', 'split')
      .where('start_date', '<=', last).where('end_date', '>=', first)
    return { local, stats, ranges }
  })
  const localCounts = new Map(local.map(row => [row.date, row.count]))
  const byDay = new Map(stats.map(row => [row.date, row]))
  const days = dates.map((date): ReportDay => {
    const range = ranges.find(row => row.start_date <= date && row.end_date >= date)
    const stat = byDay.get(date)
    const empty = range?.state === 'verified' && range.expected === 0
    const expected = empty ? 0 : stat?.expected ?? null
    const result: ReportDay = {
      date, expected, observed: stat?.observed ?? 0, localCount: localCounts.get(date) ?? 0, status: 'pending',
    }
    if (range?.state === 'verified') result.status = expected === null ? 'grouped' : 'verified'
    if (range?.state === 'mismatch') {
      result.status = 'mismatch'
      result.issue = range.issue
    }
    return result
  })
  return { days }
}

function insertRanges(db: Knex, jobId: string, uid: string, ranges: DateRange[], parentId: number | null = null) {
  return db('backup_range').insert(ranges.map(range => ({
    job_id: jobId, uid, parent_id: parentId, kind: range.kind,
    start_date: range.startDate, end_date: range.endDate,
  })))
}

function detailQuery(db: Knex, config: BackupTaskConfig) {
  const { startAt, endAt } = rangeBounds(config.fetchStartDate, config.fetchEndDate)
  // SQLite keeps the left side of CROSS JOIN as the outer loop. State polling
  // should look up the few pending details, not scan every archived post.
  return db('pending_detail').crossJoin('total_mblog', 'total_mblog.id', 'pending_detail.post_id')
    .whereBetween('post_publish_at', [startAt, endAt])
}

export async function scanProgress(db: Knex, jobId: string, config: BackupTaskConfig) {
  const ranges = await db<RangeRow>('backup_range').where({ job_id: jobId }).whereNot('state', 'split')
    .orderBy('end_date', 'desc')
  const byUid = new Map<string, RangeRow[]>()
  for (const range of ranges) {
    const list = byUid.get(range.uid) ?? []
    list.push(range)
    byUid.set(range.uid, list)
  }
  const pending = await detailQuery(db, config)
    .whereIn('author_uid', db('backup_target').select('uid').where({ job_id: jobId }))
    .count({ count: '*' }).first()
  return {
    pendingErrors: Number(pending?.count ?? 0),
    target(uid: string) {
      const list = byUid.get(uid) ?? []
      const verified = list.filter(row => row.state === 'verified')
      const mismatches = list.filter(row => row.state === 'mismatch')
      const current = list.find(row => row.state === 'pending') ?? mismatches[0]
      return {
        rangeStart: current?.start_date,
        rangeEnd: current?.end_date,
        nextPage: current?.next_page,
        endPage: current?.expected ? Math.ceil(current.expected / SEARCH_PROFILE_PAGE_SIZE) : undefined,
        verifiedRanges: verified.length,
        verifiedPosts: verified.reduce((total, row) => total + row.expected, 0),
        pendingRanges: mismatches.length,
      }
    },
  }
}

export async function resetMismatches(db: Knex, jobId: string) {
  const mismatches = db('backup_range').where({ job_id: jobId, state: 'mismatch' })
  await db('backup_target').where({ job_id: jobId }).whereIn('uid', mismatches.clone().select('uid'))
    .update({ stage: 'fetch' })
  await db('backup_day').where({ job_id: jobId }).whereExists(mismatches.clone().select('id')
    .whereRaw('backup_range.uid = backup_day.uid')
    .whereRaw('backup_day.date BETWEEN backup_range.start_date AND backup_range.end_date')).delete()
  await mismatches.update({ state: 'pending', next_page: 1, expected: null, issue: '' })
}

async function recordPage(db: Knex, range: RangeRow, posts: Map<string, TypeMblog>, total: number, issue: string) {
  const { job_id, uid, start_date, end_date } = range
  // Child queries supersede the parent probe. Within a paged range SQLite's
  // RETURNING yields only newly inserted IDs, even after a restart.
  if (range.parent_id && range.next_page === 1) {
    await db('backup_day').where({ job_id, uid }).whereBetween('date', [start_date, end_date]).delete()
  }
  const counts = new Map<string, number>()
  if (posts.size) {
    const seen = await db('backup_seen').insert([...posts.keys()].map(post_id => ({ range_id: range.id, post_id })))
      .onConflict(['range_id', 'post_id']).ignore().returning('post_id')
    for (const { post_id } of seen) {
      const date = weiboDay(posts.get(post_id).created_timestamp_at)
      counts.set(date, (counts.get(date) ?? 0) + 1)
    }
  }
  const singleDay = start_date === end_date
  if (singleDay && !counts.size) counts.set(start_date, 0)
  // Empty roots remain in backup_range. Empty children must be remembered
  // separately because their parent may later collapse into a nonempty year.
  if (range.parent_id && !singleDay && total === 0 && !issue) {
    const dates = datesInMonth({ startDate: start_date, endDate: end_date }, start_date.slice(0, 7))
    for (const date of dates) counts.set(date, 0)
  }
  if (!counts.size) return
  const expected = singleDay || total === 0 ? total : null
  await db('backup_day').insert([...counts].map(([date, observed]) => ({ job_id, uid, date, observed, expected })))
    .onConflict(['job_id', 'uid', 'date']).merge({ observed: db.raw('observed + excluded.observed'), expected })
}

// Merge the observed IDs into the parent before retiring a completed child.
// This catches both a changed count and a post seen in a probe but absent from its children.
async function finishRange(db: Knex, range: RangeRow, total: number, issue = ''): Promise<string> {
  const seen = db('backup_seen').where({ range_id: range.id })
  const count = Number((await seen.clone().count({ count: '*' }).first()).count)
  if (!issue && count !== total) issue = `接口报告 ${total} 条，实际核对到 ${count} 个不同的微博 ID`
  await db('backup_range').where({ id: range.id }).update({
    state: issue ? 'mismatch' : 'verified', expected: total, issue,
  })
  if (range.parent_id && !issue) {
    await db.raw(`INSERT OR IGNORE INTO backup_seen (range_id, post_id)
      SELECT ?, post_id FROM backup_seen WHERE range_id = ?`, [range.parent_id, range.id])
  }
  await seen.delete()
  if (!range.parent_id || issue) return issue

  const children = db('backup_range').where({ parent_id: range.parent_id })
  const siblings = await children.clone().select('state', 'expected')
  if (!siblings.every(child => child.state === 'verified')) return ''
  const parent = await db<RangeRow>('backup_range').where({ id: range.parent_id }).first()
  const sum = siblings.reduce((n, child) => n + child.expected, 0)
  const difference = sum === parent.expected ? '' : `分段合计 ${sum} 条，与首次查询的 ${parent.expected} 条不一致`
  await children.delete()
  return finishRange(db, parent, parent.expected, difference)
}

async function scanPage(db: Knex, range: RangeRow, fetcher: WorkbenchFetcher, options: FetchOptions, verifyDaily: boolean) {
  const { job_id, uid, next_page: page } = range
  const dates: DateRange = {
    kind: range.kind, startDate: range.start_date, endDate: range.end_date,
    ...rangeBounds(range.start_date, range.end_date),
  }
  const event = { uid, startDate: dates.startDate, endDate: dates.endDate, page }
  options.onEvent?.({ event: 'page_started', ...event })
  const { posts, total } = await fetcher.fetchWorkbenchPage(uid, {
    page, startAt: dates.startAt, endAt: dates.endAt,
  }, options)
  options.assertAccount()
  const unique = new Map<string, TypeMblog>()
  let issue = ''
  for (const post of posts) {
    const inRange = post.created_timestamp_at >= dates.startAt && post.created_timestamp_at <= dates.endAt
    if (post.user?.id !== uid || !inRange) {
      issue = '列表中含有其他账号或日期范围以外的微博'
      continue
    }
    unique.set(post.id, post)
  }
  if (range.expected !== null && range.expected !== total) {
    issue = `抓取期间微博总数从 ${range.expected} 变为 ${total}`
  } else if (total > 0 && posts.length === 0) {
    issue = `接口报告 ${total} 条，第 ${page} 页却没有返回微博`
  }

  const ids = [...unique.keys()]
  const saved = new Set(await db('total_mblog').where({ author_uid: uid }).whereIn('id', ids).pluck('id'))
  const rows = [...unique.values()].filter(post => !saved.has(post.id)).map(post => archiveRow(uid, post))
  options.assertAccount()
  const split = page === 1 && (verifyDaily ? total > 0 : total > SEARCH_PROFILE_PAGE_SIZE)
  const children = split ? splitRange(dates, verifyDaily) : []
  await db.transaction(async trx => {
    // Save summaries and the detail queue with the page. Slow article requests
    // can then be resumed without re-reading the timeline or losing this page.
    if (rows.length) {
      await trx('total_mblog').insert(rows.map(({ complete, ...row }) => row))
      const pending = rows.filter(row => !row.complete).map(row => ({ post_id: row.id }))
      if (pending.length) await trx('pending_detail').insert(pending)
    }
    await recordPage(trx, range, unique, total, issue)
    await trx('backup_target').where({ job_id, uid }).increment({ pages_committed: 1, added_posts: rows.length })
    const current = trx('backup_range').where({ id: range.id })
    if (issue) {
      await finishRange(trx, range, total, issue)
    } else if (children.length) {
      await current.update({ state: 'split', expected: total })
      await insertRanges(trx, job_id, uid, children, range.id)
    } else if (page * SEARCH_PROFILE_PAGE_SIZE < total) {
      await current.update({ next_page: page + 1, expected: total })
    } else {
      issue = await finishRange(trx, range, total)
    }
    options.assertAccount()
  })
  options.onEvent?.({ event: 'page_committed', ...event, total, received: posts.length, added: rows.length, issue })
}

async function completeDetails(db: Knex, target: ScanTarget, config: BackupTaskConfig, fetcher: WorkbenchFetcher, options: FetchOptions) {
  const { job_id, uid } = target
  let cursor = ''
  while (true) {
    const pending = await detailQuery(db, config).where({ author_uid: uid }).where('post_id', '>', cursor)
      .orderBy('post_id').limit(50).select('post_id', 'raw_json')
    if (!pending.length) return
    for (const record of pending) {
      options.assertAccount()
      options.onEvent?.({ event: 'detail_started', uid, postId: record.post_id })
      const row = await fetcher.fetchDetail(uid, JSON.parse(record.raw_json), options)
      options.assertAccount()
      await db.transaction(async trx => {
        await trx('total_mblog').where({ id: record.post_id }).update({ raw_json: row.raw_json, is_article: row.is_article })
        if (row.complete) {
          await trx('pending_detail').where({ post_id: record.post_id }).delete()
          await trx('backup_target').where({ job_id, uid }).increment('details_completed')
        }
      })
      if (!row.complete) options.onEvent?.({ event: 'detail_pending', uid, postId: record.post_id })
      cursor = record.post_id
    }
  }
}

export async function scanTarget(db: Knex, target: ScanTarget, config: BackupTaskConfig,
  fetcher: WorkbenchFetcher, options: FetchOptions) {
  const { job_id, uid } = target
  const key = { job_id, uid }
  if (target.stage === 'pending') {
    const { user } = await fetcher.fetchWorkbenchUser(uid, options)
    options.assertAccount()
    await db.transaction(async trx => {
      await trx('total_user').insert(user).onConflict('author_uid').merge()
      const span = { startDate: config.fetchStartDate, endDate: config.fetchEndDate }
      await insertRanges(trx, job_id, uid, config.verifyDaily ? planDailyRanges(span) : planYearRanges(span))
      await trx('backup_target').where(key).update({ stage: 'fetch' })
    })
  }
  if (target.stage !== 'details') {
    while (true) {
      const range = await db<RangeRow>('backup_range').where({ ...key, state: 'pending' })
        .orderBy('end_date', 'desc').first()
      if (!range) break
      options.assertAccount()
      await scanPage(db, range, fetcher, options, config.verifyDaily)
    }
    await db('backup_target').where(key).update({ stage: 'details' })
  }

  await completeDetails(db, target, config, fetcher, options)
  await db('backup_target').where(key).update({ stage: 'complete' })
}
