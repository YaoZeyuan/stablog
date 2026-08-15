import { afterEach, describe, expect, it, vi } from 'vitest'
import RequestConfig from '../../src/config/request.js'
import Http from '../../src/library/http/index.js'

describe('公共 HTTP 客户端', () => {
  const originalCookie = RequestConfig.cookie

  afterEach(() => {
    RequestConfig.cookie = originalCookie
    vi.restoreAllMocks()
  })

  it('在发起请求时注入最新公共 Cookie 与用户代理', async () => {
    RequestConfig.cookie = 'SUB=_runtime_cookie'
    const getSpy = vi.spyOn(Http.rawClient, 'get').mockResolvedValue({
      data: { ok: 1 },
      status: 200,
    } as never)

    await Http.get('https://weibo.com/ajax/profile/info', { params: { uid: '1' } })

    expect(getSpy).toHaveBeenCalledWith(
      'https://weibo.com/ajax/profile/info',
      expect.objectContaining({
        headers: expect.objectContaining({
          cookie: 'SUB=_runtime_cookie',
          'user-agent': RequestConfig.ua,
        }),
      }),
    )
  })

  it('允许显式会话 Cookie 覆盖公共配置并返回完整响应', async () => {
    RequestConfig.cookie = 'SUB=_default_cookie'
    const expectedResponse = { data: 'html', status: 200 }
    const getSpy = vi.spyOn(Http.rawClient, 'get').mockResolvedValue(expectedResponse as never)

    const response = await Http.getResponse('https://m.weibo.cn/n/test', {
      headers: { cookie: 'SUB=_session_cookie' },
    })

    expect(response).toBe(expectedResponse)
    expect(getSpy.mock.calls[0]?.[1]?.headers).toMatchObject({ cookie: 'SUB=_session_cookie' })
  })
})
