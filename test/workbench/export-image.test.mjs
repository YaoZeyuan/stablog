import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'

const previous = process.env.STABLOG_DSH_DATA_DIR
await mkdir('tmp', { recursive: true })
const root = await mkdtemp(resolve('tmp', 'export-image-'))
process.env.STABLOG_DSH_DATA_DIR = root
test.after(async () => {
  if (previous == null) delete process.env.STABLOG_DSH_DATA_DIR
  else process.env.STABLOG_DSH_DATA_DIR = previous
  await rm(root, { recursive: true, force: true })
})
const require = createRequire(import.meta.url)
const { exportImageSource } = require('../../dist/library/export-image.js')
const Generator = require('../../dist/command/generate/base.js').default
const { imgCachePath } = require('../../dist/config/path.js').default
const compact = join(imgCachePath, 'compaction')
await mkdir(imgCachePath, { recursive: true })

// 两帧分别为红色和蓝色，同一个 GIF 同时覆盖小文件、原图模式和错误扩展名。
const gif = Buffer.from('R0lGODlhAgABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFCgAAACwAAAAAAgABAAACAkwKACH5BAUKAAAALAAAAAACAAEAgExpcQAA/wICTAoAOw==', 'base64')

async function paddedImage(width, height, size) {
  const png = await sharp({ create: { width, height, channels: 3, background: '#377abc' } }).png().toBuffer()
  return Buffer.concat([png, Buffer.alloc(size - png.length)])
}

test('自动仅处理超过 300 KB 的位图，保留原件、方向和宽高比，原图模式忽略压缩缓存', async () => {
  const image = await paddedImage(3200, 1800, 300001)
  const name = 'landscape.png'
  const src = join(imgCachePath, name)
  await writeFile(src, image.subarray(0, 300000))
  assert.equal(await exportImageSource(src, name, 'auto'), src)
  await writeFile(src, image)
  const result = await exportImageSource(src, name, 'auto')
  assert.equal(result, join(compact, 'landscape.jpg'))
  assert.partialDeepStrictEqual(await sharp(result).metadata(), { format: 'jpeg', width: 2048, height: 1152 })
  assert.equal(await exportImageSource(src, name, 'raw'), src)
  assert.deepEqual(await readFile(src), image)
  const rotated = await sharp(image).withMetadata({ orientation: 6 }).jpeg().toBuffer()
  const rotatedFile = await exportImageSource(Buffer.concat([rotated, Buffer.alloc(300001)]), 'rotated.jpg', 'auto')
  assert.partialDeepStrictEqual(await sharp(rotatedFile).metadata(), { width: 1800, height: 3200 })
  const long = await exportImageSource(await paddedImage(99, 12000, 300001), 'long.png', 'auto')
  assert.partialDeepStrictEqual(await sharp(long).metadata(), { width: 99, height: 12000 })
})

test('GIF 按内容识别，只取第一帧。缓存跨任务复用，原件更新或缓存截断后重建', async () => {
  assert.equal((await sharp(gif).metadata()).pages, 2)
  const file = join(imgCachePath, 'animation.gif')
  await writeFile(file, gif)
  const path = await exportImageSource(file, basename(file), 'raw')
  assert.equal(path, join(compact, 'animation.jpg'))
  const pixel = await sharp(path).raw().toBuffer()
  assert.ok(pixel[0] > 240 && pixel[1] < 10 && pixel[2] < 10)
  assert.deepEqual(await readFile(file), gif)
  await utimes(file, 1, 1)
  await utimes(path, 2, 2)
  assert.equal(await exportImageSource(file, basename(file), 'auto'), path)
  assert.equal((await stat(path)).mtimeMs, 2000)
  await utimes(file, 3, 3)
  await exportImageSource(file, basename(file), 'auto')
  assert.ok((await stat(path)).mtimeMs > 3000)
  await writeFile(path, Buffer.from([0xff, 0xd8]))
  await exportImageSource(file, basename(file), 'auto')
  assert.equal((await sharp(path).metadata()).format, 'jpeg')
  assert.equal(await exportImageSource(gif, 'disguised.png', 'raw'), join(compact, 'disguised.jpg'))
  assert.ok(!(await readdir(compact)).some(name => name.endsWith('.tmp')))
})

test('同名微博配图共用 large、缓存和卷内文件，原图不受自动模式影响，无图不发请求', async t => {
  const original = await paddedImage(2600, 1300, 300001)
  const large = 'https://wx1.sinaimg.cn/large/share.png?ver=1'
  const md5 = createHash('md5').update(large).digest('hex')
  const source = '<img src="https://wx1.sinaimg.cn/mw690/share.png?ver=1"><img src="https://wx2.sinaimg.cn/thumbnail/share.png">'
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url))
    return new Response(original, { headers: { 'content-type': 'image/png' } })
  })
  for (const mode of ['none', 'auto', 'raw']) {
    const generator = new Generator()
    generator.workingDirectory = join(root, mode)
    generator.imageQuilty = mode
    await mkdir(generator.htmlCacheImgPath, { recursive: true })
    const queue = new Map()
    assert.equal(generator.collectImages(source, queue), mode === 'none' ? 0 : 1)
    await generator.withImageDownloads([queue], async ready => {
      await ready(0)
      await generator.prepareVolumeImages(queue)
    })
    const html = await generator.processContent(source)
    const assets = await readdir(generator.htmlCacheImgPath)
    if (mode === 'none') {
      assert.doesNotMatch(html, /<img/)
      assert.deepEqual(assets, [])
      assert.deepEqual(calls, [])
      continue
    }
    assert.deepEqual(calls, [large])
    const name = md5 + (mode === 'auto' ? '.jpg' : '.png')
    assert.deepEqual(assets, [name])
    assert.equal(html.split('../image/' + name).length, 3)
    const output = await readFile(join(generator.htmlCacheImgPath, name))
    if (mode === 'auto') assert.deepEqual(output, await readFile(join(compact, name)))
    else assert.deepEqual(output, original)
  }
})
