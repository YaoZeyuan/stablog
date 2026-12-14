import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { dshAnalytics } from '../../website/.vitepress/dsh-analytics/build.mjs'

const site = 'https://stablog.yaozeyuan.online/'
const view = name => ({ type: 'stablog:pageview', view: name })

function buildPages(isProduction, ssr) {
  const plugin = dshAnalytics()
  const env = {
    VITE_VERCEL_OBSERVABILITY_BASEPATH: '/metrics',
    VITE_VERCEL_OBSERVABILITY_CLIENT_CONFIG: JSON.stringify({ analytics: { viewEndpoint: '/views' } }),
  }
  plugin.configResolved({ build: { ssr }, isProduction, env })
  const pages = []
  plugin.generateBundle.call({ emitFile(file) { pages.push(file) } })
  return pages
}

const pages = buildPages(true, false)

// 执行生产页面里的真实 SDK 代码。仅记录脚本注入和 SDK 队列，不加载远程脚本。
function openPage(page, { href = site + page.fileName, referrer = '', standalone = false } = {}) {
  const script = page.source.match(/<script>([\s\S]+)<\/script>/)[1]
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

test('只有生产客户端构建生成两个独立统计页面，共用同一份脚本', () => {
  assert.deepEqual(buildPages(false, false), [])
  assert.deepEqual(buildPages(true, true), [])
  assert.deepEqual(pages.map(page => page.fileName).sort(), ['dsh-analytics.html', 'electron-analytics.html'])
  assert.equal(pages[0].source, pages[1].source)
  assert.match(pages[0].source, /<meta name="referrer" content="no-referrer">/)
})

for (const host of ['dsh', 'electron']) {
  const page = pages.find(item => item.fileName === host + '-analytics.html')
  test(host + ' 预览域名、非指定路径、带参数、暴露来源或直接打开都不加载统计', () => {
    const url = site + page.fileName
    for (const options of [
      { href: 'http://localhost:4173/' + page.fileName },
      { href: site + 'preview/' + page.fileName }, { href: site + 'other-analytics.html' },
      { href: url + '?uid=1' }, { href: url + '#token' }, { href: url + '/' },
      { referrer: 'http://127.0.0.1:3210/' }, { standalone: true },
    ]) {
      const receiver = openPage(page, options)
      receiver.send(view('config'))
      assert.deepEqual(receiver.scripts, [])
      assert.deepEqual(receiver.queue(), [])
    }
  })

  test(host + ' 拒绝其他窗口、非本机工作台来源、任意路径和多余字段', () => {
    const receiver = openPage(page)
    receiver.send(view('config'), { source: {} })
    for (const origin of ['null', 'http://localhost:3210', 'https://127.0.0.1:3210',
      'http://127.0.0.1.example:3210', 'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536']) {
      receiver.send(view('config'), { origin })
    }
    for (const data of [null, 'config', {}, ['config'], { type: 'other', view: 'config' },
      view('constructor'), view('/dsh/jobs'), view('/electron/config'), view('jobs?id=1'), view(['logs']),
      { ...view('config'), url: 'private' }, { ...view('config'), host }]) {
      receiver.send(data)
    }
    assert.deepEqual(receiver.scripts, [])
    assert.deepEqual(receiver.queue(), [])
  })

  test(host + ' 只初始化一次，关闭自动统计，在专属路径下记录首次展示和实际切换', () => {
    const receiver = openPage(page)
    assert.deepEqual(receiver.scripts, [])
    for (const name of ['config', 'jobs', 'jobs', 'config', 'archives', 'logs']) receiver.send(view(name))
    assert.equal(receiver.scripts.length, 1)
    const [sdk] = receiver.scripts
    assert.equal(sdk.src, '/metrics/insights/script.js')
    assert.equal(sdk.dataset.viewEndpoint, '/views')
    assert.equal(sdk.dataset.disableAutoTrack, '1')
    const paths = ['config', 'jobs', 'config', 'archives', 'logs'].map(name => '/' + host + '/' + name)
    assert.deepEqual(receiver.queue(), paths.map(path => ['pageview', { route: path, path }]))
  })
}
