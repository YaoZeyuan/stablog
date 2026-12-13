import assert from 'node:assert/strict'
import test from 'node:test'
import { renderMarkdownPost } from '../../dist/library/weibo-markdown-export.js'

const post = { id: '1', user: { id: '10', screen_name: '我' }, created_timestamp_at: 1 }
const image = 'https://wx3.sinaimg.cn/large/sample.jpg'
const video = 'https://video.weibo.com/show?fid=1034:1234'
const links = [
  { short_url: 'http://t.cn/picture', url_title: '查看图片', long_url: image },
  { short_url: 'http://t.cn/video', url_title: '作者的微博视频', long_url: video },
  { short_url: 'http://t.cn/news', url_title: '详细说明', long_url: 'https://example.org/news' },
]

test('Markdown 纯文本保留完整长文、表情和正文链接，不读取图片或视频', t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('纯文本导出不得访问网络'))
  const result = renderMarkdownPost({
    ...post, isLongText: true, longTextLoaded: true, text_raw: '摘要…',
    text: '完整长文<br>结尾 &amp; 补充信息<img alt="[允悲]" class="W_img_face" src="' + image + '">' +
      '<a href="' + image + '">查看图片</a><a href="' + video + '">作者的微博视频</a>' +
      '<video src="' + video + '">视频说明</video><script>隐藏代码</script> http://t.cn/news',
    pics: [{ large: { url: image } }], page_info: { type: 'video', page_url: video }, url_struct: links,
  })
  assert.equal(result, '完整长文\n结尾 & 补充信息[允悲] [详细说明](https://example.org/news)')
})

test('转发原文和两层微博文章都可阅读，纯文本长文按外层短链信息排除媒体', () => {
  const text = '原文 http://t.cn/picture http://t.cn/video http://t.cn/news'
  const result = renderMarkdownPost({
    ...post, text: '转发评论', url_struct: links,
    article: { title: '外层文章', content: '<p>开头</p><p>结束</p>' },
    retweeted_status: {
      ...post, id: '2', user: { id: '20', screen_name: '原作者' }, text, raw_text: text, longTextLoaded: true,
      article: { title: '原文标题', content: '<p>第一段</p><img alt="配图" src="' + image + '"><p><b>第二段</b></p>' },
    },
  })
  assert.match(result, /^转发评论\n\n### 外层文章\n\n开头\n\n结束/)
  assert.match(result, /> \*\*@原作者\*\*[\s\S]*> 原文\s+\[详细说明\]\(https:\/\/example\.org\/news\)/)
  assert.match(result, /> ### 原文标题[\s\S]*> 第一段[\s\S]*> \*\*第二段\*\*/)
  assert.doesNotMatch(result, /<\w|配图|sinaimg|微博视频|t\.cn/)
})

test('每条转发只在引用内输出共用文章，两条独立转发都保留上下文', () => {
  const id = '2309404736166309265587'
  const article = { title: '北京真大', content: '<p>新发现</p>' }
  const original = { ...post, text: '分享原文', article, page_info: { type: 'article', object_id: '1022:' + id } }
  for (const text of ['转发评论一', '转发评论二']) {
    const entry = { ...post, text, retweeted_status: original, article: { ...article, object_id: id } }
    const before = structuredClone(entry)
    assert.equal(renderMarkdownPost(entry), text + '\n\n> **@我**\n>\n> 分享原文\n>\n> ### 北京真大\n>\n> 新发现')
    assert.deepEqual(entry, before)
  }
})

test('旧档案缺少文章 ID 时须标题和内容都相同，不可见或缺正文的原博不能遮掉外层文章', () => {
  const article = { title: '同名', content: '外层正文' }
  const render = original => renderMarkdownPost({ ...post, text: '评论', article,
    retweeted_status: { ...post, text: '原博', article: { ...article }, ...original } })
  assert.equal(render({}).match(/外层正文/g).length, 1)
  assert.match(render({ article: { ...article, content: '另一篇' } }), /\n### 同名\n\n外层正文[\s\S]*> 另一篇/)
  for (const original of [{ user: null }, { state: 7 }, { state: 8 }, { article: { title: '同名', content: '' } }]) {
    assert.match(render(original), /^评论\n\n### 同名\n\n外层正文\n\n> /)
  }
})

test('Markdown 博文保留正文格式，移除引用式图片、视频链接和脚本', () => {
  const source = ['## 阅读笔记', '**看法** `[允悲]`', '> 引用', '[资料](https://example.org/source)',
    '![插图][pic]', '[pic]: https://example.org/resource', '[片段](' + video + ')',
    '<script>alert(1)</script>', '```js\nconst x = 1\n```'].join('\n\n')
  const result = renderMarkdownPost({ ...post, text: source, text_raw: source, isMarkdown: true })
  assert.match(result, /^## 阅读笔记[\s\S]*\*\*看法\*\* `\[允悲\]`[\s\S]*> 引用/)
  assert.match(result, /\[资料\]\(https:\/\/example\.org\/source\)/)
  assert.match(result, /```js\nconst x = 1\n```/)
  assert.doesNotMatch(result, /插图|片段|resource|video\.weibo|<script|alert/)
})

test('不可见的原文仅保留提示，正文不保留展开按钮或裸媒体 URL', () => {
  const result = renderMarkdownPost({
    ...post, text: '摘要 ' + image + '<span class="expand">展开</span>',
    retweeted_status: { ...post, state: 7, text: '原微博已删除', article: { title: '隐藏标题', content: '隐藏原文' } },
  })
  assert.equal(result, '摘要\n\n> 原微博已删除')
})
