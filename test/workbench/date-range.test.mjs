import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeFetchRange, planInitialRanges, planYearRanges, splitAbnormalRange, splitRange } from '../../dist/workbench/date-range.js'

function dates(ranges) {
  return ranges.map(({ startDate, endDate }) => [startDate, endDate])
}

function leaves(range) {
  const children = splitRange(range, 13)
  return children.length ? children.flatMap(leaves) : [range]
}

test('异常段按月内周界补查，首尾裁剪，七天以内直接按天，单日终止', () => {
  const weeks = splitAbnormalRange({ startDate: '2024-02-27', endDate: '2024-03-08' })
  assert.deepEqual(dates(weeks), [
    ['2024-02-27', '2024-02-28'], ['2024-02-29', '2024-02-29'],
    ['2024-03-01', '2024-03-07'], ['2024-03-08', '2024-03-08'],
  ])
  assert.ok(weeks.every((r, i) => r.kind === 'segment' && (!i || r.startAt === weeks[i - 1].endAt + 1)))
  assert.deepEqual(splitAbnormalRange(weeks[1]), [])
  assert.equal(splitAbnormalRange(weeks[2]).length, 7)
  const days = splitAbnormalRange({ startDate: '2024-02-28', endDate: '2024-03-01' })
  assert.equal(days.length, 3)
  assert.ok(days.every(r => r.kind === 'day' && r.startDate === r.endDate && !splitAbnormalRange(r).length))
})

test('defaults to all available days through the Beijing day of task creation', () => {
  const midnight = Date.parse('2024-02-29T00:00:00+08:00')
  assert.deepEqual(normalizeFetchRange(undefined, undefined, midnight - 1), {
    startDate: '2009-09-01', endDate: '2024-02-28',
  })
  assert.deepEqual(normalizeFetchRange('', '', midnight), {
    startDate: '2009-09-01', endDate: '2024-02-29',
  })
  assert.deepEqual(normalizeFetchRange('2024-02-29', '', midnight), {
    startDate: '2024-02-29', endDate: '2024-02-29',
  })
})

test('rejects invalid, reversed and out-of-bounds fetch dates', () => {
  const now = Date.parse('2024-03-01T23:59:59+08:00')
  for (const invalid of ['2023-02-29', '2024-02-30', '2024-2-29', ' 2024-02-29', '2024-02-29T00:00:00Z', 0, null]) {
    assert.throws(() => normalizeFetchRange(invalid, '', now), /开始日期/)
    assert.throws(() => normalizeFetchRange('', invalid, now), /结束日期/)
  }
  assert.throws(() => normalizeFetchRange('2009-08-31', '', now), /2009-09-01/)
  assert.throws(() => normalizeFetchRange('2024-03-01', '2024-02-29', now), /早于开始日期/)
  assert.throws(() => normalizeFetchRange('', '2024-03-02', now), /晚于/)
  assert.throws(() => normalizeFetchRange('', '', NaN), /启动时间/)
})

test('clips years, months and seven-day segments without gaps at leap day or midnight', () => {
  const years = planYearRanges({ startDate: '2019-12-30', endDate: '2020-03-02' })
  assert.deepEqual(dates(years), [['2019-12-30', '2019-12-31'], ['2020-01-01', '2020-03-02']])
  const months = splitRange(years[1], 13)
  assert.deepEqual(dates(months), [
    ['2020-01-01', '2020-01-31'], ['2020-02-01', '2020-02-29'], ['2020-03-01', '2020-03-02'],
  ])
  assert.deepEqual(dates(splitRange(months[1], 13)), [
    ['2020-02-01', '2020-02-07'], ['2020-02-08', '2020-02-14'], ['2020-02-15', '2020-02-21'],
    ['2020-02-22', '2020-02-28'], ['2020-02-29', '2020-02-29'],
  ])
  const segments = years.flatMap(leaves)
  assert.equal(segments.length, 12)
  assert.equal(segments[0].startAt, Date.parse('2019-12-30T00:00:00+08:00') / 1000)
  assert.equal(segments.at(-1).endAt, Date.parse('2020-03-02T23:59:59+08:00') / 1000)
  for (let i = 1; i < segments.length; i++) {
    assert.equal(segments[i - 1].endAt + 1, segments[i].startAt)
  }
})

test('skips identical parent and child queries for short ranges', () => {
  const [day] = planYearRanges({ startDate: '2024-03-01', endDate: '2024-03-01' })
  assert.deepEqual(splitRange(day, 13), [])
  assert.equal(day.endAt - day.startAt + 1, 86400)
  const [week] = planYearRanges({ startDate: '2024-03-08', endDate: '2024-03-14' })
  assert.deepEqual(splitRange(week, 13), [])
  const [partial] = planYearRanges({ startDate: '2024-03-06', endDate: '2024-03-09' })
  const segments = splitRange(partial, 13)
  assert.deepEqual(dates(segments), [['2024-03-06', '2024-03-07'], ['2024-03-08', '2024-03-09']])
  assert.ok(segments.every(range => range.kind === 'segment'))
})

test('从最新自然年向前合并，最多十年，稀疏区间不拆，密集时跳过不必要的层级', () => {
  const ranges = planInitialRanges({ startDate: '2009-09-01', endDate: '2026-12-12' })
  assert.deepEqual(dates(ranges), [['2009-09-01', '2016-12-31'], ['2017-01-01', '2026-12-12']])
  assert.deepEqual(splitRange(ranges[1], 0), [])
  assert.deepEqual(splitRange(ranges[1], 12), [])
  const groups = splitRange(ranges[1], 13)
  assert.deepEqual(dates(groups), [
    ['2017-01-01', '2017-12-31'], ['2018-01-01', '2020-12-31'],
    ['2021-01-01', '2023-12-31'], ['2024-01-01', '2026-12-12'],
  ])
  assert.deepEqual(groups.map(r => r.kind), ['year', 'threeYear', 'threeYear', 'threeYear'])
  assert.equal(splitRange(groups[1], 13).length, 3)
  assert.deepEqual(splitRange(ranges[1], 49), planYearRanges(ranges[1]))
  const partial = planInitialRanges({ startDate: '2023-12-31', endDate: '2024-01-01' })
  assert.equal(partial.length, 1)
  assert.equal(partial[0].kind, 'threeYear')
  const all = ranges.flatMap(leaves)
  assert.equal(all[0].startDate, '2009-09-01')
  assert.equal(all.at(-1).endDate, '2026-12-12')
  assert.equal(new Set(all.map(r => r.startAt)).size, all.length)
  for (let i = 1; i < all.length; i++) assert.equal(all[i - 1].endAt + 1, all[i].startAt)
})

test('整年按页数选择半年、季度或月份，裁剪后保持自然月边界，避免重复查询', () => {
  const [year] = planInitialRanges({ startDate: '2024-01-01', endDate: '2024-12-31' })
  const halves = splitRange(year, 24)
  assert.deepEqual(dates(halves), [['2024-01-01', '2024-06-30'], ['2024-07-01', '2024-12-31']])
  assert.ok(halves.every(r => r.kind === 'halfYear'))
  const quarters = splitRange(year, 25)
  assert.deepEqual(quarters, halves.flatMap(r => splitRange(r, 13)))
  assert.ok(quarters.every(r => r.kind === 'quarter'))
  const months = splitRange(year, 49)
  assert.equal(months.length, 12)
  assert.equal(months[1].endDate, '2024-02-29')
  assert.deepEqual(months, quarters.flatMap(r => splitRange(r, 13)))
  const [clipped] = planInitialRanges({ startDate: '2024-02-29', endDate: '2024-08-10' })
  assert.deepEqual(dates(splitRange(clipped, 25)), [
    ['2024-02-29', '2024-03-31'], ['2024-04-01', '2024-06-30'], ['2024-07-01', '2024-08-10'],
  ])
})

test('Beijing boundaries stay fixed across host time zones and daylight saving changes', t => {
  const original = process.env.TZ
  t.after(() => {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  })
  for (const zone of ['America/New_York', 'Asia/Shanghai', 'Pacific/Auckland']) {
    process.env.TZ = zone
    const range = normalizeFetchRange('2024-03-09', '', Date.parse('2024-03-10T16:00:00Z'))
    const [days] = planYearRanges(range)
    assert.equal(days.startAt, Date.parse('2024-03-08T16:00:00Z') / 1000)
    assert.equal(days.endAt, Date.parse('2024-03-11T15:59:59Z') / 1000)
  }
})
