import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Logger from '../../src/library/logger.js'
import { LogLevel, LogStage, LogStatus } from '../../src/shared/logging/log_contract.js'
import { createTestSandbox, TestSandbox } from '../helpers/sandbox.js'
import { AppErrorCode, ServiceLevel } from '../../src/shared/error/application_error.js'

describe('结构化日志文件', () => {
  let sandbox: TestSandbox | undefined

  afterEach(() => {
    sandbox?.cleanup()
    sandbox = undefined
  })

  it('通过 Winston 只写入注入的临时后端日志目录', async () => {
    sandbox = createTestSandbox('logger')
    Logger.event({
      runId: 'run-log',
      stage: LogStage.INIT,
      status: LogStatus.SUCCESS,
      level: LogLevel.INFO,
      message: '初始化完成',
    }, sandbox.logPath)

    await vi.waitFor(() => {
      expect(fs.readdirSync(sandbox!.logPath).some((name) => /^runtime-\d{4}-\d{2}-\d{2}\.log$/.test(name))).toBe(true)
    })
    const fileList = fs.readdirSync(sandbox.logPath)
    const logPath = path.join(sandbox.logPath, fileList.find((name) => name.startsWith('runtime-'))!)
    await vi.waitFor(() => expect(fs.readFileSync(logPath, 'utf8').trim()).not.toBe(''))
    expect(JSON.parse(fs.readFileSync(logPath, 'utf8').trim())).toMatchObject({
      runId: 'run-log',
      eventCode: 'init.success',
    })
  })

  it('将前端事件写入独立的前端日志文件', async () => {
    sandbox = createTestSandbox('frontend-logger')
    Logger.event({
      source: 'frontend',
      stage: LogStage.RUNTIME,
      status: LogStatus.SUCCESS,
      level: LogLevel.DEBUG,
      message: '前端请求完成',
    }, sandbox.logPath)

    await vi.waitFor(() => {
      expect(fs.readdirSync(sandbox!.logPath).some((name) => /^frontend-\d{4}-\d{2}-\d{2}\.log$/.test(name))).toBe(true)
    })
  })

  it('将前后端 IPC 事件统一写入独立的 IPC 日志文件', async () => {
    sandbox = createTestSandbox('ipc-logger')
    Logger.event({
      source: 'backend',
      stage: LogStage.IPC,
      status: LogStatus.SUCCESS,
      level: LogLevel.INFO,
      message: 'IPC 请求完成',
    }, sandbox.logPath)
    Logger.event({
      source: 'frontend',
      stage: LogStage.IPC,
      status: LogStatus.START,
      level: LogLevel.DEBUG,
      message: '前端 IPC 请求开始',
    }, sandbox.logPath)

    await vi.waitFor(() => {
      const fileList = fs.readdirSync(sandbox!.logPath)
      expect(fileList.some((name) => /^ipc-\d{4}-\d{2}-\d{2}\.log$/.test(name))).toBe(true)
      expect(fileList.some((name) => name.startsWith('runtime-'))).toBe(false)
      expect(fileList.some((name) => name.startsWith('frontend-'))).toBe(false)
    })
  })

  it('将微博 webview 自身网络请求写入 IPC 日志文件', async () => {
    sandbox = createTestSandbox('webview-http-logger')
    Logger.event({
      source: 'backend',
      stage: LogStage.HTTP,
      status: LogStatus.SUCCESS,
      level: LogLevel.DEBUG,
      message: '微博页面自身请求完成',
      details: { requestSource: 'weibo_page', webContentsId: 5 },
    }, sandbox.logPath)

    await vi.waitFor(() => {
      const fileList = fs.readdirSync(sandbox!.logPath)
      expect(fileList.some((name) => name.startsWith('ipc-'))).toBe(true)
      expect(fileList.some((name) => name.startsWith('runtime-'))).toBe(false)
    })
  })

  it('日志目录不可写时安全降级且不抛出', () => {
    sandbox = createTestSandbox('logger-failure')
    const invalidDirectory = path.join(sandbox.rootPath, 'not-a-directory')
    fs.writeFileSync(invalidDirectory, 'file')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(() => Logger.event({ level: LogLevel.ERROR, message: '业务失败' }, invalidDirectory)).not.toThrow()
    expect(Logger.getLastWriteFailure()).not.toBe('')
    expect(Logger.getLastWriteError()).toMatchObject({
      code: AppErrorCode.LOG_WRITE_FAILED,
      serviceLevel: ServiceLevel.S3,
      stage: 'logging',
    })
  })
})
