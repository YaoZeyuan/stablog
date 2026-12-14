import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { dshAnalytics } from '../../website/.vitepress/dsh-analytics/build.mjs'

const url = 'https://stablog.yaozeyuan.online/dsh-analytics.html'
const view = name => ({ type: 'stablog:pageview', view: name })

function buildPage(isProduction, ssr) {
  const plugin = dshAnalytics()
  const env = {
    VITE_VERCEL_OBSERVABILITY_BASEPATH: '/metrics',
    VITE_VERCEL_OBSERVABILITY_CLIENT_CONFIG: JSON.stringify({ analytics: { viewEndpoint: '/views' } }),
  }
  plugin.configResolved({ build: { ssr }, isProduction, env })
  let asset
  plugin.generateBundle.call({ emitFile(file) { asset = file } })
  return asset
}

const page = buildPage(true, false)
const script = page.source.match(/<script>([\s\S]+)<\/script>/)[1]

// 执行生产页面里的真实 SDK 代码。仅记录脚本注入和 SDK 队列，不加载远程脚本。
function openPage({ href = url, referrer = '', standalone = false } = {}) {
  const scripts = []
  let listener
  const window = {
    parent: {},
    addEventListener(type, callback) {
      assert.equal(type, 'message')
      listener = callback
    },
  }
  if (standalone) window.parent = window
  const document = {
    referrer,
    head: { querySelector: () => null, appendChild: element => scripts.push(element) },
    createElement: () => ({ dataset: {} }),
  }
  runInNewContext(script, { window, document, location: { href } })
  return {
    scripts,
    queue: () => structuredClone(window.vaq ?? []),
    send: (data, options) => listener?.({ source: window.parent, origin: 'http://127.0.0.1:3210', data, ...options }),
  }
}

test('只有生产客户端构建生成独立页面，预览域名、带参数、暴露来源或直接打开都不加载统计', () => {
  assert.equal(buildPage(false, false), undefined)
  assert.equal(buildPage(true, true), undefined)
  assert.equal(page.fileName, 'dsh-analytics.html')
  assert.match(page.source, /<meta name="referrer" content="no-referrer">/)
  for (const options of [
    { href: 'http://localhost:4173/dsh-analytics.html' },
    { href: url + '?uid=1' }, { href: url + '#token' },
    { referrer: 'http://127.0.0.1:3210/' }, { standalone: true },
  ]) {
    const receiver = openPage(options)
    receiver.send(view('config'))
    assert.deepEqual(receiver.scripts, [])
    assert.deepEqual(receiver.queue(), [])
  }
})

test('拒绝其他窗口、非本机工作台来源、未知标签和多余字段', () => {
  const receiver = openPage()
  receiver.send(view('config'), { source: {} })
  for (const origin of ['null', 'http://localhost:3210', 'https://127.0.0.1:3210',
    'http://127.0.0.1.example:3210', 'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536']) {
    receiver.send(view('config'), { origin })
  }
  for (const data of [null, 'config', {}, ['config'], { type: 'other', view: 'config' },
    view('constructor'), view('/dsh/jobs'), view(['logs']), { ...view('config'), url: 'private' }]) {
    receiver.send(data)
  }
  assert.deepEqual(receiver.scripts, [])
  assert.deepEqual(receiver.queue(), [])
})

test('只初始化一次，关闭自动统计，沿用官网环境变量，按顺序记录首次展示和实际切换', () => {
  const receiver = openPage()
  assert.deepEqual(receiver.scripts, [])
  for (const name of ['config', 'jobs', 'jobs', 'config', 'archives', 'logs']) receiver.send(view(name))
  assert.equal(receiver.scripts.length, 1)
  const [sdk] = receiver.scripts
  assert.equal(sdk.src, '/metrics/insights/script.js')
  assert.equal(sdk.dataset.viewEndpoint, '/views')
  assert.equal(sdk.dataset.disableAutoTrack, '1')
  const paths = ['/dsh/config', '/dsh/jobs', '/dsh/config', '/dsh/archives', '/dsh/logs']
  assert.deepEqual(receiver.queue(), paths.map(path => ['pageview', { route: path, path }]))
})
