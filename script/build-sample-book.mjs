// 构建插件后执行 node script/build-sample-book.mjs。只写入全新的 tmp 目录，
// 保留生成器输出的完整目录供 PDF 打印和本地预览，发布用 ZIP 另存一份。
import assert from 'node:assert/strict'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import archiver from 'archiver'

const root = fileURLToPath(new URL('../', import.meta.url))
const assets = join(root, 'website/public/preview')
await mkdir(join(root, 'tmp'), { recursive: true })
const dir = await mkdtemp(join(root, 'tmp/sample-book-'))
const book = join(dir, 'book')
const zip = join(dir, 'sample-book.zip')

// 首次加载插件前隔离数据库和图片缓存。模拟图片请求只允许读取列出的站内素材。
process.env.STABLOG_DSH_DATA_DIR = dir
const images = new Map()
function asset(name) {
  const url = 'https://wx1.sinaimg.cn/large/sample/' + name
  images.set(url, join(assets, name))
  return url
}
globalThis.fetch = async input => {
  const file = images.get(String(input))
  assert.ok(file, `演示书禁止联网，缺少本地素材 ${input}`)
  return new Response(await readFile(file), { headers: { 'content-type': file.endsWith('.svg') ? 'image/svg+xml' : 'image/jpeg' } })
}
const require = createRequire(import.meta.url)
const { prepareArchiveSchema } = await import('../dist/workbench/archive-schema.js')
const { archiveRow } = require('../dist/command/fetch/customer.js')
const { GenerateCustomer } = require('../dist/command/generate/customer.js')
const knex = require('../dist/library/knex.js').default
const { uri } = require('../dist/config/database.js').default
assert.equal(uri, join(dir, 'stablog.sqlite'))

const author = { id: '10001', screen_name: '阿梨在路上', avatar_hd: asset('avatar-1.svg'), verified: true, mbrank: 1 }
const mountain = { id: '10002', screen_name: '山间来信', avatar_hd: asset('avatar-2.svg') }
const camera = { id: '10003', screen_name: '小林的取景框', avatar_hd: asset('avatar-3.svg') }
const photo = n => asset(`photos/${n}.jpg`)
const pics = (...ids) => ids.map(n => ({ pid: String(n), url: photo(n), large: { url: photo(n) } }))
const pictureLink = n => `<a href="${photo(n)}">查看图片</a>`
const topic = name => `<a href="https://s.weibo.com/weibo?q=${encodeURIComponent('#' + name + '#')}">#${name}#</a>`
let serial = 0
function post(time, text, extra = {}, counts = [3, 7, 25]) {
  const id = String(100000 + ++serial)
  return {
    id, mid: id, user: author, text, source: '微博网页版',
    created_timestamp_at: Date.parse(time.replace(' ', 'T') + ':00+08:00') / 1000,
    reposts_count: counts[0], comments_count: counts[1], attitudes_count: counts[2], ...extra,
  }
}

// 与文档站排版样张采用同一组虚构旅行故事。较早的日期用于查看跨月、闰日和跨年导航。
const posts = [
  post('2024-02-28 20:34', '旧相机还剩一格胶卷，决定留给明天。'),
  post('2024-02-29 07:16', '四年才多出这么一天，拿来早起看山。[太阳]', { pics: pics(1) }),
  post('2024-03-01 12:03', '回程翻翻照片，原来在林子里走了这么远。', { pics: pics(2, 4) }),
  post('2024-12-31 23:59', '今年最喜欢的一抹橙色。', { pics: pics(5) }),
  post('2025-01-01 00:01', '新的一年还要一起去看湖！[心]'),
  post('2025-06-06 14:58', '刚走到木桥上，镜头就蒙了一层水雾。', { pics: pics(2, 4, 8, 6) }),
  post('2025-10-07 16:20', '船桨横过来放在膝盖上，听水拍在船舷上的声音。', { pics: pics(3) }),
  post('2025-12-31 18:30', '把这一年的最后一场日落也收好。', { pics: pics(9, 7) }),
  post('2026-12-07 10:22', '记下这份路线，下次想从北边的入口再走一遍。', {
    retweeted_status: { state: 7, text: '原微博已删除或不可见' },
  }, [0, 3, 15]),
  post('2026-12-07 19:10', `## 这次拍湖景，用到了什么？

背包里只有 **一机一镜**，还有一块擦镜布。

> 先看水面，再决定把相机放在哪里。

1. 蹲下来，用岸边的石头挡住杂乱的前景。
2. 关闭自动白平衡，固定在 \`5200 K\`，保留晨昏的色差。
3. 风刚停时连拍几张，再放大看看倒影。`, { isMarkdown: true, longTextLoaded: true }, [63, 42, 731]),
  post('2026-12-08 08:26', '发了一篇头条文章，记下这趟走得最慢的旅程。[憧憬]', {
    page_info: { type: 'article' },
    article: {
      title: '沿着芦苇荡，走到山脚下', cover_img: { image: { url: photo(6) } },
      content: '<p>地图上只有一条细线，走到跟前才知道，路比两个人并肩还窄。两边的芦苇已经黄了，风吹过来，一大片细碎的沙沙声从脚边传到很远。</p><p>拐过最后一道弯，远处的山突然就近了。我们把背包放在石头上，坐下来等天黑。</p>',
    },
  }, [85, 67, 967]),
  post('2026-12-08 16:10', '把今天最后一点天光留了下来。' + topic('日落时分'), {
    source: '微博视频号', page_info: { type: 'video', page_pic: { url: photo(9) }, media_info: { duration: 91 } },
  }, [56, 35, 892]),
  post('2026-12-08 23:53', [
    topic('山野日记') + ' 有一张照片，回来以后才知道自己没拍到。',
    '最后一班车还有四十分钟。我们坐在湖边的长椅上，把保温杯里剩下的半杯咖啡分了。旁边一位老人摊开报纸，先垫在椅子上，再郑重其事地把一条湿漉漉的小狗抱了上去。',
    '狗看湖，他看狗。我们三个坐在一排，谁都没有说话。过了好一会儿，他从口袋里摸出两块饼干，分给我们一人一块。他说，小狗每天都要来这里等船。',
    '回家整理相册，翻到最后是两只空杯子。那一刻太安静了，我连相机都忘了拿起来。',
  ].join('<br><br>'), { isLongText: true, longTextLoaded: true }, [29, 61, 764]),
  post('2026-12-09 12:18', '背了一路的三脚架，到了山顶才发现快装板落在家里了。[允悲][允悲]<br>还好小林的背包够稳。给今天的最佳摄影助理献花！[鲜花][心]', {}, [2, 19, 108]),
  post('2026-12-09 16:35', '把沿湖走过的四站画在一张长图里。第二张是木桥，最后一张是等了半小时的晚霞。' + topic('山野日记'), {
    pics: [{ pid: 'itinerary', large: { url: asset('itinerary.svg') } }, ...pics(4, 9)],
  }, [67, 39, 812]),
  post('2026-12-09 20:06', '把旅途中的九个瞬间拼在一起，从日出到日落。' + topic('旅行相册'), {
    pics: pics(1, 3, 5, 2, 4, 8, 6, 7, 9),
  }, [176, 278, 3681]),
  post('2026-12-10 14:20', [
    '沿着这条路一直往里走，可以听见水声。',
    '//<a>@山间来信</a>：走到这座桥就快到了。' + pictureLink(4),
    '//<a>@阿梨在路上</a>：早晨的入口好像一扇会发光的门。' + pictureLink(2),
  ].join('<br>'), {
    retweeted_status: post('2026-12-10 09:10', '有人记得去瀑布的路怎么走吗？翻遍相册，只有终点的照片。[允悲]', { user: camera }),
  }, [18, 42, 356]),
  post('2026-12-10 17:42', topic('山野日记') + ' 风停下来的那几分钟，山在水里又长了一遍。', { pics: pics(7) }, [82, 125, 2513]),
  post('2026-12-10 18:26', '好想把这片湖装进口袋。[心] ' + topic('在路上看世界'), {
    source: 'iPhone 客户端',
    retweeted_status: post('2026-12-10 06:18', '清晨六点的湖边。第一束光翻过山脊，整片湖水都亮了起来。[太阳]', {
      user: mountain, pics: pics(1, 3, 5),
    }),
  }, [36, 58, 1246]),
]

try {
  await prepareArchiveSchema(knex, await readFile(join(root, 'dist/command/init.sql'), 'utf8'))
  await knex('total_user').insert({ account_uid: author.id, raw_json: JSON.stringify(author) })
  await knex('total_mblog').insert(posts.map(item => {
    const { complete, ...row } = archiveRow(author.id, item)
    assert.ok(complete, `微博 ${row.id} 缺少详情`)
    return row
  }))

  let pages = 0
  await new GenerateCustomer().execute({
    config: {
      configList: [{ uid: author.id }], outputStartAtMs: 0, outputEndAtMs: Date.parse('2027-01-01T00:00:00+08:00'),
      exportHtml: true, exportPdf: false, volumeSplitBy: 'single', postAtOrderBy: 'desc', imageQuilty: 'default',
    },
    onPage() { pages++ },
    onImages({ failed }) { assert.equal(failed, 0, '样书中有图片未成功保存') },
    async prepareVolume() { return book },
    async writeVolume(volume, render) {
      assert.equal(volume.postCount, posts.length)
      await render(book)
      await copyFile(join(assets, 'photos/credits.txt'), join(book, 'credits.txt'))
      const archive = archiver('zip', { zlib: { level: 6 } })
      const writing = pipeline(archive, createWriteStream(zip, { flags: 'wx' }))
      archive.directory(book, false)
      await Promise.all([archive.finalize(), writing])
      console.log(JSON.stringify({ book, index: join(book, 'index.html'), zip, volume }, null, 2))
    },
  })
  assert.equal(pages, 12, '样书应包含 12 个日期')
} finally {
  await knex.destroy()
}
