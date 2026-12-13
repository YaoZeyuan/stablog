import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { parseFragment } from 'parse5'

const require = createRequire(import.meta.url)
const { imageElements, renderWeiboText } = require('../../dist/library/archive-image-markup.js')
const { emotionUrl, emotionSource, readEmotion } = require('../../dist/library/weibo-emotions.js')

test('清单中的每个名称和原图都对应完整的内置图片，别名共用同一文件', () => {
  const aliases = require('../../dist/library/weibo-emotions.json')
  const checked = new Set()
  for (const [key, names] of Object.entries(aliases)) {
    const path = key.startsWith('/') ? key : '/t4/appstyle/expression/ext/normal/' + key
    const source = emotionSource('https://face.t.sinajs.cn' + path)
    assert.ok(source, key)
    for (const name of names) {
      assert.equal(emotionUrl(name), source, name)
      assert.ok(renderWeiboText(name).includes(source), name)
    }
    if (checked.has(source)) continue
    checked.add(source)
    const bytes = readEmotion(source)
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
    const extension = { '89504e': 'png', '474946': 'gif', ffd8ff: 'jpg' }[bytes.toString('hex', 0, 3)]
    assert.equal(source, '/emotions/' + hash + '.' + extension)
  }
  assert.ok(checked.size > 0)
})

function images(html) {
  return [...imageElements(parseFragment(html))].map(image =>
    Object.fromEntries(image.attrs.map(({ name, value }) => [name, value])))
}

test('内置表情匹配中英文、繁简和大小写别名，区分大小写代表不同图片的标签', () => {
  const png = /^\/emotions\/[a-f0-9]+\.png$/
  const gif = /^\/emotions\/[a-f0-9]+\.gif$/
  for (const label of ['[允悲]', '[NO]', '[绿丝带]', '[流浪地球3]', '[Travel]']) assert.match(emotionUrl(label), png)
  for (const label of ['[手套]', '[travel]']) assert.match(emotionUrl(label), gif)
  assert.equal(emotionUrl('[yunbei]'), emotionUrl('[允悲]'))
  assert.equal(emotionUrl('[NO]'), emotionUrl('[no]'))
  assert.equal(emotionUrl('[Travel]'), emotionUrl('[五一出遊]'))
  assert.equal(emotionUrl('[Travel]'), emotionUrl('[五一出游]'))
  assert.equal(emotionUrl('[travel]'), emotionUrl('[飞机_旧]'))
  assert.equal(emotionUrl('[未知表情_12345]'), undefined)
})

test('只替换正文中的已知表情，保留 HTML 属性、代码、未知标签和普通配图', () => {
  const html = renderWeiboText(`<a href="/[允悲]" title="[允悲]">文字[允悲][未知表情_12345]&#91;允悲&#93;</a>
    <pre><span>[允悲]</span></pre><code>[允悲]</code><custom-tag>[允悲]</custom-tag>
    <img alt="[允悲]" src="https://wx1.sinaimg.cn/large/post.jpg">`)
  assert.ok(html.includes('<a href="/[允悲]" title="[允悲]">文字'))
  assert.ok(html.includes('[未知表情_12345]'))
  assert.ok(html.includes('<pre><span>[允悲]</span></pre><code>[允悲]</code><custom-tag>[允悲]</custom-tag>'))
  const [first, second, photo] = images(html)
  assert.deepEqual(first, { class: 'wb-emoticon', alt: '[允悲]', src: emotionUrl('[允悲]') })
  assert.deepEqual(second, first)
  assert.deepEqual(photo, { alt: '[允悲]', src: 'https://wx1.sinaimg.cn/large/post.jpg' })
  assert.equal(renderWeiboText(html), html)
})

test('已有表情按新旧地址、alt 或 title 匹配本地资源，未知地址只保留文字', () => {
  const html = renderWeiboText(`<img src="//face.t.sinajs.cn/t4/appstyle/expression/ext/normal/65/201810_ybnew_mobile.png">
    <img data-src="https://face.t.sinajs.cn/emoji/pic/20261207194718/18_THE_WANDERING_EARTH_3.png">
    <img class="old" type="face" alt="[手套]" title="[手套]" src="/old.gif">
    <img type="wb" title="[允悲]" src="/wb.gif">
    <img alt="[未收录_12345]" src="https://face.t.sinajs.cn/emoji/pic/20261207194718/18_the_wandering_earth_3.png">
    <img type="face" title="[失效_12345]" src="https://face.t.sinajs.cn/unknown.gif">
    <img src="https://face.t.sinajs.cn/unknown.gif">`)
  const found = images(html)
  assert.deepEqual(found.map(img => img.src), ['[允悲]', '[流浪地球3]', '[手套]', '[允悲]'].map(emotionUrl))
  assert.ok(found.every(img => img.class.split(/\s+/).includes('wb-emoticon')))
  const old = found[2]
  assert.equal(old.class, 'old wb-emoticon')
  assert.equal(old.alt, '[手套]')
  assert.equal(old.title, '[手套]')
  assert.ok(html.includes('[未收录_12345]'))
  assert.ok(html.includes('[失效_12345]'))
  assert.doesNotMatch(html, /sinajs\.cn|data-src=|\/old\.gif|\/wb\.gif/)
})

test('摘要、原文、长文和文章共享预览与离线表情，纯文本仍转义，无图时恢复标签', async t => {
  const temp = resolve('tmp')
  await mkdir(temp, { recursive: true })
  const dir = await mkdtemp(join(temp, 'stablog-emoticons-'))
  const previous = process.env.STABLOG_DSH_DATA_DIR
  process.env.STABLOG_DSH_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.STABLOG_DSH_DATA_DIR
    else process.env.STABLOG_DSH_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  const { createArchivePreview } = await import('../../dist/workbench/archive-preview.js')
  const Weibo = require('../../dist/view/weibo.js').default
  const Generator = require('../../dist/command/generate/base.js').default
  const { resourcePath, imgCachePath } = require('../../dist/config/path.js').default
  const user = { id: '42', screen_name: '账号[允悲]' }
  const plain = '原文 <img src="bad"> & [允悲][允悲]\n下一行'
  const posts = [{
    id: '1', user, created_timestamp_at: 1, text: '摘要[允悲]<span class="expand">展开</span>',
    retweeted_status: { id: '2', user, text: plain, raw_text: plain, longTextLoaded: true },
  }, {
    id: '3', user, created_timestamp_at: 2, longTextLoaded: true,
    text: '<p>长文[允悲]</p><img type="face" alt="[失效表情]" src="https://face.t.sinajs.cn/unknown.png">',
    article: { title: '标题[允悲]', content: '<strong>文章[手套]</strong>' },
  }]
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('表情不得发起网络请求'))
  const preview = createArchivePreview(resourcePath, imgCachePath, 'test').render(posts)
  assert.ok(preview.includes('全文待补全'))
  assert.ok(preview.includes('原文 &lt;img src="bad"&gt; &amp; '))
  assert.ok(preview.includes('[失效表情]'))
  assert.doesNotMatch(preview, /展开|sinajs\.cn/)
  const faces = html => images(html).filter(image => image.class === 'wb-emoticon')
  const bundled = faces(preview)
  assert.deepEqual(bundled.map(image => image.alt), ['[允悲]', '[允悲]', '[允悲]', '[允悲]', '[手套]'])
  assert.ok(bundled.every(image => image.src === emotionUrl(image.alt)))
  assert.equal(network.mock.callCount(), 0)

  const generator = new Generator()
  generator.workingDirectory = dir
  await mkdir(join(dir, 'image'))
  const page = Weibo.render(posts)
  generator.imageQuilty = 'none'
  const textOnly = await generator.processContent(page)
  assert.deepEqual(images(textOnly), [])
  assert.ok(textOnly.includes('[允悲][允悲]\n下一行'))
  assert.ok(textOnly.includes('<p>长文[允悲]</p>[失效表情]'))
  assert.ok(textOnly.includes('<strong>文章[手套]</strong>'))
  assert.equal(network.mock.callCount(), 0)

  generator.imageQuilty = 'raw'
  const exported = await generator.processContent(page)
  const local = faces(exported)
  assert.deepEqual(local.map(image => image.alt), bundled.map(image => image.alt))
  assert.ok(local.every(image => image.src === '../image/emotion-' + basename(emotionUrl(image.alt)).replace(/\.gif$/, '.jpg')))
  const png = await readFile(join(dir, 'image', basename(local[0].src)))
  const frame = await readFile(join(dir, 'image', basename(local.at(-1).src)))
  assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a')
  assert.equal(frame.readUInt16BE(), 0xffd8)
  assert.equal(network.mock.callCount(), 0)
  assert.doesNotMatch(exported, /sinajs\.cn|\/emotions\//)
  assert.ok(exported.includes('[失效表情]'))
})
