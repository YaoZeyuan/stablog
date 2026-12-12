import assert from 'node:assert/strict'
import test from 'node:test'
import { archiveSearchText } from '../../dist/library/archive-search-text.js'

const user = { id: '42', screen_name: '用户昵称' }
const blank = { body: '', quote: '', article: '', quoteArticle: '' }

test('检索只取可见正文，行内标签不断词，保留实体、换行和表情名称', () => {
  const post = {
    user, raw_text: '备份原文', text_raw: '其他文本', page_info: { page_url: '视频地址' },
    text: '<p>今<b>天</b>的<a href="https://example.org" title="属性">天气</a>&nbsp;&amp; &#x6e29;度</p>'
      + '晴<br>好<img alt="[允悲]" src="https://example.org/icon.png">'
      + '<img alt="配图说明" src="https://example.org/photo.jpg"><!-- 注释 -->'
      + '<script>脚本</script><style>样式</style><span hidden>隐藏</span>'
      + '<span style="display:none">隐藏</span><template>模板</template><svg><text>图标</text></svg>',
  }
  assert.deepEqual(archiveSearchText(post), { ...blank, body: '今天的天气 & 温度\n晴\n好[允悲]' })
})

test('纯文本长文保留字面量，未补全的摘要忽略展开控件和隐藏全文', () => {
  const text = '原样保留 <b>标签</b> 与 &amp;\n[允悲]'
  assert.deepEqual(archiveSearchText({
    user, text, longTextLoaded: true, raw_text: text,
    retweeted_status: { user, text: '摘要<span class="expand">展开</span>', isLongText: true, isMarkdown: true, raw_text: '未展示' },
  }), { ...blank, body: text, quote: '摘要' })
})

test('正文、转发、两篇文章分开提取，不加入封面、链接属性或嵌套转发', () => {
  const post = {
    user, text: '评论',
    article: { title: '标题', content: '<p>首段</p><div>次段</div>', cover_img: { image: { url: '封面' } } },
    retweeted_status: {
      user, text: '<a href="https://example.org">引用</a>',
      article: { title: '原文标题', content: '文章&#x6b63;文' },
      retweeted_status: { user, text: '不可见的嵌套转发' },
    },
  }
  assert.deepEqual(archiveSearchText(post), {
    body: '评论', quote: '引用', article: '标题\n首段\n次段', quoteArticle: '原文标题\n文章正文',
  })
})

test('原博已不可见时仅索引页面仍显示的提示', () => {
  for (const condition of [{ user, state: 7 }, { user, state: 8 }, { user: null }, { user: {} }]) {
    const quoted = {
      ...condition, text: '<span>已删除</span>', isMarkdown: true, raw_text: '被删正文',
      article: { title: '被删标题', content: '被删文章' },
    }
    assert.deepEqual(archiveSearchText({ user, text: '', retweeted_status: quoted }), { ...blank, quote: '已删除' })
  }
})

test('Markdown 只检索排版后的文字，兼容旧档案，链接目标和原始语法不会命中', () => {
  const text = '## 标题\n\n前**后**[链接](https://example.org/a) [允悲]\n\n> 引语'
  const quoted = { user, longTextLoaded: true, text: '<div class="markdown-body"><b>旧博文</b></div>' }
  assert.deepEqual(archiveSearchText({ user, text, isMarkdown: true, retweeted_status: quoted }), {
    ...blank, body: '标题\n前后链接 [允悲]\n引语', quote: '旧博文',
  })
})

test('只采用映射到正文的可见短链标题，转发可以复用外层链接', () => {
  const post = {
    user, text: '<a href="https://example.org">http://t.cn/abc</a>',
    url_struct: [
      { short_url: 'http://t.cn/abc', long_url: 'https://example.org', url_title: '微博正文' },
      { short_url: 'http://t.cn/def', long_url: 'https://example.org/other', url_title: '未显示的标题' },
    ],
    retweeted_status: { user, text: '请读 http://t.cn/abc' },
  }
  assert.deepEqual(archiveSearchText(post), { ...blank, body: 'http://t.cn/abc', quote: '请读 微博正文' })
})
