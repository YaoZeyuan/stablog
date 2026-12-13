import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc.js'

dayjs.extend(utc)

// Since Weibo launched, Beijing has observed UTC+8 year-round. Work in UTC
// so a host's daylight saving transitions cannot change the archive day.
const beijingOffsetHours = 8

export function weiboDay(unixSeconds: number) {
  return dayjs.utc(unixSeconds * 1000).add(beijingOffsetHours, 'hour').format('YYYY-MM-DD')
}

export function weiboTime(unixSeconds: number) {
  return dayjs.utc(unixSeconds * 1000).add(beijingOffsetHours, 'hour').format('HH:mm')
}

export function weiboFileTime(unixSeconds: number) {
  return dayjs.utc(unixSeconds * 1000).add(beijingOffsetHours, 'hour').format('YYYY-MM-DD_HH-mm-ss')
}

export function weiboDayStart(date: string) {
  return dayjs.utc(date).subtract(beijingOffsetHours, 'hour').unix()
}
