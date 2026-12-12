import assert from 'node:assert/strict'
import test from 'node:test'
import { parse } from 'parse5'
import { createArchivePreview } from '../../dist/workbench/archive-preview.js'

function collect(node, tagName) {
  return [
    ...(node.tagName === tagName ? [Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]))] : []),
    ...(node.childNodes ?? []).flatMap(child => collect(child, tagName)),
  ]
}

const localImage = /^\/archive-images\/[a-f0-9]{64}$/

function previewPost(fields) {
  const preview = createArchivePreview('', '', 'synthetic-session')
  return parse(preview.render([{
    id: '4201', mid: '4201', user: { id: '42', screen_name: '合成账号' }, created_timestamp_at: 1735689600, ...fields,
  }]))
}

test('查看图片使用链接中的原图，图标、缩略图、视频和普通链接各自保留原有用途', () => {
  const pid = '4592edacgy1ijuhg25tzmj22dc35s1l0'
  const photo = `https://wx2.sinaimg.cn/large/${pid}.jpg`
  const thumbnail = `https://wx2.sinaimg.cn/thumbnail/${pid}.jpg`
  const icon = 'https://h5.sinaimg.cn/upload/2015/01/21/20/timeline_card_small_photo_default.png'
  const page = previewPost({
    text: `<a target="_blank" data-pid=${pid} href="${photo}"><img class="icon-link" title="http://t.cn/AXHQIMX1" src="${icon}"/>查看图片</a>
      <a href="${photo.slice(6)}"><img src="${thumbnail}" alt="缩略图"></a>
      <a href="https://example.test/entry"><img src="${thumbnail}" alt="网页入口"></a>
      [允悲]`,
    pics: [{ large: { url: photo } }],
    article: { title: '文章', content: `<img src="${photo}" alt="插图">` },
    page_info: { type: 'video', object_id: '1034:123', page_pic: { url: thumbnail } },
  })
  const links = collect(page, 'a')
  const images = collect(page, 'img')
  const original = images.find(img => img.alt === '插图')
  assert.match(original.src, localImage)
  const enlarged = links.filter(link => link.href === original.src)
  assert.equal(enlarged.length, 2)
  assert.equal(enlarged[0]['data-pid'], pid)
  assert.ok(enlarged.every(link => link['aria-haspopup'] === 'dialog' && !link.target && !link.rel))
  for (const href of ['https://example.test/entry', 'https://video.weibo.com/show?fid=1034:123']) {
    assert.ok(links.some(link => link.href === href && link.target === '_blank' && link.rel === 'noopener noreferrer'))
  }
  assert.match(images.find(img => img.class === 'wb-emoticon').src, /^\/emotions\//)
  const buttons = images.filter(img => img.role === 'button')
  assert.equal(buttons.length, 2)
  assert.ok(buttons.every(img => img.src === original.src && img.tabindex === '0' && img['aria-haspopup'] === 'dialog'))
  assert.match(original['aria-label'], /放大图片.*插图/)
  const linked = images.filter(img => ['icon-link', 'video-img'].includes(img.class) || ['缩略图', '网页入口'].includes(img.alt))
  assert.equal(linked.length, 4)
  assert.ok(linked.every(img => localImage.test(img.src) && img.src !== original.src && !img.tabindex && !img.role))
})

test('纯文本长微博从短链的图片信息获取原图，视频短链保留原地址', () => {
  const photo = 'https://wx2.sinaimg.cn/large/example.jpg'
  const video = 'https://video.weibo.com/show?fid=1034:123'
  const text = 'http://t.cn/pic http://t.cn/video'
  const info = { pic_ids: ['example'], pic_infos: { example: { large: { url: photo.replace('https:', 'http:') } } } }
  const page = previewPost({
    text, raw_text: text, longTextLoaded: true, pics: [{ large: { url: photo } }],
    url_struct: [
      { ...info, short_url: 'http://t.cn/pic', long_url: 'https://photo.weibo.com/h5/comment/compic_id/123', url_title: '查看图片' },
      { ...info, short_url: 'http://t.cn/video', long_url: video, url_title: '微博视频' },
    ],
  })
  const links = collect(page, 'a').filter(link => link.href)
  const image = collect(page, 'img').find(img => img.role === 'button')
  assert.match(links[0].href, localImage)
  assert.equal(links[0].href, image.src)
  assert.equal(links[1].href, video)
})

test('只识别正文中的新浪图床原图地址，跳过已有链接、代码、非图片和不可信地址', () => {
  const photo = 'https://wx3.sinaimg.cn/large/PHOTO.JPG?key=test&size=large'
  const outside = ['https://wx3.sinaimg.cn.example.test/large/file.jpg', 'https://wx3.sinaimg.cn:8443/large/file.jpg',
    'https://wx3.sinaimg.cn/page?name=file.jpg', 'https://wx3.sinaimg.cn/video.mp4', 'https://example.test/photo.jpg']
  const page = previewPost({
    text: `原图：${photo}。<a href="https://example.test/entry"><span>${photo}</span></a>
      <code>${photo}</code><pre><span>${photo}</span></pre>
      <a href="javascript:alert(1)">无效地址</a><a href="https://user@wx3.sinaimg.cn/large/file.jpg">凭据</a>
      ${outside.map(url => `<a href="${url}">其他链接</a>`).join('')}`,
    article: { title: '文章', content: `<a href="${photo}">原图</a>` },
    pics: [{ large: { url: photo } }],
  })
  const urls = collect(page, 'a').map(link => link.href).filter(Boolean)
  const source = collect(page, 'img').find(img => img.role === 'button').src
  assert.deepEqual(urls, [source, 'https://example.test/entry', ...outside, source])
})
