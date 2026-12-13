import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { parse } from 'parse5'
import { createArchivePreview } from '../../dist/workbench/archive-preview.js'

const require = createRequire(import.meta.url)
const previous = process.env.STABLOG_DSH_DATA_DIR
await mkdir('tmp', { recursive: true })
const root = await mkdtemp(resolve('tmp', 'repost-media-'))
process.env.STABLOG_DSH_DATA_DIR = root
test.after(async () => {
  if (previous == null) delete process.env.STABLOG_DSH_DATA_DIR
  else process.env.STABLOG_DSH_DATA_DIR = previous
  await rm(root, { recursive: true, force: true })
})
const Weibo = require('../../dist/view/weibo.js').default
const Generator = require('../../dist/command/generate/base.js').default
const generator = new Generator()
generator.workingDirectory = root
await mkdir(join(root, 'image'))
const { resourcePath, imgCachePath } = require('../../dist/config/path.js').default
const preview = createArchivePreview(resourcePath, imgCachePath, 'test')
const cover = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
const fid = '1034:1234567890123456'
const video = { type: 'video', object_id: fid, page_pic: { url: cover }, media_info: { duration: 65 } }
const link = { href: 'https://video.weibo.com/show?fid=' + fid, target: '_blank', rel: 'noopener noreferrer' }

test('未知媒体时长显示 -:-，同一视频可复用外层时长，零秒与整分整点正常显示', async () => {
  for (const [duration, label] of [[undefined, '-:-'], [null, '-:-'], ['', '-:-'], [0, '00:00'], [60, '01:00'], [3600, '1:00:00']]) {
    const post = repost({}, { page_info: { ...video, media_info: { duration } } })
    for (const html of [preview.render([post]), await generator.processContent(Weibo.render([post]))]) {
      assert.ok(html.includes(`class="card-video_during">${label}</div>`), label)
    }
  }
  const shared = repost({ page_info: video }, { page_info: { ...video, media_info: {} } })
  assert.match(Weibo.render([shared]), /class="card-video_during">01:05<\/div>/)
})

function repost(outer, original) {
  return {
    id: '1', user: { id: '42', screen_name: '转发者' }, created_timestamp_at: 1, text: '转发评语', ...outer,
    retweeted_status: { id: '2', user: { id: '43', screen_name: '原作者' }, text: '原博内容', ...original },
  }
}

function media(html) {
  const result = { outer: [], original: [] }
  const attrs = node => Object.fromEntries((node.attrs ?? []).map(({ name, value }) => [name, value]))
  function visit(node, scope) {
    if (node.tagName === 'article') scope = result.outer
    if (attrs(node).class === 'weibo-rp') scope = result.original
    if (scope && node.tagName === 'img') {
      const photo = { src: attrs(node).src }
      if (node.parentNode.tagName === 'a') photo.link = attrs(node.parentNode)
      scope.push(photo)
    }
    for (const child of node.childNodes ?? []) visit(child, scope)
  }
  visit(parse(html))
  return result
}

test('预览和导出均只在原博展示重复视频封面及单图，封面可跳转至微博视频', async () => {
  const picture = { pid: 'same', large: { url: cover } }
  for (const [outer, original, expected] of [
    [{ page_info: video }, { page_info: structuredClone(video) }, { src: cover, link }],
    [{ pics: [{ pid: 'same', large: { url: cover + '#small' } }] }, { pics: [picture] }, { src: cover }],
  ]) {
    const post = repost(outer, original)
    const before = structuredClone(post)
    const exported = await generator.processContent(Weibo.render([post]))
    for (const html of [preview.render([post]), exported]) {
      const target = { ...expected }
      if (html === exported) {
        target.src = media(html).original[0].src
        assert.match(target.src, /^\.\.\/image\/inline-[0-9a-f]+\.jpg$/)
      }
      assert.deepEqual(media(html), { outer: [], original: [target] })
      assert.ok(html.includes('转发评语') && html.includes('原博内容'))
    }
    assert.deepEqual(post, before)
  }
})

test('预览与电子书只在原博内展示同 ID 文章，不同 ID 即使内容相同也保留', async () => {
  const article = { title: '文章标题', content: '<p>文章正文</p>' }
  const card = id => ({ article, page_info: { type: 'article', object_id: '1022:' + id } })
  const original = card('2309404080000000000001')
  const post = repost({ ...original, article: { ...article, content: '<p>文章正文<img src="old.jpg"></p>' } }, original)
  for (const html of [preview.render([post]), await generator.processContent(Weibo.render([post]))]) {
    assert.equal(html.match(/weibo-article-container/g).length, 1)
    assert.match(html, /转发评语[\s\S]*weibo-rp[\s\S]*原博内容[\s\S]*文章标题[\s\S]*文章正文/)
  }
  const other = repost(card('2309404080000000000002'), original)
  assert.equal(Weibo.render([other]).match(/weibo-article-container/g).length, 2)
})

test('图片仅过滤与原博重合的部分，缺 ID 时忽略图床签名差异', () => {
  const photo = 'https://wx1.sinaimg.cn/large/photo.png'
  const post = repost({
    pics: [{ large: { url: photo + '?Expires=1' } }, { pid: 'extra', large: { url: cover } }],
  }, { pics: [{ large: { url: photo + '?Expires=2' } }] })
  assert.deepEqual(media(Weibo.render([post])), { outer: [{ src: cover }], original: [{ src: photo + '?Expires=2' }] })
})

test('视频 ID 不同即使封面相同也各自保留，非视频 ID 不生成跳转链接', () => {
  const other = { ...video, object_id: '1034:789' }
  const post = repost({ page_info: video }, { page_info: other })
  const otherLink = { ...link, href: 'https://video.weibo.com/show?fid=1034:789' }
  assert.deepEqual(media(Weibo.render([post])), {
    outer: [{ src: cover, link }], original: [{ src: cover, link: otherLink }],
  })
  const invalid = repost({ page_info: video }, { page_info: { ...video, object_id: '1034:123&other=1' } })
  assert.deepEqual(media(Weibo.render([invalid])), { outer: [{ src: cover, link }], original: [{ src: cover }] })
})

test('原博视频缺少封面或 ID 时可复用外层信息，原博不可见时保留外层媒体', () => {
  for (const original of [{ ...video, object_id: undefined }, { ...video, page_pic: undefined }]) {
    const post = repost({ page_info: video }, { page_info: original })
    assert.deepEqual(media(Weibo.render([post])), { outer: [], original: [{ src: cover, link }] })
  }
  const post = repost({ page_info: video }, { page_info: video, state: 7 })
  assert.deepEqual(media(Weibo.render([post])), { outer: [{ src: cover, link }], original: [] })
})
