import dayjs from 'dayjs'
import { weiboDay, weiboDayStart } from '../library/weibo-date.js'

const earliestDate = '2009-09-01'
const dateFormat = 'YYYY-MM-DD'

type DateSpan = { startDate: string; endDate: string }
export type DateRange = DateSpan & {
  kind: 'year' | 'month' | 'segment' | 'day'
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

function partition(span: DateSpan, kind: DateRange['kind']): DateRange[] {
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

export function splitRange(range: DateRange, verifyDaily = false): DateRange[] {
  if (range.startDate === range.endDate || range.kind === 'day' || range.kind === 'segment') return []
  if (range.kind === 'year') {
    const months = partition(range, 'month')
    if (months.length > 1) return months
  }
  if (verifyDaily) return partition(range, 'day')
  // Skip layers that would repeat the same query, including a single day.
  const segments = partition(range, 'segment')
  return segments.length > 1 ? segments : []
}
