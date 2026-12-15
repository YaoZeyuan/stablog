import type { Knex } from 'knex'
import { archiveRow, isComplete, type FetchOptions, type WorkbenchFetcher } from '../command/fetch/customer.js'
import { weiboDay } from '../library/weibo-date.js'
import { needsLongText, setFullText } from '../library/weibo-long-text.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'
import type { TypeMblog } from '../type/namespace/weibo.js'
import { detailProgress, recordDetails, registerDetails } from './detail-progress.js'
import { resetAccount } from './account-reset.js'
import { ArticleCache } from './article-cache.js'
import { datesInPeriod, planDailyRanges, planInitialRanges, plannedPageCount, rangeBounds, splitAbnormalRange, splitRange, trimCoveredRanges, type DateRange } from './date-range.js'
import { missingAncestorIds, planWithHistory, saveHistory, type DayProgress } from './range-history.js'

type RangeRow = {
  id: number
  job_id: string
  account_uid: string
  parent_id: number | null
  kind: DateRange['kind']
  start_date: string
  end_date: string
  state: 'pending' | 'split' | 'merged' | 'verified' | 'limited' | 'mismatch'
  next_page: number
  initial_expected: number | null
  expected: number | null
  observed: number
  failed_items: number
  retry_count: number
  retry_at: number
  day_progress: string
  issue: string
  reused?: number
}

export type ScanTarget = {
  job_id: string
  account_uid: string
  stage: 'pending' | 'fetch' | 'details' | 'complete'
}

type DayCounts = { date: string; expected: number | null; observed: number }
type ReportDay = DayCounts & {
  localCount: number
  status: 'verified' | 'mismatch' | 'pending' | 'grouped' | 'limited' | 'grouped_limited' | 'failed'
  checkedAt?: number
  reused?: true
  pendingDetails?: number
  issue?: string
}

function countedRanges<T extends RangeRow>(ranges: T[]) {
  const leaves = ranges.filter(row => row.state !== 'split' && row.state !== 'merged')
  if (!leaves.some(row => row.state === 'mismatch')) return leaves
  // A mismatched parent still owns its dates. Keep the subtree visible in the
  // report, but don't add its observations a second time to the job totals.
  const byId = new Map(ranges.map(row => [row.id, row]))
  return leaves.filter(row => {
    for (let parent = byId.get(row.parent_id); parent; parent = byId.get(parent.parent_id)) {
      if (parent.state === 'mismatch') return false
    }
    return true
  })
}

const planningKinds: DateRange['kind'][] = ['decade', 'threeYear', 'year', 'halfYear', 'quarter', 'month']
const planOrder = `CASE ${planningKinds.map((kind, i) =>
  `WHEN next_page = 1 AND kind = '${kind}' THEN ${i}`).join(' ')} ELSE ${planningKinds.length} END`
const MAX_PAGE_RETRIES = 3
const MAX_STALLED_PAGES = 2
const PAGE_RETRY_DELAY_MS = 10_000
// 到期的页优先，未到期的放到可抓时段之后。任务卡和抓取队列使用相同的顺序。
const retryOrder = 'CASE WHEN retry_at = 0 THEN 1 WHEN retry_at <= ? THEN 0 ELSE 2 END, retry_at'

type ReportRange = RangeRow & {
  retry_job_id: string | null
  checked_at: number | null
  failure: string | null
}

function reportQuery(db: Knex, jobId: string, uid: string) {
  return db<ReportRange>('backup_range').where({ job_id: jobId }).where('backup_range.account_uid', uid)
    .leftJoin('backup_range_retry', 'backup_range_retry.range_id', 'backup_range.id')
    .leftJoin('backup_range_check', 'backup_range_check.range_id', 'backup_range.id')
    .select<ReportRange[]>('backup_range.*', 'backup_range_retry.retry_job_id',
      'backup_range_check.checked_at', 'backup_range_check.reused', 'backup_range_check.failure').orderBy('id')
}

function rangeProgress(ranges: ReportRange[]) {
  const parents = new Set(ranges.map(row => row.parent_id))
  return ranges.map(range => {
    const expected = range.expected
    // 首批覆盖的子段没有单独查过总数。它和沿用历史的时段都不消耗列表请求。
    const fromParent = !range.reused && range.parent_id !== null && range.state === 'verified' && expected === null
    const unreadPage = range.state === 'pending' || range.retry_count > 0
    const pages = range.reused || fromParent ? 0 : range.next_page - Number(unreadPage)
    return {
      id: range.id, parentId: range.parent_id, kind: range.kind, state: range.state,
      startDate: range.start_date, endDate: range.end_date, pages,
      totalPages: range.reused || fromParent ? 0 : expected === null ? null : parents.has(range.id) ? pages
        : Math.max(1, pages, plannedPageCount(expected, range.initial_expected)),
      expected, observed: range.observed, issue: range.issue,
      ...(fromParent && { fromParent: true }),
      ...(range.checked_at && { checkedAt: range.checked_at }),
      ...(range.reused && { reused: true }),
      ...(range.failure && { failure: range.failure }),
      ...(range.retry_job_id && { retryJobId: range.retry_job_id }),
    }
  })
}

async function reportTarget(db: Knex, jobId: string, uid: string) {
  const job = await db('backup_target').join('backup_job', 'backup_job.id', 'backup_target.job_id')
    .where({ job_id: jobId, 'backup_target.account_uid': uid }).whereNot('backup_job.status', 'deleted').first('config')
  if (!job) throw Object.assign(new Error('备份任务或微博账号不存在'), { status: 404 })
  return job
}

export async function rangeReport(db: Knex, jobId: string, uid: string) {
  await reportTarget(db, jobId, uid)
  return { ranges: rangeProgress(await reportQuery(db, jobId, uid)) }
}

type LocalDay = { date: string; count: number; texts: number | null; articles: number | null; pending: number | null }

// 旧版普通备份把父子总数差异也记为核对失败。只在日历读取时还原已完整核对的子段，
// 即使只查看一个月，也要检查同一父段下其他月份的状态和去重数。
async function calendarSummaries(db: Knex, ranges: ReportRange[], verifyDaily: boolean) {
  const resolved: ReportRange[] = []
  if (verifyDaily) return resolved
  const parents = ranges.filter(row => row.state === 'mismatch' && !row.failure && row.issue.startsWith('分段合计 '))
  if (!parents.length) return resolved
  const children = await reportQuery(db, parents[0].job_id, parents[0].account_uid)
    .whereIn('parent_id', parents.map(row => row.id))
  for (const parent of parents) {
    const parts = children.filter(row => row.parent_id === parent.id).sort((a, b) => a.start_date.localeCompare(b.start_date))
    if (parts.length < 2 || parts[0].start_date !== parent.start_date || parts.at(-1).end_date !== parent.end_date) continue
    if (parts.some((part, i) => part.failure || part.expected === null || !['verified', 'limited', 'merged'].includes(part.state)
      || (i > 0 && Date.parse(part.start_date) !== Date.parse(parts[i - 1].end_date) + 86400000))) continue
    const expected = parts.reduce((sum, part) => sum + part.expected, 0)
    const observed = parts.reduce((sum, part) => sum + part.observed, 0)
    if (observed === parent.observed && expected !== parent.expected &&
        parent.issue === `分段合计 ${expected} 条，与首次查询的 ${parent.expected} 条不一致`) resolved.push(parent)
  }
  return resolved
}

export async function dailyReport(db: Knex, jobId: string, uid: string, period: string) {
  const job = await reportTarget(db, jobId, uid)
  const config: BackupTaskConfig = JSON.parse(job.config)
  const dates = datesInPeriod({ startDate: config.fetchStartDate, endDate: config.fetchEndDate }, period)
  const yearly = period.length === 4
  if (!dates.length) return yearly ? { days: [] } : { days: [], ranges: [] }
  const first = dates[0]
  const last = dates.at(-1)
  const { startAt, endAt } = rangeBounds(first, last)
  const key = { job_id: jobId, account_uid: uid }
  const { local, stats, ranges, summaries } = await db.transaction(async trx => {
    // 同一条转发可能有多层详情失败。按主微博归并后再关联，避免把本机条数重复计入。
    const details = trx('backup_detail').where(key)
      .where(query => query.whereIn('long_text', ['failed', 'pending']).orWhereIn('article', ['failed', 'pending']))
      .select('post_id', trx.raw("sum(long_text = 'failed') AS texts, sum(article = 'failed') AS articles, " +
        "max(long_text = 'pending' OR article = 'pending') AS pending"))
      .groupBy('post_id')
    const local = await trx('total_mblog').where({ account_uid: uid }).whereBetween('post_publish_at', [startAt, endAt])
      .leftJoin(details.as('details'), 'details.post_id', 'total_mblog.id')
      .select<LocalDay[]>(trx.raw("date(post_publish_at, 'unixepoch', '+8 hours') AS date, count(*) AS count, " +
        "sum(details.texts) AS texts, sum(details.articles) AS articles, sum(details.pending) AS pending"))
      .groupBy('date')
    const stats = await trx<DayCounts>('backup_day').where(key).whereBetween('date', [first, last])
    const ranges = await reportQuery(trx, jobId, uid).where('start_date', '<=', last).where('end_date', '>=', first)
    const summaries = await calendarSummaries(trx, ranges, config.verifyDaily)
    return { local, stats, ranges, summaries }
  })
  const localCounts = new Map(local.map(row => [row.date, row]))
  const byDay = new Map(stats.map(row => [row.date, row]))
  const calendar = ranges.map(row => summaries.includes(row) ? { ...row, state: 'merged' as const } : row)
  const leaves = countedRanges(calendar).sort((a, b) => a.start_date.localeCompare(b.start_date))
  let index = 0
  const days = dates.map((date): ReportDay => {
    while (index < leaves.length && leaves[index].end_date < date) index++
    const range = leaves[index]?.start_date <= date ? leaves[index] : undefined
    const stat = byDay.get(date)
    const counts = localCounts.get(date)
    const empty = range?.state === 'verified' && range.expected === 0
    const expected = empty ? 0 : stat?.expected ?? null
    const result: ReportDay = {
      date, expected, observed: stat?.observed ?? 0, localCount: counts?.count ?? 0, status: 'pending',
    }
    if (range?.state === 'verified') result.status = expected === null ? 'grouped' : 'verified'
    if (range?.state === 'limited') {
      result.status = expected === null ? 'grouped_limited' : 'limited'
      result.issue = range.issue
    }
    if (range?.state === 'mismatch') {
      result.status = 'mismatch'
      result.issue = yearly ? range.issue : range.failure || range.issue
    }
    if (yearly) {
      if (range?.checked_at != null) result.checkedAt = range.checked_at
      if (range?.reused) result.reused = true
    }
    if (yearly || summaries.some(parent => parent.start_date <= date && date <= parent.end_date)) {
      // 只标记有请求错误或详情失败记录的日期。任务中断不代表剩余时段都失败。
      const errors: string[] = []
      if (range?.failure) errors.push(range.failure)
      if (counts?.texts) errors.push('长文补全失败 ' + counts.texts + ' 条')
      if (counts?.articles) errors.push('文章补全失败 ' + counts.articles + ' 篇')
      if (errors.length) {
        result.status = 'failed'
        result.issue = [...errors, result.issue].filter(Boolean).join('，')
      } else if (counts?.pending && result.status !== 'mismatch') {
        result.status = 'pending'
        result.pendingDetails = counts.pending
      }
    }
    return result
  })
  return yearly ? { days } : { days, ranges: rangeProgress(ranges) }
}

async function insertRanges(db: Knex, jobId: string, uid: string, ranges: DateRange[], parentId: number | null = null) {
  for (let index = 0; index < ranges.length; index += 150) {
    await db('backup_range').insert(ranges.slice(index, index + 150).map(range => ({
      job_id: jobId, account_uid: uid, parent_id: parentId, kind: range.kind,
      start_date: range.startDate, end_date: range.endDate,
    })))
  }
}

function pendingPosts(db: Knex, jobId?: string | Knex.Raw) {
  // SQLite keeps the left side of CROSS JOIN as the outer loop. State polling
  // should look up the few pending details, not scan every archived post.
  const query = db('pending_detail').crossJoin('total_mblog', 'total_mblog.id', 'pending_detail.post_id')
  // 一条微博的正文和转发原文可以分别登记，用 EXISTS 保证只补抓、计数一次。
  if (jobId) query.whereExists(db('backup_detail').select('post_id').where({ job_id: jobId })
    .whereRaw('backup_detail.post_id = pending_detail.post_id')
    .whereRaw('backup_detail.account_uid = total_mblog.account_uid'))
  return query
}

export function pendingDetails(db: Knex, config: BackupTaskConfig, jobId?: string) {
  const { startAt, endAt } = rangeBounds(config.fetchStartDate, config.fetchEndDate)
  return pendingPosts(db, jobId).whereBetween('post_publish_at', [startAt, endAt])
}

// 和 scanProgress 一样，只核对登记过未补详情的任务。其他任务可能已将其补全。
export function incompleteJobIds(db: Knex) {
  return db('backup_detail_progress as progress')
    .crossJoin('backup_job as job', 'job.id', 'progress.job_id')
    .where('progress.pending_posts', '>', 0).where('job.status', 'complete')
    .whereRaw("coalesce(json_extract(job.config, '$.isSkipFetch'), 0) = 0")
    .whereExists(pendingPosts(db, db.ref('job.id')).select('pending_detail.post_id')
      .whereRaw(`date(post_publish_at, 'unixepoch', '+8 hours')
        BETWEEN json_extract(job.config, '$.fetchStartDate') AND json_extract(job.config, '$.fetchEndDate')`))
    .select('progress.job_id')
}

export async function scanProgress(db: Knex, jobId: string, config: BackupTaskConfig) {
  const ranges = await db<RangeRow>('backup_range').where({ job_id: jobId })
    .leftJoin('backup_range_check', 'backup_range_check.range_id', 'backup_range.id')
    .select<RangeRow[]>('backup_range.*', 'backup_range_check.reused')
    .orderByRaw(retryOrder, [Date.now()])
    .orderByRaw(planOrder).orderBy('end_date', 'desc')
  const byUid = new Map<string, RangeRow[]>()
  for (const range of ranges) {
    const list = byUid.get(range.account_uid) ?? []
    list.push(range)
    byUid.set(range.account_uid, list)
  }
  const details = await detailProgress(db, jobId)
  // 只有本任务登记的未补项才会影响其状态，后来的备份不会把已完成的任务改成失败。
  const pending = [...details.values()].some(info => info.pendingPosts)
    ? await pendingDetails(db, config, jobId).count({ count: '*' }).first()
    : undefined
  // 细分过程中已保存探测页。子时段逐步接管这些日期的计数，避免进度突然回到零。
  const planningCounts = new Map<string, number>()
  if (ranges.some(row => row.state === 'split')) {
    const totals = await db('backup_day').where({ job_id: jobId }).select('account_uid').sum({ received: 'observed' }).groupBy('account_uid')
    for (const row of totals) planningCounts.set(row.account_uid, Number(row.received))
  }
  const retry = ranges.find(row => row.state === 'pending' && row.retry_at > 0)
  return {
    pageRetry: retry && {
      uid: retry.account_uid, startDate: retry.start_date, endDate: retry.end_date,
      page: retry.next_page, retry: retry.retry_count, maxRetries: MAX_PAGE_RETRIES, retryAt: retry.retry_at,
    },
    pendingErrors: Number(pending?.count ?? 0),
    target(uid: string) {
      const plan = byUid.get(uid) ?? []
      const list = countedRanges(plan)
      const verified = list.filter(row => row.state === 'verified' || row.state === 'limited')
      const summary = details.get(uid)
      const mismatches = list.filter(row => row.state === 'mismatch')
      const current = list.find(row => row.state === 'pending') ?? mismatches[0]
      return {
        rangeStart: current?.start_date,
        rangeEnd: current?.end_date,
        nextPage: current?.next_page,
        endPage: current?.expected ? plannedPageCount(current.expected, current.initial_expected) : undefined,
        planning: list.some(row => row.state === 'pending' && row.next_page === 1 && planningKinds.includes(row.kind)),
        plannedRanges: list.length,
        verifiedRanges: verified.length,
        reusedRanges: verified.filter(row => row.reused).length,
        reportedIncomplete: verified.some(row => row.reused && row.expected === null),
        verifiedPosts: verified.reduce((total, row) => total + row.observed, 0),
        receivedPosts: planningCounts.get(uid) ?? list.reduce((total, row) => total + row.observed, 0),
        reportedPosts: plan.reduce((total, row) => total + (row.parent_id === null ? row.expected ?? 0 : 0), 0),
        longText: summary?.longText ?? { total: 0, completed: 0, failed: 0 },
        article: summary?.article ?? { total: 0, completed: 0, failed: 0 },
        pendingRanges: mismatches.length,
        failedListItems: list.reduce((sum, row) => sum + row.failed_items, 0),
      }
    },
  }
}

export async function resetMismatches(db: Knex, jobId: string) {
  const mismatches = db('backup_range').where({ job_id: jobId, state: 'mismatch' })
  await db('backup_target').where({ job_id: jobId }).whereIn('account_uid', mismatches.clone().select('account_uid'))
    .update({ stage: 'fetch' })
  // 列表没读完的时段保留前几页的 ID、每日统计和首批总数。其余核对异常仍需从头查。
  const interrupted = mismatches.clone().where('retry_count', '>', 0)
  await db('backup_range_check').whereIn('range_id', interrupted.clone().select('id')).update({ failure: '' })
  await interrupted.update({ state: 'pending', retry_count: 0, retry_at: 0 })
  await db('backup_day').where({ job_id: jobId }).whereExists(mismatches.clone().select('id')
    .whereRaw('backup_range.account_uid = backup_day.account_uid')
    .whereRaw('backup_day.date BETWEEN backup_range.start_date AND backup_range.end_date')).delete()
  // Only an in-place rescan replaces a conflicting subtree. A single-range
  // retry always writes to a new job and never resets the original plan.
  await db('backup_range').whereIn('parent_id', mismatches.clone().select('id')).delete()
  await db('backup_range_check').whereIn('range_id', mismatches.clone().select('id')).delete()
  await mismatches.update({ state: 'pending', next_page: 1, initial_expected: null, expected: null, observed: 0,
    failed_items: 0, day_progress: '{}', issue: '' })
}

async function recordPage(db: Knex, range: RangeRow, posts: Map<string, TypeMblog>, total: number) {
  const { job_id, account_uid: uid, start_date, end_date } = range
  // Child queries supersede the parent probe. Within a paged range SQLite's
  // RETURNING yields only newly inserted IDs, even after a restart.
  if (range.parent_id && range.next_page === 1) {
    await db('backup_day').where({ job_id, account_uid: uid }).whereBetween('date', [start_date, end_date]).delete()
  }
  const counts = new Map<string, number>()
  let added = 0
  if (posts.size) {
    const seen = await db('backup_seen').insert([...posts.keys()].map(post_id => ({ account_uid: uid, range_id: range.id, post_id })))
      .onConflict(['range_id', 'post_id']).ignore().returning('post_id')
    added = seen.length
    for (const { post_id } of seen) {
      const date = weiboDay(posts.get(post_id).created_timestamp_at)
      counts.set(date, (counts.get(date) ?? 0) + 1)
    }
  }
  const singleDay = start_date === end_date
  if (singleDay && !counts.size) counts.set(start_date, 0)
  if (!counts.size) return added
  const expected = singleDay || total === 0 ? total : null
  await db('backup_day').insert([...counts].map(([date, observed]) => ({ job_id, account_uid: uid, date, observed, expected })))
    .onConflict(['job_id', 'account_uid', 'date']).merge({ observed: db.raw('observed + excluded.observed'), expected })
  return added
}

// 权限占位和坏记录也占列表位置。只要出现新 ID 就继续，前后页有同一 ID 的正文时以正文为准。
async function advanceDay(db: Knex, range: RangeRow, pageCount: number, visible: Map<string, TypeMblog>,
  added: number, skipped: string[], failures: { postId?: string }[]): Promise<DayProgress> {
  const prior: DayProgress = JSON.parse(range.day_progress)
  const hidden = new Set(prior.hidden)
  const failed = new Set(prior.failed)
  const failedIds = failures.flatMap(item => item.postId ? [item.postId] : [])
  const ids = [...skipped, ...failedIds]
  let hasNewId = added > 0
  if (ids.length) {
    const saved = new Set(await db('backup_seen').where({ range_id: range.id }).whereIn('post_id', ids).pluck('post_id'))
    hasNewId ||= ids.some(id => !saved.has(id) && !hidden.has(id) && !failed.has(id))
    for (const id of skipped) if (!saved.has(id)) hidden.add(id)
    for (const id of failedIds) if (!saved.has(id)) failed.add(id)
  }
  for (const id of visible.keys()) {
    hidden.delete(id)
    failed.delete(id)
  }
  return {
    hidden: hidden.size ? [...hidden] : undefined,
    failed: failed.size ? [...failed] : undefined,
    missing: prior.missing?.filter(id => !visible.has(id)),
    stalled: range.next_page > pageCount && !hasNewId ? (prior.stalled ?? 0) + 1 : undefined,
  }
}

type RangeResult = { issue: string; recovery?: { unit: 'week' | 'day'; count: number; reason: string } }

// 正常翻完所有页后，单纯的数量缺口只作提示。保留父子计划，完成的节点释放临时 ID 集合。
async function finishRange(db: Knex, range: RangeRow, total: number, verifyDaily: boolean,
  merged?: { expected: number | null; observed: number }): Promise<RangeResult> {
  const seen = db('backup_seen').where({ range_id: range.id })
  const count = Number((await seen.clone().count({ count: '*' }).first()).count)
  const day: DayProgress = JSON.parse(range.day_progress)
  const hiddenCount = day.hidden?.length ?? 0
  let issue = ''
  let note = ''
  if (merged) {
    // 同一时间段按年和按月查询，微博给出的总数可能不同。只有全部子段成功，
    // 且子段去重后覆盖了父段已读各页的 ID，普通备份才允许用子段合计结算。
    const source = range.next_page > 1 ? '整段查询最高显示的' : '首次查询的'
    const difference = merged.expected === null || merged.expected === total
      ? '' : `分段合计 ${merged.expected} 条，与${source} ${total} 条不一致`
    if (count !== merged.observed) {
      issue = [difference, '首次查询与分段抓取的微博 ID 不一致'].filter(Boolean).join('，')
    } else if (difference && verifyDaily) {
      issue = difference
    } else if (difference) {
      note = difference + '。已核对整段查询返回的微博 ID，按分段合计显示。'
      total = merged.expected
    } else if (merged.expected === null && count !== total) {
      note = `整段查询显示 ${total} 条，实际找到 ${count} 条。首批已覆盖的日期没有单独查询总数。`
    }
  } else if (range.failed_items) {
    // 单条失败不能被最终总数碰巧相等掩盖。细分时由子段重新读取，不重复统计探测页。
    issue = `${range.failed_items} 条微博抓取失败，已跳过并保存其余记录。详见运行日志`
  } else if ((day.stalled ?? 0) >= MAX_STALLED_PAGES) {
    issue = `超出预计页数后连续 ${day.stalled} 页没有新的微博 ID，已停止翻页，尚未确认末页`
  } else if (range.issue) {
    // 翻页时只记下首次异常。全部页的唯一 ID 覆盖最高总数时，异常只作提示。
    note = `${range.issue}，微博最高显示 ${total} 条，去重后 ${count} 条`
    if (range.next_page < plannedPageCount(total)) {
      issue = `${note}。已达到本段翻页上限 ${range.next_page} 页，尚未读完`
    } else if (count !== total && count + hiddenCount !== total) {
      issue = note
    }
  }
  if (!issue && !merged && count > total) issue = `已读取 ${count} 条，超过微博显示的 ${total} 条`
  if (!issue && !merged && !verifyDaily) {
    const missing = range.parent_id ? (await missingAncestorIds(db, range))[0] : day.missing?.[0]
    if (missing) issue = `分段抓取未找到上级时段已返回的微博 ID ${missing}`
  }
  // 只拆尚无子段的异常范围。单日或已汇总的父段冲突留给手动重查，避免循环。
  const retry = issue && !merged && !verifyDaily
    ? splitAbnormalRange({ startDate: range.start_date, endDate: range.end_date }) : []
  const state = retry.length ? 'split' : issue ? 'mismatch' : merged ? 'merged' : count < total ? 'limited' : 'verified'
  const span = range.start_date === range.end_date ? range.start_date : `${range.start_date} 至 ${range.end_date}`
  if (state === 'limited') {
    const gap = total - count
    note = `${span} 已抓完全部列表页，差 ${gap} 条。`
    if (!hiddenCount) note += range.start_date === range.end_date ? '差额原因不明。' : '仅凭差额无法判断原因。'
    else {
      note += `列表明确提示 ${hiddenCount} 条无查看权限。`
      if (gap > hiddenCount) note += `其余 ${gap - hiddenCount} 条原因不明。`
    }
  }
  await db('backup_range').where({ id: range.id }).update({
    state, initial_expected: range.initial_expected, expected: total, observed: count,
    failed_items: merged ? 0 : range.failed_items, issue: issue || note,
    day_progress: '{}',
  })
  if (retry.length) {
    // 子段和断点随最后一页原子提交。保留已见 ID，全部子段完成后再合并去重。
    await insertRanges(db, range.job_id, range.account_uid, retry, range.id)
    return { issue: '', recovery: { unit: retry[0].kind === 'day' ? 'day' : 'week', count: retry.length, reason: issue } }
  }
  if (range.parent_id && !issue) {
    await db.raw(`INSERT OR IGNORE INTO backup_seen (account_uid, range_id, post_id)
      SELECT account_uid, ?, post_id FROM backup_seen WHERE range_id = ?`, [range.parent_id, range.id])
  }
  await seen.delete()
  if (!range.parent_id || issue) return { issue }

  // 跨年补查可能包含几百个周段，仅在最后一个子段完成时读取全组统计。
  const children = db('backup_range').where({ parent_id: range.parent_id })
  if (await children.clone().whereNotIn('state', ['verified', 'limited', 'merged']).first('id')) return { issue: '' }
  const siblings = await children.select('expected', 'observed')
  const parent = await db<RangeRow>('backup_range').where({ id: range.parent_id }).first()
  return finishRange(db, parent, parent.expected, verifyDaily, {
    // 首批覆盖的部分没有独立的微博总数，此时沿用整段查询给出的总数。
    expected: siblings.some(child => child.expected === null)
      ? null : siblings.reduce((n, child) => n + child.expected, 0),
    observed: siblings.reduce((n, child) => n + child.observed, 0),
  })
}

function descendingPage(posts: TypeMblog[]) {
  // 只有时间确实递减的列表才用于推断覆盖。过滤后不足 50 条也不能视为末页。
  return posts.length >= 2 && posts[0].created_timestamp_at > posts.at(-1).created_timestamp_at &&
    posts.every((post, i) => !('isTop' in post && post.isTop) && !('is_top' in post && post.is_top) &&
      (!i || posts[i - 1].created_timestamp_at >= post.created_timestamp_at))
}

async function saveCoveredRange(db: Knex, parent: RangeRow, covered: DateRange, posts: TypeMblog[], checkedAt: number) {
  // ID、每日条数和详情队列已由父段首批写入，不再重复登记，也不推算不可见微博的数量。
  const [{ id }] = await db('backup_range').insert({
    job_id: parent.job_id, account_uid: parent.account_uid, parent_id: parent.id,
    kind: covered.kind, start_date: covered.startDate, end_date: covered.endDate, state: 'verified',
    observed: posts.filter(post => post.created_timestamp_at >= covered.startAt).length,
  }).returning('id')
  await db('backup_range_check').insert({ account_uid: parent.account_uid, range_id: id, checked_at: checkedAt })
}

type PageError = { code?: string; reason?: string; httpStatus?: number; cause?: { code?: string; cause?: { code?: string } } }
const timeoutCodes = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])

async function retryPage(db: Knex, range: RangeRow, options: FetchOptions, error: PageError) {
  if (error?.code !== 'WEIBO_UNAVAILABLE') throw error
  const { httpStatus, reason, cause } = error
  // Node fetch 的连接超时可能比请求定时器更早触发，错误码在 TypeError.cause 上。
  const timeout = reason === 'timeout' || (reason === 'network' &&
    (timeoutCodes.has(cause?.code) || timeoutCodes.has(cause?.cause?.code)))
  if (!timeout && ![500, 502, 503, 504].includes(httpStatus)) throw error
  options.assertAccount()
  const { account_uid: uid, start_date: startDate, end_date: endDate, next_page: page } = range
  const message = timeout ? '请求超时' : '微博服务暂时不可用'
  const event = { uid, startDate, endDate, page, reason, httpStatus, message, maxRetries: MAX_PAGE_RETRIES }
  const retry = range.retry_count + 1
  if (retry <= MAX_PAGE_RETRIES) {
    const retryAt = Date.now() + PAGE_RETRY_DELAY_MS
    await db('backup_range').where({ id: range.id }).update({ retry_count: retry, retry_at: retryAt })
    options.onEvent?.({ event: 'page_retry_scheduled', ...event, retry, retryAt, delayMs: PAGE_RETRY_DELAY_MS })
    return
  }

  const failure = `第 ${page} 页${message}${timeout ? '' : `（HTTP ${httpStatus}）`}，已重试 ${MAX_PAGE_RETRIES} 次，仍未读完`
  await db.transaction(async trx => {
    options.assertAccount()
    // issue 还可能记录前几页的总数变动，接页后核对时仍需要它。
    await trx('backup_range').where({ id: range.id }).update({ state: 'mismatch', retry_at: 0 })
    await trx('backup_range_check').insert({ account_uid: uid, range_id: range.id, failure })
      .onConflict('range_id').merge({ failure })
  })
  options.onEvent?.({ event: 'page_retry_exhausted', ...event, retry: range.retry_count })
}

async function scanPage(db: Knex, range: RangeRow, fetcher: WorkbenchFetcher, options: FetchOptions, verifyDaily: boolean) {
  const { job_id, account_uid: uid, next_page: page } = range
  const dates: DateRange = {
    kind: range.kind, startDate: range.start_date, endDate: range.end_date,
    ...rangeBounds(range.start_date, range.end_date),
  }
  const event = { uid, startDate: dates.startDate, endDate: dates.endDate, page }
  options.onEvent?.({ event: 'page_started', ...event })
  let response: Awaited<ReturnType<WorkbenchFetcher['fetchWorkbenchPage']>>
  try {
    response = await fetcher.fetchWorkbenchPage(uid, {
      page, startAt: dates.startAt, endAt: dates.endAt,
    }, { ...options, allowPartialPage: true })
  } catch (error) {
    options.signal.throwIfAborted()
    return retryPage(db, range, options, error)
  }
  const { posts, total, skippedPostIds = [], failedItems = [], pageError } = response
  const checkedAt = Date.now()
  options.assertAccount()
  const singleDay = dates.startDate === dates.endDate
  const hasItems = posts.length > 0 || skippedPostIds.length > 0 || failedItems.length > 0
  const initialExpected = range.initial_expected ?? range.expected ?? total
  const expected = Math.max(range.expected ?? 0, total)
  const pageCount = plannedPageCount(expected, initialExpected)
  // 预计页数内即使整页为空也要继续。额外的空页仅用于确认结束，不计入已读页数。
  if (singleDay && page > 1 && page > pageCount && !hasItems) {
    const result = await db.transaction(async trx => {
      await trx('backup_range').where({ id: range.id }).update({ next_page: page - 1, retry_count: 0, retry_at: 0 })
      await trx('backup_range_check').where({ range_id: range.id }).update({ failure: '' })
      const last = { ...range, next_page: page - 1 }
      if (expected > range.expected) {
        await trx('backup_day').where({ job_id, account_uid: uid, date: dates.startDate }).update({ expected })
        last.issue ||= `第 ${page} 页微博总数从 ${initialExpected} 变为 ${expected}`
      }
      const finished = await finishRange(trx, last, expected, verifyDaily)
      options.assertAccount()
      return finished
    })
    options.onEvent?.({ event: 'day_end_confirmed', ...event, expected, observed: range.observed, ...result })
    return
  }
  const unique = new Map<string, TypeMblog>()
  const failures: { index?: number; postId?: string; field: string; issue: string }[] = [...failedItems]
  let duplicates = 0
  for (const post of posts) {
    const inRange = post.created_timestamp_at >= dates.startAt && post.created_timestamp_at <= dates.endAt
    if (post.user?.id !== uid || !inRange) {
      failures.push(post.user?.id !== uid
        ? { postId: post.id, field: 'user.id', issue: '微博作者与目标账号不符' }
        : { postId: post.id, field: 'created_at', issue: '微博发布时间超出查询范围' })
      continue
    }
    if (unique.has(post.id)) duplicates++
    unique.set(post.id, post)
  }

  if (failures.length) {
    options.onEvent?.({ event: 'list_item_failed', ...event, failedItems: failures, error: pageError,
      message: `${failures.length} 条微博抓取失败，已跳过，继续处理其余记录` })
  }
  const received = unique.size + duplicates
  const ids = [...unique.keys()]
  const saved = new Map<string, TypeMblog>()
  for (const row of await db('total_mblog').where({ account_uid: uid }).whereIn('id', ids).select('id', 'raw_json')) {
    saved.set(row.id, JSON.parse(row.raw_json))
  }
  const rows = [...unique.values()].filter(post => !saved.has(post.id)).map(post => archiveRow(uid, post))
  options.assertAccount()
  const children = page === 1 ? splitRange(dates, pageCount, verifyDaily) : []
  const { remaining, covered } = children.length && !verifyDaily && !duplicates && !skippedPostIds.length && !failures.length && descendingPage(posts)
    ? trimCoveredRanges(children, posts.at(-1).created_timestamp_at)
    : { remaining: children, covered: undefined }
  let observed = range.observed
  let result: RangeResult = { issue: '' }
  await db.transaction(async trx => {
    // Save summaries and the detail queue with the page. Slow article requests
    // can then be resumed without re-reading the timeline or losing this page.
    if (rows.length) {
      await trx('total_mblog').insert(rows.map(({ complete, ...row }) => row))
    }
    // 权限随登录账号和作者设置变化。只有列表实际再次返回这条微博时才重新核对，复用历史或补抓失败项时不重试。
    for (const post of saved.values()) {
      let recheck = false
      for (let part = post; part?.user; part = part.retweeted_status) {
        if (part.articleUnavailable !== true) continue
        delete part.articleUnavailable
        // 客户端限定的提示语只供阅读，重新核对时不能把它当作已取得的全文。
        if (part.article?.clientOnly) delete part.article
        recheck = true
      }
      if (recheck) await trx('total_mblog').where({ id: post.id }).update({
        raw_json: JSON.stringify(post), is_article: Number(!!post.article),
      })
    }
    const archived = ids.map(id => saved.get(id) ?? unique.get(id))
    await registerDetails(trx, job_id, uid, archived)
    const pending = archived.filter(post => !isComplete(post)).map(post => ({ account_uid: uid, post_id: post.id }))
    if (pending.length) await trx('pending_detail').insert(pending).onConflict('post_id').ignore()
    const added = await recordPage(trx, range, unique, expected)
    observed += added
    duplicates += unique.size - added
    const warning = range.issue || (total !== initialExpected ? `第 ${page} 页微博总数从 ${initialExpected} 变为 ${total}`
      : duplicates ? `第 ${page} 页存在重复的微博 ID` : '')
    const day = singleDay ? await advanceDay(trx, range, pageCount, unique, added, skippedPostIds, failures) : undefined
    // 即使总数偏小，单日仍按实际列表翻页。防止接口一直重复末页，或总数无限增长。
    const growingPastLimit = expected > range.expected && plannedPageCount(expected) > Math.max(page, pageCount)
    const readMore = singleDay && hasItems && (day.stalled ?? 0) < MAX_STALLED_PAGES && !growingPastLimit
    const progress = { initial_expected: initialExpected, expected, observed, failed_items: range.failed_items + failures.length,
      day_progress: day ? JSON.stringify(day) : '{}' }
    await trx('backup_target').where({ job_id, account_uid: uid }).increment({ pages_committed: 1, added_posts: rows.length })
    const current = trx('backup_range').where({ id: range.id })
    if (range.retry_count) await current.clone().update({ retry_count: 0, retry_at: 0 })
    if (page === 1) {
      await trx('backup_range_check').insert({ account_uid: uid, range_id: range.id, checked_at: checkedAt })
        .onConflict('range_id').merge({ checked_at: checkedAt, failure: '' })
    } else {
      await trx('backup_range_check').where({ range_id: range.id }).update({ failure: '' })
    }
    if (children.length) {
      await current.update({ state: 'split', ...progress })
      await insertRanges(trx, job_id, uid, remaining, range.id)
      if (covered) await saveCoveredRange(trx, range, covered, posts, checkedAt)
    } else if (page < pageCount || readMore) {
      await current.update({ next_page: page + 1, ...progress, issue: warning })
    } else {
      result = await finishRange(trx, { ...range, ...progress, issue: warning }, expected, verifyDaily)
    }
    options.assertAccount()
  })
  options.onEvent?.({ event: 'page_committed', ...event, total, initialExpected, expected, observed, duplicates,
    received, added: rows.length, ...result,
    ...(skippedPostIds.length > 0 && { skippedPostIds, skipReason: '作者设置了查看权限' }),
    plannedRanges: result.recovery?.count ?? remaining.length, pageCount: Math.max(page, pageCount),
    ...(covered && { coveredStartDate: covered.startDate, coveredEndDate: covered.endDate }) })
}

// 同一条原文可以先后出现在多个转发里，也可以独立入库。主键和 archived_quote 索引
// 直接指向已保存的全文，不复制一份缓存，也不必在任务重启后重新下载。
export async function reuseLongText(db: Knex, post: TypeMblog, options: Pick<FetchOptions, 'onEvent'> = {}) {
  for (let current = post; current?.user; current = current.retweeted_status) {
    if (!needsLongText(current) || !current.bid) continue
    const candidates = await db.raw(
      "SELECT raw_json AS json FROM total_mblog WHERE id = ? AND json_extract(raw_json, '$.longTextLoaded') = 1 " +
      "UNION ALL SELECT json_extract(raw_json, '$.retweeted_status') FROM total_mblog " +
      "WHERE is_retweet = 1 AND json_extract(raw_json, '$.retweeted_status.longTextLoaded') = 1 " +
      "AND json_extract(raw_json, '$.retweeted_status.id') = ? LIMIT 2", [current.id, current.id])
    const prefix = current.raw_text?.replace(/[\s\u200b.…]+$/u, '')
    for (const { json } of candidates) {
      const saved: TypeMblog = JSON.parse(json)
      if (saved.id !== current.id || saved.bid !== current.bid || saved.user?.id !== current.user.id ||
          saved.edit_count !== current.edit_count || !saved.text || needsLongText(saved)) continue
      if (prefix && !saved.raw_text?.startsWith(prefix)) continue
      setFullText(current, saved.text, saved.raw_text, saved.isMarkdown)
      options.onEvent?.({ event: 'longtext_reused', uid: post.user.id, postId: post.id, detailPostId: current.id })
      break
    }
  }
}

type ScanOptions = FetchOptions & {
  shouldYield(): boolean
  detailCursors: Map<string, string>
}

async function completeDetails(db: Knex, target: ScanTarget, config: BackupTaskConfig, fetcher: WorkbenchFetcher, options: ScanOptions) {
  const { job_id, account_uid: uid } = target
  // 默认补齐所选日期内其他任务未完成的详情。任务卡重试只处理原任务登记的微博。
  let cursor = ''
  while (true) {
    options.assertAccount()
    const missing = await pendingDetails(db, config, config.retryDetailOf)
      .where({ 'total_mblog.account_uid': uid }).where('post_id', '>', cursor)
      .whereNotExists(db('backup_detail').select('post_id').where({ job_id, account_uid: uid })
        .whereRaw('backup_detail.post_id = pending_detail.post_id'))
      .orderBy('post_id').limit(100).select('post_id', 'raw_json')
    if (!missing.length) break
    await registerDetails(db, job_id, uid, missing.map(row => JSON.parse(row.raw_json)))
    cursor = missing.at(-1).post_id
  }
  const articles = new ArticleCache(db, uid)
  cursor = options.detailCursors.get(uid) ?? ''
  while (true) {
    const pending = await pendingDetails(db, config, job_id)
      .where({ 'total_mblog.account_uid': uid }).where('post_id', '>', cursor)
      .orderBy('post_id').limit(50).select('post_id', 'raw_json')
    if (!pending.length) return true
    for (const record of pending) {
      options.assertAccount()
      if (options.shouldYield()) {
        // 让出队列后接着本轮的游标走，避免反复请求本轮已经失败的详情。
        options.detailCursors.set(uid, cursor)
        return false
      }
      options.onEvent?.({ event: 'detail_started', uid, postId: record.post_id })
      const post: TypeMblog = JSON.parse(record.raw_json)
      await reuseLongText(db, post, options)
      await articles.reuse(post, options)
      const row = await fetcher.fetchDetail(uid, post, {
        ...options,
        async savePartial(partial) {
          options.assertAccount()
          await db.transaction(async trx => {
            await trx('total_mblog').where({ id: record.post_id }).update({
              raw_json: JSON.stringify(partial), is_article: Number(!!partial.article),
            })
            await registerDetails(trx, job_id, uid, [partial])
          })
        },
      })
      options.assertAccount()
      const saved: TypeMblog = JSON.parse(row.raw_json)
      await db.transaction(async trx => {
        await trx('total_mblog').where({ id: record.post_id }).update({ raw_json: row.raw_json, is_article: row.is_article })
        await recordDetails(trx, job_id, uid, saved)
        if (row.complete) {
          await trx('pending_detail').where({ post_id: record.post_id }).delete()
          await trx('backup_target').where({ job_id, account_uid: uid }).increment('details_completed')
        }
      })
      articles.remember(saved)
      if (!row.complete) options.onEvent?.({ event: 'detail_pending', uid, postId: record.post_id })
      cursor = record.post_id
    }
  }
}

// 返回下次可运行的时间。0 表示让其他已到期的任务先执行，undefined 表示该账号已完成。
export async function scanTarget(db: Knex, target: ScanTarget, config: BackupTaskConfig,
  fetcher: WorkbenchFetcher, options: ScanOptions): Promise<number | undefined> {
  const { job_id, account_uid: uid } = target
  const key = { job_id, account_uid: uid }
  if (target.stage === 'pending') {
    const span = { startDate: config.fetchStartDate, endDate: config.fetchEndDate }
    const rebuild = config.fetchMode === 'rebuild'
    const { fresh, cached } = rebuild || config.verifyDaily
      ? { fresh: rebuild ? planInitialRanges(span) : planDailyRanges(span), cached: [] }
      : await planWithHistory(db, key, span, config.fetchMode === 'resume')
    options.assertAccount()
    const user = fresh.length || !await db('total_user').where({ account_uid: uid }).first('account_uid')
      ? (await fetcher.fetchWorkbenchUser(uid, options)).user : undefined
    options.assertAccount()
    if (rebuild && user?.account_uid !== uid) {
      throw Object.assign(new Error('无法核对重抓的博主，已保留本地档案'), { code: 'WEIBO_UNAVAILABLE', reason: 'profile_mismatch' })
    }
    await db.transaction(async trx => {
      // 核对登录和博主后，清理、建计划和推进阶段一次提交。恢复时从 fetch 继续，不会再清一次。
      if (rebuild) await resetAccount(trx, key)
      if (user) await trx('total_user').insert(user).onConflict('account_uid').merge()
      await saveHistory(trx, key, cached)
      await insertRanges(trx, job_id, uid, fresh)
      await trx('backup_target').where(key).update({ stage: 'fetch' })
      options.assertAccount()
    })
    if (rebuild) options.onEvent?.({ event: 'account_reset', uid, ...span })
    const reused = cached.filter(item => item.source.state !== 'pending')
    if (reused.length) options.onEvent?.({
      event: 'ranges_reused', uid, ...span, reusedRanges: reused.length,
      checkedAt: Math.max(...reused.map(item => item.source.checked_at)),
      remaining: fresh.map(({ startDate, endDate }) => ({ startDate, endDate })),
    })
    for (const item of cached) {
      if (item.source.state === 'pending') options.onEvent?.({
        event: 'range_resumed', uid, startDate: item.startDate, endDate: item.endDate,
        page: item.source.next_page, previousJobId: item.source.job_id,
      })
    }
  }
  if (target.stage !== 'details') {
    while (true) {
      // 先查大段的首批，再查细分段和后续页。空段和有内容的页面都与断点一起提交。
      const range = await db<RangeRow>('backup_range').where({ ...key, state: 'pending' })
        .orderByRaw(retryOrder, [Date.now()])
        .orderByRaw(planOrder)
        .orderBy('end_date', 'desc').first()
      if (!range) break
      options.assertAccount()
      if (range.retry_at > Date.now()) return range.retry_at
      try {
        await scanPage(db, range, fetcher, options, config.verifyDaily)
      } catch (error) {
        if (!options.signal.aborted && error.code !== 'LOGIN_REQUIRED') {
          const failure = error.message || '读取微博列表失败'
          await db('backup_range_check').insert({ account_uid: uid, range_id: range.id, failure })
            .onConflict('range_id').merge({ failure })
        }
        throw error
      }
      if (options.shouldYield()) return 0
    }
    await db('backup_target').where(key).update({ stage: 'details' })
  }

  if (!await completeDetails(db, target, config, fetcher, options)) return 0
  options.detailCursors.delete(uid)
  await db('backup_target').where(key).update({ stage: 'complete' })
}
