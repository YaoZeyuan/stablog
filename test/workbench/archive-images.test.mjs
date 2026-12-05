import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, posix, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import test from 'node:test'
import { renderHtml } from '../../dist/workbench/html.js'

const require = createRequire(import.meta.url)

function readZipEntries(zip) {
  const end = zip.length - 22
  assert.equal(zip.readUInt32LE(end), 0x06054b50)
  const count = zip.readUInt16LE(end + 10)
  let entry = zip.readUInt32LE(end + 16)
  const files = new Map()
  for (let index = 0; index < count; index++) {
    assert.equal(zip.readUInt32LE(entry), 0x02014b50)
    const method = zip.readUInt16LE(entry + 10)
    const compressedSize = zip.readUInt32LE(entry + 20)
    const nameLength = zip.readUInt16LE(entry + 28)
    const extraLength = zip.readUInt16LE(entry + 30)
    const commentLength = zip.readUInt16LE(entry + 32)
    const header = zip.readUInt32LE(entry + 42)
    const name = zip.toString('utf8', entry + 46, entry + 46 + nameLength)
    assert.equal(zip.readUInt32LE(header), 0x04034b50)
    const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28)
    const data = zip.subarray(start, start + compressedSize)
    assert.ok(method === 0 || method === 8)
    files.set(name, method === 8 ? inflateRawSync(data) : data)
    entry += 46 + nameLength + extraLength + commentLength
  }
  return files
}

function attribute(tag, name) {
  return new RegExp(`\\s${name}=["']([^"']*)["']`).exec(tag)?.[1]
}

test('the workbench ZIP bundles images and an avatar fallback for offline viewing', async t => {
  const temp = resolve('tmp')
  await mkdir(temp, { recursive: true })
  const dataDir = await mkdtemp(join(temp, 'stablog-archive-images-'))
  const previousDataDir = process.env.STABLOG_DSH_DATA_DIR
  process.env.STABLOG_DSH_DATA_DIR = dataDir
  let knex
  t.after(async () => {
    try {
      await knex?.destroy()
    } finally {
      if (previousDataDir === undefined) delete process.env.STABLOG_DSH_DATA_DIR
      else process.env.STABLOG_DSH_DATA_DIR = previousDataDir
      await rm(dataDir, { recursive: true, force: true })
    }
  })
  knex = require('../../dist/library/knex.js').default
  const schema = await readFile(new URL('../../dist/command/init.sql', import.meta.url), 'utf8')
  const connection = await knex.client.acquireConnection()
  try {
    connection.exec(schema)
  } finally {
    await knex.client.releaseConnection(connection)
  }

  const avatarUrl = 'https://wx1.sinaimg.cn/large/stablog-avatar.png?size=180&fixture=valid'
  const emojiUrl = 'https://h5.sinaimg.cn/stablog-emoji.png'
  const responsiveUrl = 'https://wx1.sinaimg.cn/large/stablog-responsive.png'
  const missingUrl = 'https://wx1.sinaimg.cn/large/stablog-missing.png'
  const missingAvatarUrl = 'https://wx1.sinaimg.cn/large/stablog-missing-avatar.png'
  const defaultAvatarUrl = 'https://ss1.sinaimg.cn/orj480/default_avatar_male_180&690'
  const inlineImage = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  const image = await readFile(new URL('../../dist/public/image/kanshan.png', import.meta.url))
  const requests = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    requests.push(url)
    if ([avatarUrl, emojiUrl, responsiveUrl].includes(url)) {
      return new Response(image, { headers: { 'content-type': 'image/png' } })
    }
    return new Response('', { status: 404 })
  })

  const user = { id: '42', screen_name: '合成账号', avatar_hd: avatarUrl }
  const missingAvatar = { ...user, avatar_hd: missingAvatarUrl }
  const defaultAvatar = { ...user, avatar_hd: defaultAvatarUrl }
  const timestamp = 1735732800
  const text = `<a href="${avatarUrl.replace('&', '&amp;')}">查看原图</a>
    <img class="fixture-emoji" alt="合成表情" data-src="//h5.sinaimg.cn/stablog-emoji.png">
    <img class="fixture-responsive" srcset="${responsiveUrl} 1x, ${responsiveUrl}?large 2x">
    <img src="${inlineImage}" alt="内联图片">
    <img src="${missingUrl}" alt="缺失配图">`
  await knex.transaction(async database => {
    await database('total_user').insert({ author_uid: user.id, raw_json: JSON.stringify(user) })
    await database('total_mblog').insert([user, user, missingAvatar, defaultAvatar].map((author, index) => {
      const id = `420${index}`
      return { id, author_uid: user.id, post_publish_at: timestamp, raw_json: JSON.stringify({
        id, mid: id, user: author, text: index === 0 ? text : '合成微博', created_timestamp_at: timestamp,
      }) }
    }))
  })

  const artifacts = await renderHtml({
    jobId: 'archive-images',
    config: { configList: [{ uid: user.id }], imageQuilty: 'default', outputStartAtMs: 0,
      outputEndAtMs: (timestamp + 1) * 1000, postAtOrderBy: 'asc', volumeSplitBy: 'single' },
  })
  assert.equal(artifacts.length, 1)
  const files = readZipEntries(await readFile(artifacts[0].archivePath))
  const pages = [...files.keys()].filter(name => /^html\/\d{4}-\d{2}-\d{2}\.html$/.test(name))
  assert.equal(pages.length, 1)
  const [page] = pages
  const html = files.get(page).toString('utf8')
  const resolveAsset = reference => posix.normalize(posix.join(posix.dirname(page), reference))
  const imgTags = Array.from(html.matchAll(/<img\b[^>]*>/gi), match => match[0])
  const imgSources = imgTags.map(tag => attribute(tag, 'src'))
  assert.equal(imgSources.filter(source => source === inlineImage).length, 1)
  const localSources = imgSources.filter(source => source !== inlineImage)
  for (const source of localSources) {
    assert.match(source ?? '', /^\.\.\/image\//)
    assert.ok(files.has(resolveAsset(source)), `ZIP entry is missing for ${source}`)
  }

  const emoji = imgTags.find(tag => attribute(tag, 'class') === 'fixture-emoji')
  assert.ok(emoji)
  assert.equal(attribute(emoji, 'alt'), '合成表情')
  assert.doesNotMatch(emoji, /data-src=/i)
  const emojiSource = attribute(emoji, 'src')
  assert.deepEqual(files.get(resolveAsset(emojiSource)), image)

  const responsive = imgTags.find(tag => attribute(tag, 'class') === 'fixture-responsive')
  assert.ok(responsive)
  assert.doesNotMatch(responsive, /srcset=/i)
  const responsiveSource = attribute(responsive, 'src')
  assert.deepEqual(files.get(resolveAsset(responsiveSource)), image)

  const fallback = '../image/default-avatar.gif'
  assert.equal(localSources.filter(source => source === fallback).length, 2)
  assert.match(files.get(resolveAsset(fallback)).toString('ascii', 0, 6), /^GIF8[79]a$/)
  const avatars = localSources.filter(source => ![emojiSource, responsiveSource, fallback].includes(source))
  assert.equal(avatars.length, 2)
  assert.equal(avatars[0], avatars[1])
  assert.deepEqual(files.get(resolveAsset(avatars[0])), image)
  assert.match(html, /class="archive-image-unavailable"[^>]*aria-label="缺失配图"[^>]*>\[图片不可用\]/)
  assert.ok(html.includes(`<a href="${avatarUrl.replace('&', '&amp;')}">查看原图</a>`))
  assert.deepEqual(requests.toSorted(), [avatarUrl, emojiUrl, responsiveUrl, missingUrl, missingAvatarUrl].sort())

  const stylesheetTags = Array.from(html.matchAll(/<link\b[^>]*>/gi), match => match[0])
    .filter(tag => attribute(tag, 'rel') === 'stylesheet')
  const stylesheets = stylesheetTags.map(tag => resolveAsset(attribute(tag, 'href')))
  assert.deepEqual(stylesheets.toSorted(), ['css/bootstrap.css', 'css/customer.css', 'css/markdown.css', 'css/normalize.css'])
  for (const name of [...stylesheets, 'html/index.html', 'font/iconfont.ttf', 'image/sprite.svg']) {
    assert.ok(files.has(name), `ZIP entry is missing for ${name}`)
  }
})
