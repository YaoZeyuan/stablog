import dayjs from 'dayjs'
import type { Knex } from 'knex'
import { weiboDay } from '../library/weibo-date.js'
import { planInitialRanges, plannedPageCount, rangeBounds, type DateRange } from './date-range.js'

type Key = { job_id: string; account_uid: string }
type Span = Pick<DateRange, 'startDate' | 'endDate'>
type Source = Key & {
  id: number
  parent_id: number | null
  checked_at: number | null
  check_id: number | null
  failure: string | null
  kind: DateRange['kind']
  start_date: string
  end_date: string
  state: string
  next_page: number
  initial_expected: number | null
  expected: number | null
  observed: number
  failed_items: number
  day_progress: string
  issue: string
}
type Day = { date: string; expected: number | null; observed: number }
type Cached = Span & { source: Source; days: Day[] }

// 随单日断点保存，核对结束后清空。正文 ID 仍由 backup_seen 去重。
export type DayProgress = { hidden?: string[]; failed?: string[]; missing?: string[]; stalled?: number }

// 周段可能漏掉整月查到的 ID，因此按发布时间核对所有上级查询。
export async function missingAncestorIds(db: Knex,
  range: Pick<Source, 'id' | 'parent_id' | 'account_uid' | 'start_date' | 'end_date'>, limit = 1): Promise<string[]> {
  const { startAt, endAt } = rangeBounds(range.start_date, range.end_date)
  const missing = await db.raw(`WITH RECURSIVE ancestors(id) AS (
    SELECT ? UNION ALL SELECT r.parent_id FROM backup_range r JOIN ancestors a ON r.id = a.id
      WHERE r.parent_id IS NOT NULL
  )
  SELECT m.id FROM total_mblog m
    WHERE m.account_uid = ? AND m.post_publish_at BETWEEN ? AND ?
      AND NOT EXISTS (SELECT 1 FROM backup_seen WHERE range_id = ? AND post_id = m.id)
      AND EXISTS (SELECT 1 FROM ancestors a JOIN backup_seen s ON s.range_id = a.id WHERE s.post_id = m.id)
    LIMIT ?`, [range.parent_id, range.account_uid, startAt, endAt, range.id, limit])
  return missing.map((row: { id: string }) => row.id)
}

// ISO 日期用连续的整数下标分配，避免受运行机器时区和夏令时影响。
const dayNumber = (date: string) => Date.parse(date) / 86400000
const isoDate = (day: number) => new Date(day * 86400000).toISOString().slice(0, 10)

function historyEnd(checkedAt: number, fromMonthStart = false) {
  // 北京时间 3 月 31 日查过的记录，闰年从 2 月 29 日（含）起重查。
  const previous = dayjs.utc(weiboDay(checkedAt / 1000)).subtract(1, 'month')
  return dayNumber((fromMonthStart ? previous.startOf('month') : previous).format('YYYY-MM-DD'))
}

async function history(db: Knex, key: Key, span: Span) {
  const job = await db('backup_job').where({ id: key.job_id }).first('login_uid')
  if (!job?.login_uid) return []
  // 登录账号影响可见范围。排除沿用结果，避免刷新缓存时间。
  // 未发请求的子段只用来恢复原有分段边界。
  return db('backup_range AS r')
    .join('backup_job AS j', 'j.id', 'r.job_id')
    .leftJoin('backup_range_check AS c', 'c.range_id', 'r.id')
    .where({ 'j.login_uid': job.login_uid, 'r.account_uid': key.account_uid })
    .where(q => q.where('c.reused', 0).orWhereNull('c.range_id'))
    .whereNot('r.job_id', key.job_id)
    .where('r.end_date', '>=', span.startDate).where('r.start_date', '<=', span.endDate)
    .select<Source[]>('r.*', 'c.checked_at', 'c.range_id AS check_id', 'c.failure')
    .orderByRaw('coalesce(c.checked_at, j.created_at), r.id')
}

// 跨任务接页要求查询边界完全相同，已提交的 ID 和每日计数也必须完整。
async function canContinuePage(db: Knex, source: Source, part: Span, days: Day[]) {
  if (part.startDate !== source.start_date || part.endDate !== source.end_date ||
      !source.expected || (part.startDate !== part.endDate && source.next_page > plannedPageCount(source.expected, source.initial_expected)) ||
      days.reduce((n, day) => n + day.observed, 0) !== source.observed) return false
  const seen = await db('backup_seen').where({ range_id: source.id, account_uid: source.account_uid })
    .count({ count: '*' }).first()
  return Number(seen.count) === source.observed
}

export async function planWithHistory(db: Knex, key: Key, span: Span, legacyResume = false) {
  const rows = await history(db, key, span)
  const fresh: DateRange[] = []
  const cached: Cached[] = []
  if (!rows.length) return { fresh: planInitialRanges(span), cached }

  const first = dayNumber(span.startDate)
  const length = dayNumber(span.endDate) - first + 1
  // 旧版断点续传按账号统一回溯到上月初。默认任务按每个时段的实查日期往前一个月。
  const latest = legacyResume ? rows.reduce((last, row) => Math.max(last, row.checked_at ?? 0), 0) : 0
  const refreshFrom = latest ? historyEnd(latest, true) - first : undefined
  const coverage = new Array<Source | undefined>(length)
  const byId = new Map(rows.map(row => [row.id, row]))
  const byParent = new Map<number, Source[]>()
  // 新查询覆盖同一天的旧查询。父子统计冲突时，不能把子段单独算作成功。
  for (const row of rows) {
    if (row.parent_id !== null) {
      const children = byParent.get(row.parent_id) ?? []
      children.push(row)
      byParent.set(row.parent_id, children)
    }
    if (row.check_id === null) continue
    let parent = byId.get(row.parent_id)
    while (parent && parent.state !== 'mismatch') parent = byId.get(parent.parent_id)
    if (parent || row.state === 'merged') continue
    const start = Math.max(0, dayNumber(row.start_date) - first)
    const end = Math.min(length, dayNumber(row.end_date) + 1 - first)
    const cutoff = row.checked_at ? refreshFrom ?? historyEnd(row.checked_at) - first : start
    // 自动接续历史页码。跨入重查窗口的未完时段从头查，避免拆成两段重复请求首页。
    // 上次已经跳过失败项时，新任务重查该段，避免从后续页接续时漏掉失败项。
    const continuation = row.state === 'pending' && !row.failed_items && row.next_page > 1 && end <= cutoff
    const reusable = !row.failure && (continuation || ['verified', 'limited', 'split'].includes(row.state))
    coverage.fill(undefined, start, end)
    if (reusable && start < cutoff) coverage.fill(row, start, Math.min(end, cutoff))
  }

  // 只复制命中日期的本次统计，不把数据库中其他任务存过的微博加进来。
  const sources = [...new Set(coverage.filter(row => row && row.state !== 'split'))]
  const jobs = [...new Set(sources.map(row => row.job_id))]
  const counts = new Map<string, Day>()
  for (let i = 0; i < jobs.length; i += 500) {
    const days = await db('backup_day').where('account_uid', key.account_uid).whereIn('job_id', jobs.slice(i, i + 500))
      .whereBetween('date', [span.startDate, span.endDate]).select('job_id', 'date', 'observed', 'expected')
    for (const { job_id, ...day } of days) counts.set(job_id + ':' + day.date, day as Day)
  }
  for (let start = 0; start < length;) {
    const source = coverage[start]
    let end = start + 1
    while (end < length && coverage[end] === source) end++
    const startDate = isoDate(first + start)
    const endDate = isoDate(first + end - 1)
    const part = { startDate, endDate }
    if (!source) {
      fresh.push(...planInitialRanges(part))
    } else if (source.state === 'split') {
      // 直接读取首次查询时选定的子段。按页数跳级后，仅凭父段日期无法还原边界。
      for (const child of byParent.get(source.id) ?? [source]) {
        const from = child.start_date < startDate ? startDate : child.start_date
        const to = child.end_date > endDate ? endDate : child.end_date
        if (from <= to) fresh.push({ kind: child.kind, startDate: from, endDate: to, ...rangeBounds(from, to) })
      }
    } else {
      const days: Day[] = []
      for (let i = start; i < end; i++) {
        const count = counts.get(source.job_id + ':' + isoDate(first + i))
        if (count) days.push(count)
      }
      if (source.state === 'pending' && !await canContinuePage(db, source, part, days)) {
        fresh.push(...planInitialRanges(part))
      } else {
        cached.push({ ...part, source, days })
      }
    }
    start = end
  }
  return { fresh, cached }
}

export async function saveHistory(db: Knex, key: Key, cached: Cached[]) {
  const checks: { account_uid: string; range_id: number; checked_at: number; reused: number }[] = []
  const days: Day[] = []
  let pages = 0
  for (let offset = 0; offset < cached.length; offset += 80) {
    const batch = cached.slice(offset, offset + 80)
    const rows = batch.map(({ startDate, endDate, source, days: stats }) => {
      days.push(...stats)
      const full = startDate === source.start_date && endDate === source.end_date
      // 截取区间时无法把整段的微博总数分摊到单日。空区间是唯一的例外。
      const expected = full || source.expected === 0 ? source.expected : null
      return {
        ...key, kind: source.kind, start_date: startDate, end_date: endDate,
        next_page: source.state === 'pending' ? source.next_page : 1,
        day_progress: source.state === 'pending' ? source.day_progress : '{}',
        initial_expected: full ? source.initial_expected : null,
        expected, observed: stats.reduce((n, day) => n + day.observed, 0), state: source.state,
        issue: full ? source.issue : source.state === 'limited' ? '原时段仅能读取部分可见微博。' : '',
      }
    })
    const inserted = await db('backup_range').insert(rows).returning(['id', 'start_date'])
    const ids = new Map(inserted.map(row => [row.start_date, row.id]))
    for (const { startDate, source } of batch) {
      const rangeId = ids.get(startDate)
      const pending = source.state === 'pending'
      checks.push({ account_uid: key.account_uid, range_id: rangeId, checked_at: source.checked_at, reused: pending ? 0 : 1 })
      if (pending) {
        // 跨任务时子段成为独立时段。把上级见过、当天还没读到的 ID 一并交给新断点。
        if (source.parent_id && source.start_date === source.end_date) {
          const missing = await missingAncestorIds(db, source, -1)
          if (missing.length) await db('backup_range').where({ id: rangeId })
            .update({ day_progress: JSON.stringify({ ...JSON.parse(source.day_progress), missing }) })
        }
        // 保留原任务的断点。新任务翻完后独立结算，释放自己的临时 ID。
        await db.raw(`INSERT INTO backup_seen (account_uid, range_id, post_id)
          SELECT account_uid, ?, post_id FROM backup_seen WHERE range_id = ? AND account_uid = ?`,
          [rangeId, source.id, key.account_uid])
        pages += source.next_page - 1
      }
    }
  }
  if (pages) await db('backup_target').where(key).increment('pages_committed', pages)
  for (let i = 0; i < checks.length; i += 240) await db('backup_range_check').insert(checks.slice(i, i + 240))
  for (let i = 0; i < days.length; i += 180) await db('backup_day').insert(days.slice(i, i + 180).map(day => ({ ...key, ...day })))
}
