import assert from 'node:assert/strict'
import test from 'node:test'
import { WeiboAuthError } from '../../dist/workbench/auth.js'
import { resolveWeiboTargets } from '../../dist/workbench/weibo-targets.js'

const task = (...inputs) => ({ configList: inputs.map(uid => ({ uid })), isSkipFetch: true })
const withoutNetwork = {
  cookieHeader: () => assert.fail('numeric targets must not use cookies'),
  request: () => assert.fail('numeric targets must not make requests'),
}

function profileResponse(url, status = 200) {
  const response = new Response(null, { status })
  return Object.defineProperty(response, 'url', { value: url })
}

test('workbench accepts and deduplicates UIDs and numeric desktop and mobile profiles offline', async () => {
  const input = task('00123', 'https://www.weibo.com/u/123?from=a,b', 'https://weibo.com/u/321/home',
    'http://m.weibo.cn/u/456?x=1', 'm.weibo.cn/profile/789')
  const config = await resolveWeiboTargets(input, withoutNetwork)
  assert.deepEqual(config, task('123', '321', '456', '789'))
})

test('workbench resolves named and vanity profiles through Weibo and reuses duplicate lookups', async () => {
  const calls = []
  const auth = {
    cookieHeader: () => '',
    async request(url) {
      calls.push(url.href)
      if (url.pathname.startsWith('/n/')) return profileResponse(url.href, 404)
      if (url.pathname === '/675415355') return profileResponse('https://m.weibo.cn/u/7654321098')
      return profileResponse(url.pathname === '/example' ? 'https://m.weibo.cn/u/123' : 'https://m.weibo.cn/profile/456')
    },
  }
  const config = await resolveWeiboTargets(task('https://weibo.com/example/home?x=1', 'www.weibo.com/n/测试账号',
    'https://weibo.com/n/%E6%B5%8B%E8%AF%95%E8%B4%A6%E5%8F%B7?track=2', '456', 'https://weibo.com/675415355'), auth)
  assert.deepEqual(config, task('123', '456', '7654321098'))
  assert.deepEqual(calls, [
    'https://m.weibo.cn/example?jumpfrom=weibocom',
    'https://m.weibo.cn/n/%E6%B5%8B%E8%AF%95%E8%B4%A6%E5%8F%B7?jumpfrom=weibocom',
    'https://m.weibo.cn/%E6%B5%8B%E8%AF%95%E8%B4%A6%E5%8F%B7?jumpfrom=weibocom',
    'https://m.weibo.cn/675415355?jumpfrom=weibocom',
  ])
})

test('workbench rejects malformed or non-Weibo input before issuing lookups', async () => {
  for (const url of ['https://weibo.com.example.org/u/123', 'https://weibo.com@127.0.0.1/u/123',
    'https://m.weibo.cn:4321/u/123', 'https://m.weibo.cn/status/123', 'https://weibo.com/n/a%2Fb', '0000']) {
    await assert.rejects(resolveWeiboTargets(task('https://weibo.com/example', url), withoutNetwork),
      { status: 400, message: '第 2 项的微博 UID 或主页链接无效' })
  }
})

test('workbench refuses to infer a UID from an unconfirmed redirect and reports login requirements', async () => {
  const input = task('https://weibo.com/example')
  await assert.rejects(resolveWeiboTargets(input, {
    cookieHeader: () => '',
    request: async () => profileResponse('https://weibo.com.example.org/u/123'),
  }), { status: 400, message: /无法从第 1 项/ })
  await assert.rejects(resolveWeiboTargets(input, {
    cookieHeader: () => '',
    request: async () => { throw new WeiboAuthError('LOGIN_REQUIRED', '请重新登录微博') },
  }), { status: 409, message: '无法解析第 1 项。请重新登录微博' })
})
