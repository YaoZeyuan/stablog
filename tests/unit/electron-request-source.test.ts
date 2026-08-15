import { describe, expect, it } from 'vitest'
import {
  classifyElectronRequestSource,
  electronRequestSourceLabel,
} from '../../src/shared/logging/electron_request_source.js'

describe('Electron 网络请求来源标记', () => {
  it('将微博渲染窗口发起的微博请求标记为微博页面自身请求', () => {
    const source = classifyElectronRequestSource(20, 'https://m.weibo.cn/api/remind/unread', 10, 20)

    expect(source).toBe('weibo_page')
    expect(electronRequestSourceLabel(source)).toBe('微博页面自身请求')
  })

  it('将具有独立编号的微博 webview 请求标记为页面自身请求', () => {
    expect(classifyElectronRequestSource(5, 'https://m.weibo.cn/api/remind/unread', 1, 2))
      .toBe('weibo_page')
  })

  it('不把应用前端和主进程请求误标为微博页面请求', () => {
    expect(classifyElectronRequestSource(10, 'https://m.weibo.cn/api/test', 10, 20)).toBe('app_renderer')
    expect(classifyElectronRequestSource(undefined, 'https://m.weibo.cn/api/test', 10, 20)).toBe('main_process_or_unknown')
  })

  it('不把渲染窗口访问其他站点标记为微博页面请求', () => {
    expect(classifyElectronRequestSource(20, 'https://example.com/page', 10, 20)).toBe('main_process_or_unknown')
  })
})
