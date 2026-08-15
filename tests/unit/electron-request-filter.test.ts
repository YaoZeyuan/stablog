import { describe, expect, it } from 'vitest'
import { shouldLogElectronSessionRequest } from '../../src/shared/logging/electron_request_filter.js'

describe('Electron Session 请求日志过滤', () => {
  it('只记录主窗口发起的请求', () => {
    expect(shouldLogElectronSessionRequest(1, 1)).toBe(true)
  })

  it('忽略 webview、隐藏窗口和 Service Worker 请求', () => {
    expect(shouldLogElectronSessionRequest(5, 1)).toBe(false)
    expect(shouldLogElectronSessionRequest(undefined, 1)).toBe(false)
    expect(shouldLogElectronSessionRequest(-1, 1)).toBe(false)
  })
})
