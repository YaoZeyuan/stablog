import dayjs from 'dayjs'
import _ from 'lodash'
import DATE_FORMAT from '../constant/date_format'
import PathConfig from '../config/path'
import fs from 'fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { inspect } from 'node:util'

const jobLog = new AsyncLocalStorage<(level: string, message: string) => void>()

class Logger {
  private static formatArgument (...arg: Array<any>) {
    const triggerAt = dayjs().format(DATE_FORMAT.DISPLAY_BY_MILLSECOND)
    const message = arg.map(value => _.isString(value) ? value : inspect(value, {
      depth: null, maxStringLength: null, maxArrayLength: null,
    })).join(' ')
    return `${triggerAt}: ${message}`
  }

  static forJob<T>(write: (level: string, message: string) => void, work: () => T) {
    return jobLog.run(write, work)
  }

  private static write(level: 'log' | 'warn', args: unknown[]) {
    const message = Logger.formatArgument(...args)
    const record = jobLog.getStore()
    if (record) return record(level, message)
    fs.appendFileSync(PathConfig.runtimeLogUri, message + '\n')
    console[level](message)
  }

  static log(...args: unknown[]) {
    Logger.write('log', args)
  }

  static warn(...args: unknown[]) {
    Logger.write('warn', args)
  }
}

export default Logger
