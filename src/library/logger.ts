import fs from 'node:fs'
import path from 'node:path'
import winston from 'winston'
import PathConfig from '~/src/config/path.js'
import {
  createStructuredLogRecord,
  LogLevel,
  sanitizeLogValue,
  serializeLogError,
  StructuredLogEntry,
  StructuredLogRecord,
} from '~/src/shared/logging/log_contract.js'
import { getLogCorrelationContext } from '~/src/shared/runtime/log_correlation_context.js'
import {
  ApplicationError,
  ApplicationFailureKind,
  classifyApplicationError,
} from '~/src/shared/error/application_error.js'

export type { StructuredLogEntry, StructuredLogRecord }

class Logger {
  private static lastWriteFailure = ''
  private static lastWriteError: ApplicationError | undefined
  private static loggerMap = new Map<string, winston.Logger>()

  private static formatLocalDate(triggerAt: string): string {
    const date = new Date(triggerAt)
    const pad = (value: number) => `${value}`.padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }

  private static formatArgument(...argumentList: unknown[]): string {
    const triggerAt = new Date().toISOString()
    const content = argumentList.map((item) => {
      const safeItem = sanitizeLogValue(item)
      if (typeof safeItem === 'string') {
        return safeItem
      }
      try {
        return JSON.stringify(safeItem)
      } catch {
        return '[Unserializable]'
      }
    }).join(' ')
    return `${triggerAt}: ${content}`
  }

  private static getLogger(filePath: string): winston.Logger | undefined {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      const resolvedPath = path.resolve(filePath)
      const cached = Logger.loggerMap.get(resolvedPath)
      if (cached !== undefined) return cached
      const fileTransport = new winston.transports.File({
        filename: resolvedPath,
        level: 'debug',
        maxsize: 20 * 1024 * 1024,
        maxFiles: 5,
        tailable: true,
        options: { flags: 'a' },
      })
      fileTransport.on('error', (error) => Logger.captureWriteFailure(error, resolvedPath))
      const logger = winston.createLogger({
        level: 'debug',
        format: winston.format.json(),
        transports: [fileTransport],
        exitOnError: false,
      })
      Logger.loggerMap.set(resolvedPath, logger)
      return logger
    } catch (error) {
      Logger.captureWriteFailure(error, filePath)
      return undefined
    }
  }

  private static captureWriteFailure(error: unknown, filePath: string): void {
    Logger.lastWriteError = classifyApplicationError(error, ApplicationFailureKind.LOG_WRITE, {
      message: `无法写入日志：${filePath}`,
      details: { diagnosticPath: filePath },
    })
    Logger.lastWriteFailure = Logger.lastWriteError.message
    // 日志失败不能递归记录，也不能覆盖原始业务错误。
    console.error(`[Logger] 写入日志失败: ${Logger.lastWriteFailure}`)
  }

  private static write(record: StructuredLogRecord, logPath: string): void {
    const requestSource = record.details?.requestSource
    const fileName = record.stage === 'ipc' || requestSource === 'weibo_page'
      ? `ipc-${Logger.formatLocalDate(record.triggerAt)}.log`
      : record.source === 'frontend'
        ? `frontend-${Logger.formatLocalDate(record.triggerAt)}.log`
        : `runtime-${Logger.formatLocalDate(record.triggerAt)}.log`
    const logger = Logger.getLogger(path.resolve(logPath, fileName))
    if (logger === undefined) return
    logger.log({ ...record, level: record.level, message: record.message })
    Logger.clearLastWriteError()
  }

  static log(...argumentList: unknown[]): void {
    const content = argumentList.map((item) => Logger.formatArgument(item)).join(' ')
    Logger.event({ level: LogLevel.INFO, message: content })
    console.log(content)
  }

  static warn(...argumentList: unknown[]): void {
    const content = argumentList.map((item) => Logger.formatArgument(item)).join(' ')
    Logger.event({ level: LogLevel.WARN, message: content })
  }

  static event(entry: StructuredLogEntry, logPath = PathConfig.logPath): StructuredLogRecord {
    const correlation = getLogCorrelationContext()
    const record = createStructuredLogRecord({
      ...entry,
      traceId: entry.traceId ?? correlation.traceId,
      runId: entry.runId ?? correlation.runId,
      jobId: entry.jobId ?? correlation.jobId,
    })
    Logger.write(record, logPath)
    if (record.level === LogLevel.ERROR || record.level === LogLevel.WARN) {
      console.warn(Logger.formatArgument(
        `[${record.stage ?? 'runtime'}/${record.status ?? record.level}] ${record.message}`,
        {
          errorCode: record.errorCode,
          errorMessage: record.error?.message,
          details: record.details,
        },
      ))
    }
    return record
  }

  static serializeError(error: unknown) {
    return serializeLogError(error)
  }

  static getLastWriteFailure(): string {
    return Logger.lastWriteFailure
  }

  static getLastWriteError(): ApplicationError | undefined {
    return Logger.lastWriteError
  }

  private static clearLastWriteError(): void {
    Logger.lastWriteFailure = ''
    Logger.lastWriteError = undefined
  }
}

export default Logger
