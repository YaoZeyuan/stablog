import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeFetchRange, planYearRanges, splitRange } from '../../dist/workbench/date-range.js'

function dates(ranges) {
  return ranges.map(({ startDate, endDate }) => [startDate, endDate])
}

function leaves(range) {
  const children = splitRange(range)
  return children.length ? children.flatMap(leaves) : [range]
}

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
  const months = splitRange(years[1])
  assert.deepEqual(dates(months), [
    ['2020-01-01', '2020-01-31'], ['2020-02-01', '2020-02-29'], ['2020-03-01', '2020-03-02'],
  ])
  assert.deepEqual(dates(splitRange(months[1])), [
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
  assert.deepEqual(splitRange(day), [])
  assert.equal(day.endAt - day.startAt + 1, 86400)
  const [week] = planYearRanges({ startDate: '2024-03-08', endDate: '2024-03-14' })
  assert.deepEqual(splitRange(week), [])
  const [partial] = planYearRanges({ startDate: '2024-03-06', endDate: '2024-03-09' })
  const segments = splitRange(partial)
  assert.deepEqual(dates(segments), [['2024-03-06', '2024-03-07'], ['2024-03-08', '2024-03-09']])
  assert.ok(segments.every(range => range.kind === 'segment'))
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
