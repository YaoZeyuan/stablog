import assert from 'node:assert/strict'
import test from 'node:test'
import { parse } from 'parse5'
import { createArchivePreview } from '../../dist/workbench/archive-preview.js'
import { renderWeiboText } from '../../dist/library/archive-image-markup.js'

function links(node) {
  const items = (node.childNodes ?? []).flatMap(links)
  if (node.tagName === 'a') {
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]))
    if (attrs.href) items.unshift(attrs)
  }
  return items
}
const user = { id: '42', screen_name: '测试' }
const post = { id: '1', user, created_timestamp_at: 1, text: '转发' }
const video = 'https://video.weibo.com/show?fid=1034:123'
const icon = 'https://h5.sinaimg.cn/upload/2015/09/25/3/timeline_card_small_video_default.png'
const external = href => ({ href, target: '_blank', rel: 'noopener noreferrer' })

test('预览保留微博正文、视频图标及其标题的实际链接，剔除脚本和非网页地址', () => {
  const text = `<a target="_top" ping="https://bad.test" download onclick="bad()" href="https://weibo.com/12/34">
    <img class="icon-link" title="http://t.cn/AXH8i3yX" src="${icon}">微博正文</a>
    <a target="_blank" href="${video}"><img class="icon-link" title="http://t.cn/AXHYF6wv" src="${icon}">某人的微博视频</a>
    <a href="/u/123">用户</a><a href="//weibo.com/p/456">话题</a>
    <a href="javascript:bad()">无效</a><a href="file:///bad">无效</a><a href="sinaweibo://bad">无效</a>
    <a href="data:text/html,bad">无效</a><a href="https://user@bad.test/">无效</a>
    <a href="#">无效</a><a href="">无效</a>`
  const html = createArchivePreview('', '', 'test').render([{ ...post, retweeted_status: { ...post, id: '2', text } }])
  assert.deepEqual(links(parse(html)), ['https://weibo.com/12/34', video,
    'https://weibo.com/u/123', 'https://weibo.com/p/456'].map(external))
  assert.match(html, /<img class="icon-link"[^>]+src="\/archive-images\/[^"]+">微博正文<\/a>/)
  assert.match(html, /<img class="icon-link"[^>]+>某人的微博视频<\/a>/)
  assert.doesNotMatch(html, /bad|onclick|ping=|download|_top/)
})

test('长文可使用外层转发的短链映射，缺失或无效时保留可点击的短链', () => {
  const text = '原文 http://t.cn/AXHCeGvh。http://t.cn/test[允悲] https://t.cn/Other'
  const metadata = [
    { short_url: 'http://t.cn/AXHCeGvh', long_url: video, url_title: '视频 <演示>' },
    { short_url: 'http://t.cn/test', long_url: 'javascript:bad()', url_title: '伪造' },
  ]
  const html = createArchivePreview('', '', 'test').render([{ ...post, url_struct: metadata,
    retweeted_status: { ...post, id: '2', longTextLoaded: true, text, raw_text: text } }])
  assert.deepEqual(links(parse(html)), [video, 'http://t.cn/test', 'https://t.cn/Other'].map(external))
  assert.match(html, /视频 &lt;演示&gt;<\/a>。/)
  assert.doesNotMatch(html, /伪造|javascript:/)
  const existing = '<a href="https://weibo.com/12/34">http://t.cn/abc</a><code>http://t.cn/xyz</code>'
  assert.equal(renderWeiboText(existing), existing)
  assert.deepEqual(links(parse(renderWeiboText(text, true, metadata))), links(parse(html)))
})
