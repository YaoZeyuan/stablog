import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { parse, serialize } from 'parse5'
import fetchModule from '../../dist/command/fetch/customer.js'
import { createArchivePreview } from '../../dist/workbench/archive-preview.js'

const Weibo = createRequire(import.meta.url)('../../dist/view/weibo.js').default
const preview = createArchivePreview('', '', 'test')
const post = { id: '100', bid: 'Outer', user: { id: '42', screen_name: '测试' }, created_timestamp_at: 1 }
const attr = (node, name) => node.attrs?.find(item => item.name === name)?.value
const text = node => node.value ?? (node.childNodes ?? []).map(text).join('')

function byClass(node, name) {
  if (attr(node, 'class')?.split(/\s+/).includes(name)) return [node]
  return (node.childNodes ?? []).flatMap(child => byClass(child, name))
}

test('本地预览和电子书共用 Markdown 排版，原文按纯文本保留，代码内不替换表情', () => {
  const raw = [
    '## 写作笔记', '1. **观点**', '> 一段引文', '[链接](https://example.org/docs) [允悲]',
    '`[允悲]`', '[危险链接](javascript:bad)', '<script>bad()</script>',
  ].join('\n\n')
  const posts = [{ ...post, isMarkdown: true, text: raw, text_raw: raw }]
  for (const html of [Weibo.render(posts), preview.render(posts)]) {
    const [card] = byClass(parse(html), 'weibo-markdown')
    assert.match(text(card), /Markdown博文/)
    assert.match(text(card), /查看原文/)
    assert.equal(text(byClass(card, 'weibo-markdown-source')[0]), raw)
    const [body] = byClass(card, 'markdown-body')
    const markup = serialize(body)
    assert.match(markup, /<h2[^>]*>写作笔记<\/h2>/)
    assert.match(markup, /<ol[^>]*>[\s\S]*<strong>观点<\/strong>/)
    assert.match(markup, /<blockquote[^>]*>[\s\S]*一段引文/)
    assert.match(markup, /href="https:\/\/example\.org\/docs"/)
    assert.equal(byClass(body, 'wb-emoticon').length, 1)
    assert.match(markup, /<code>\[允悲\]<\/code>/)
    assert.doesNotMatch(html, /<script\b|href="javascript:/i)
  }
})

test('双层 Markdown 用一次详情查询补全，转发与原文的切换控件各自独立', async () => {
  const pending = { ...post, text: '摘要', isLongText: true }
  const quoted = { ...pending, id: '101', bid: 'Inner' }
  const calls = []
  const detail = (item, raw) => ({ idstr: item.id, mblogid: item.bid, isMarkdown: true, text: raw, text_raw: raw })
  const client = new fetchModule.default(async url => {
    calls.push(url.pathname)
    return Response.json({ ok: 1, ...detail(post, '**转发**'), retweeted_status: detail(quoted, '**原文**') })
  })
  const row = await client.fetchDetail(post.user.id, { ...pending, retweeted_status: quoted }, {
    signal: new AbortController().signal, async beforeRequest() {}, assertAccount() {},
  })
  assert.equal(row.complete, true)
  assert.deepEqual(calls, ['/ajax/statuses/show'])
  const page = parse(preview.render([JSON.parse(row.raw_json)]))
  const cards = byClass(page, 'weibo-markdown')
  assert.deepEqual(cards.map(card => text(byClass(card, 'weibo-markdown-source')[0])), ['**转发**', '**原文**'])
  const ids = cards.map(card => {
    const [input] = byClass(card, 'weibo-markdown-switch')
    const id = attr(input, 'id')
    assert.ok(id)
    assert.equal(attr(byClass(card, 'weibo-markdown-toggle')[0], 'for'), id)
    return id
  })
  assert.equal(new Set(ids).size, 2)
})

test('旧版 Markdown 存档仍能查看原文，普通博文和未展开摘要不误判', () => {
  const html = preview.render([
    { ...post, longTextLoaded: true, text: '<div class="markdown-body"><p><strong>旧文</strong></p></div>', raw_text: '**旧文**' },
    { ...post, id: '102', text: '**普通文字**' },
    { ...post, id: '103', text: '尚未展开', isLongText: true, isMarkdown: true },
  ])
  const page = parse(html)
  assert.equal(byClass(page, 'weibo-markdown').length, 1)
  assert.equal(text(byClass(page, 'weibo-markdown-source')[0]), '**旧文**')
  assert.match(html, /\*\*普通文字\*\*/)
  assert.match(html, /全文待补全/)
})
