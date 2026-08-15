import { afterEach, describe, expect, it, vi } from 'vitest'
import { invokeDesktop } from '../../client/src/library/desktop.js'

describe('前端 IPC 读取限频', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('一秒内复用相同路径配置和文件读取请求', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-15T00:00:00Z'))
    const invoke = vi.fn(async () => ({ ok: true as const, value: 'content' }))
    vi.stubGlobal('window', { stablog: { invoke, log: vi.fn() } })

    await Promise.all([
      invokeDesktop('get-file-content', { uri: 'D:/tmp/runtime-a.log' }),
      invokeDesktop('get-file-content', { uri: 'D:/tmp/runtime-a.log' }),
    ])
    expect(invoke).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date('2026-08-15T00:00:01.001Z'))
    await invokeDesktop('get-file-content', { uri: 'D:/tmp/runtime-a.log' })
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it('写入文件后立即失效对应的读取缓存', async () => {
    const invoke = vi.fn(async (channel: string) => ({ ok: true as const, value: channel === 'get-file-content' ? 'content' : true }))
    vi.stubGlobal('window', { stablog: { invoke, log: vi.fn() } })

    await invokeDesktop('get-file-content', { uri: 'D:/tmp/runtime-b.log' })
    await invokeDesktop('write-file-content', { uri: 'D:/tmp/runtime-b.log', content: '' })
    await invokeDesktop('get-file-content', { uri: 'D:/tmp/runtime-b.log' })

    expect(invoke).toHaveBeenCalledTimes(3)
  })
})
