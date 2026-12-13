import dayjs from 'dayjs'
import { SEARCH_PROFILE_PAGE_SIZE } from '../api/weibo-response.js'
import { weiboDay, weiboDayStart } from '../library/weibo-date.js'

const earliestDate = '2009-09-01'
const dateFormat = 'YYYY-MM-DD'

type DateSpan = { startDate: string; endDate: string }
export type DateRange = DateSpan & {
  kind: 'decade' | 'threeYear' | 'year' | 'halfYear' | 'quarter' | 'month' | 'segment' | 'day'
  startAt: number
  endAt: number
}

export function rangeBounds(startDate: string, endDate: string) {
  return { startAt: weiboDayStart(startDate), endAt: weiboDayStart(endDate) + 86400 - 1 }
}

function parseDay(value: string, label: string) {
  const day = dayjs.utc(value)
  if (!day.isValid() || day.format(dateFormat) !== value) {
    throw new TypeError(`${label}必须是有效的 YYYY-MM-DD 日期`)
  }
  return day
}

function parseSpan({ startDate, endDate }: DateSpan) {
  const start = parseDay(startDate, '抓取开始日期')
  const end = parseDay(endDate, '抓取结束日期')
  if (start.isAfter(end)) throw new RangeError('抓取结束日期不能早于开始日期')
  return { start, end }
}

export function normalizeFetchRange(start = '', end = '', nowMs = Date.now()): DateSpan {
  if (!Number.isFinite(nowMs) || !dayjs.utc(nowMs).isValid()) throw new TypeError('任务启动时间无效')
  const today = weiboDay(nowMs / 1000)
  const startDate = start === '' ? earliestDate : start
  const endDate = end === '' ? today : end
  parseSpan({ startDate, endDate })
  if (startDate < earliestDate) throw new RangeError(`抓取开始日期不能早于 ${earliestDate}`)
  if (endDate > today) throw new RangeError('抓取结束日期不能晚于今天（北京时间）')
  return { startDate, endDate }
}

function partition(span: DateSpan, kind: 'year' | 'month' | 'segment' | 'day'): DateRange[] {
  const { start, end } = parseSpan(span)
  const ranges: DateRange[] = []
  let cursor = start
  while (!cursor.isAfter(end)) {
    let boundary = cursor.endOf(kind === 'segment' ? 'month' : kind)
    if (kind === 'segment') {
      const lastDay = Math.min(Math.ceil(cursor.date() / 7) * 7, cursor.daysInMonth())
      boundary = cursor.date(lastDay).endOf('day')
    }
    const last = boundary.isAfter(end) ? end : boundary
    const startDate = cursor.format(dateFormat)
    const endDate = last.format(dateFormat)
    ranges.push({
      kind,
      startDate,
      endDate,
      ...rangeBounds(startDate, endDate),
    })
    cursor = last.startOf('day').add(1, 'day')
  }
  return ranges
}

export function planYearRanges(span: DateSpan) {
  return partition(span, 'year')
}

function combine(parts: DateRange[], kind: DateRange['kind']): DateRange {
  const first = parts[0]
  if (parts.length === 1) return first
  const last = parts.at(-1)
  return { kind, startDate: first.startDate, startAt: first.startAt, endDate: last.endDate, endAt: last.endAt }
}

// 从最新一年向前合并。首尾保留用户选中的日期，不能越过已复用的历史区间。
function groupYears(years: DateRange[], size: 10 | 3) {
  const ranges: DateRange[] = []
  for (let end = years.length; end > 0; end -= size) {
    const group = years.slice(Math.max(0, end - size), end)
    ranges.push(combine(group, group.length > 3 ? 'decade' : 'threeYear'))
  }
  return ranges.reverse()
}

export function planInitialRanges(span: DateSpan) {
  return groupYears(planYearRanges(span), 10)
}

function groupMonths(months: DateRange[], size: 6 | 3) {
  const ranges: DateRange[] = []
  for (let start = 0; start < months.length;) {
    const month = Number(months[start].startDate.slice(5, 7))
    const end = start + size - (month - 1) % size
    ranges.push(combine(months.slice(start, end), size === 6 ? 'halfYear' : 'quarter'))
    start = end
  }
  return ranges
}

export function planDailyRanges(span: DateSpan) {
  // Probe whole calendar years and months for emptiness. Partial months go
  // straight to daily requests, including a short interval across midnight.
  return planYearRanges(span).flatMap(year => {
    if (year.startDate.endsWith('-01-01') && year.endDate.endsWith('-12-31')) return [year]
    return partition(year, 'month').flatMap(month => {
      const full = month.startDate.endsWith('-01') && dayjs.utc(month.endDate).endOf('month').format(dateFormat) === month.endDate
      return full ? [month] : partition(month, 'day')
    })
  })
}

export function datesInPeriod(span: DateSpan, period: string): string[] {
  if (!/^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/.test(period)) {
    throw Object.assign(new Error('年份应为 YYYY，月份应为 YYYY-MM'), { status: 400 })
  }
  const year = period.length === 4
  const first = year ? period + '-01-01' : period + '-01'
  const last = year ? period + '-12-31' : dayjs.utc(first).endOf('month').format(dateFormat)
  const startDate = first < span.startDate ? span.startDate : first
  const endDate = last > span.endDate ? span.endDate : last
  // 日期字符串只用于枚举日历，按 UTC 零点递增，不受运行机器的夏令时影响。
  const dates: string[] = []
  const end = Date.parse(endDate)
  for (let time = Date.parse(startDate); time <= end; time += 86_400_000) {
    dates.push(new Date(time).toISOString().slice(0, 10))
  }
  return dates
}

// 50 个位置一页。目标是控制单段重扫成本，并非微博的分页上限。
const targetPages = 12

// 总数变化时按最高值翻页。最多比首页计划多读一段，避免末页不断后移。
// 单日和周段可能无法再拆，首页计划本身不受 12 页限制。
export function plannedPageCount(expected: number, initialExpected?: number | null) {
  const pages = Math.ceil(expected / SEARCH_PROFILE_PAGE_SIZE)
  return initialExpected == null ? pages : Math.min(pages, Math.ceil(initialExpected / SEARCH_PROFILE_PAGE_SIZE) + targetPages)
}

// 补查要完整覆盖异常时段，不能再从首批推断某几周已抓完。
// 用户所选日期或缓存边界可能截短任何层级，因此按实际天数选取下一层。
export function splitAbnormalRange(span: DateSpan): DateRange[] {
  if (span.startDate === span.endDate) return []
  const { start, end } = parseSpan(span)
  return partition(span, end.diff(start, 'day') < 7 ? 'day' : 'segment')
}

export function splitRange(range: DateRange, pageCount: number, verifyDaily = false): DateRange[] {
  if (range.startDate === range.endDate || range.kind === 'day' || range.kind === 'segment') return []
  if (pageCount === 0 || (!verifyDaily && pageCount <= targetPages)) return []
  // 直接翻页能复用首批。只有需要限制翻页深度时，才选能容纳当前页数的最粗一层。
  // 数据很密集时可直接从十年到年、从年到月，避免逐层重复查询。
  const parts = Math.ceil(pageCount / targetPages)
  if (!verifyDaily && range.startDate.slice(0, 4) !== range.endDate.slice(0, 4)) {
    const years = planYearRanges(range)
    const groups = groupYears(years, 3)
    return groups.length >= parts ? groups : years
  }
  const months = partition(range, 'month')
  if (verifyDaily) return months.length > 1 ? months : partition(range, 'day')
  if (months.length > 1) {
    for (const size of [6, 3] as const) {
      const groups = groupMonths(months, size)
      if (groups.length >= parts) return groups
    }
    return months
  }
  const segments = partition(range, 'segment')
  return segments.length > 1 ? segments : []
}

// 倒序首批跨过的整月无需重新查。月内按周拆分时，同样跳过整周。
// 最后一条所在的月（周）仍有可能跨页，保留它的全部查询范围。
export function trimCoveredRanges(children: DateRange[], oldestAt: number) {
  const last = children.at(-1)
  const boundary = children[0].kind === 'segment'
    ? children.find(item => item.endAt >= oldestAt).endDate
    : dayjs.utc(weiboDay(oldestAt)).endOf('month').format(dateFormat)
  if (boundary >= last.endDate) return { remaining: children }
  const startDate = dayjs.utc(boundary).add(1, 'day').format(dateFormat)
  const startAt = weiboDayStart(startDate)
  const remaining = children.filter(r => r.startDate <= boundary).map(r =>
    r.endDate <= boundary ? r : { ...r, endDate: boundary, endAt: startAt - 1 })
  const [covered] = planInitialRanges({ startDate, endDate: last.endDate })
  return { remaining, covered }
}
