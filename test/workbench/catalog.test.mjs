import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { parse } from 'parse5'

const require = createRequire(import.meta.url)
const renderCatalog = require('../../dist/view/catalog.js').default
const Weibo = require('../../dist/view/weibo.js').default
const day = (title, count = 1) => ({
  title,
  weiboList: Array.from({ length: count }, () => ({ user: { id: '123', screen_name: '四季手记' } })),
})

function elements(node) {
  return [node, ...(node.childNodes ?? []).flatMap(elements)].filter(item => item.tagName)
}
const attr = (node, name) => node.attrs.find(item => item.name === name)?.value

test('日期页的导航显示相邻日期，卷首卷末没有越界链接，预览不带导航', () => {
  const post = { id: '123', created_timestamp_at: Date.parse('2025-01-02T12:00:00+08:00') / 1000, text: '出发' }
  const current = '2025-01-02'
  const before = '2024-12-28'
  const after = '2025-01-06'
  const navigation = options => elements(parse(Weibo.render([post], options))).find(n => n.tagName === 'nav')
  assert.equal(navigation(), undefined)
  for (const [previous, next] of [[before, after], [undefined, after], [before, undefined], [undefined, undefined]]) {
    const nav = navigation({
      renderGuideLine: true,
      beforeRecord: previous && day(previous),
      nextRecord: next && day(next),
    })
    assert.equal(attr(nav, 'aria-label'), '按日期阅读')
    const actions = nav.childNodes.filter(n => n.tagName)
    assert.deepEqual(actions.map(n => attr(n, 'href')), [
      previous && './' + previous + '.html', '../index.html#day-' + current, next && './' + next + '.html',
    ])
    for (const [index, date] of [previous, current, next].entries()) {
      const action = actions[index]
      assert.ok(elements(action).some(n => n.tagName === 'svg' && attr(n, 'aria-hidden') === 'true'))
      if (date) {
        const time = elements(action).find(n => n.tagName === 'time')
        assert.equal(attr(time, 'datetime'), date)
        assert.equal(time.childNodes[0].value, date)
      } else {
        assert.equal(action.tagName, 'span')
        assert.equal(attr(action, 'aria-disabled'), 'true')
      }
    }
  }
})

test('离线目录只导航到本卷有微博的年月日，正文可按日期锚点返回', () => {
  const records = [day('2026-12-10', 5), day('2019-05-28'), day('2026-01-02', 2), day('2022-10-12', 0)]
  const html = renderCatalog('四季手记 · 微博整理', records)
  const nodes = elements(parse(html))
  const ids = nodes.map(node => attr(node, 'id')).filter(Boolean)
  assert.equal(ids.length, new Set(ids).size)
  const links = nodes.filter(n => n.tagName === 'a')
  const hrefs = links.map(n => attr(n, 'href'))
  for (const href of hrefs.filter(value => value.startsWith('#'))) assert.ok(ids.includes(href.slice(1)), href)
  assert.deepEqual(hrefs.filter(href => href.startsWith('#year-')), ['#year-2019', '#year-2026'])
  assert.deepEqual(hrefs.filter(href => href.startsWith('#month-')), ['#month-2019-05', '#month-2026-01', '#month-2026-12'])
  const dates = links.filter(node => attr(node, 'href').endsWith('.html'))
  assert.deepEqual(dates.map(node => attr(node, 'href')), ['./html/2019-05-28.html', './html/2026-01-02.html', './html/2026-12-10.html'])
  for (const node of dates) assert.equal(attr(node, 'href'), './html/' + attr(node, 'id').slice(4) + '.html')
  assert.equal(attr(dates.at(-1), 'aria-label'), '2026年12月10日，5条微博')
  assert.match(html, /UID 123/)
  assert.match(html, /2019-05-28 至 2026-12-10/)
  const summary = nodes.find(n => attr(n, 'class') === 'summary')
  assert.deepEqual(summary.childNodes.map(column => column.childNodes.map(n =>
    n.tagName === 'strong' ? n.childNodes[0].value : n.tagName ?? n.value)),
    [['3', '天', 'br', '发布过'], ['8', '条', 'br', '微博']])
  assert.equal(records[0].title, '2026-12-10')
})

test('月历从周一开始，闰日对齐周四，无微博的日期不生成链接', () => {
  const nodes = elements(parse(renderCatalog('月历', [day('2024-02-29', 3)])))
  const grid = nodes.find(node => attr(node, 'class') === 'dates')
  const cells = grid.childNodes.filter(node => node.tagName && node.tagName !== 'b')
  assert.equal(cells.length, 3 + 29)
  assert.ok(cells.slice(0, -1).every(node => node.tagName === 'span'))
  assert.equal(attr(cells.at(-1), 'id'), 'day-2024-02-29')
  assert.equal((cells.length - 1) % 7, 3)
})

test('目录只加载同卷样式，书名按文本显示，空卷无失效入口', () => {
  const title = '<script>alert(1)</script> & <img src="//example.invalid/">'
  const html = renderCatalog(title, [])
  const nodes = elements(parse(html))
  assert.equal(nodes.find(n => n.tagName === 'title').childNodes[0].value, title)
  assert.equal(nodes.find(n => n.tagName === 'h1').childNodes[0].value, title)
  assert.ok(!nodes.some(n => ['script', 'img', 'style', 'a'].includes(n.tagName)))
  assert.deepEqual(nodes.filter(n => n.tagName === 'link').map(n => attr(n, 'href')), ['./css/catalog.css'])
  const policy = nodes.find(n => attr(n, 'http-equiv') === 'Content-Security-Policy')
  assert.match(attr(policy, 'content'), /default-src 'none'/)
  assert.match(attr(policy, 'content'), /script-src 'none'/)
  assert.match(html, /本卷暂无微博/)
})
