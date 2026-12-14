// 任务 6 的文章筛选实验。只用模拟响应和新建的临时 SQLite，不访问真实档案。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const tmp = fileURLToPath(new URL('../../tmp', import.meta.url))
await mkdir(tmp, { recursive: true })
const dataDir = await mkdtemp(join(tmp, 'wiki-article-'))
process.env.STABLOG_DSH_DATA_DIR = dataDir

const user = { id: '42', screen_name: '合成用户' }
const body = { code: 100000, data: { title: '示例文章', content: '文章正文' } }
const notice = { code: 500011, msg: '该内容请至客户端查看', data: { visible_detail: { isVisible: false } } }
const denied = { code: 110133, msg: '抱歉，你没有这篇文章的查看权限', data: [] }
const cases = [
  ['1', '外层有正文', body],
  ['2', '外层客户端提示', notice],
  ['3', '外层无查看权限', denied],
  ['4', '仅转发原文有客户端提示', notice, true],
]

async function inspect() {
  const schema = await readFile(new URL('../../src/command/init.sql', import.meta.url), 'utf8')
  const database = new Database(join(dataDir, 'stablog.sqlite'))
  try { database.exec(schema) } finally { database.close() }

  // 配置模块在首次导入时确定数据库路径，必须先设置临时数据目录。
  await import('tsx')
  const require = createRequire(import.meta.url)
  const FetchCustomer = require('../../src/command/fetch/customer.ts').default
  const { GenerateCustomer } = require('../../src/command/generate/customer.ts')
  const db = require('../../src/library/knex.ts').default
  try {
    assert.equal(db.client.config.connection.filename, join(dataDir, 'stablog.sqlite'))
    await db('total_user').insert({ account_uid: user.id, raw_json: JSON.stringify(user) })
    const summary = []
    for (const [id, label, response, quoted] of cases) {
      const post = { id, mid: id, user, text: '分享', created_timestamp_at: 1735689600 + Number(id) }
      const page_info = { type: 'article', object_id: '1022:230940408000000000000' + id, page_title: '示例文章' }
      if (quoted) post.retweeted_status = { ...post, id: '40', mid: '40', page_info }
      else post.page_info = page_info
      let calls = 0
      const fetcher = new FetchCustomer(async url => {
        assert.equal(url.pathname, '/article/m/aj/detail')
        calls++
        return Response.json(response)
      })
      const { complete, ...row } = await fetcher.fetchDetail(user.id, post, {
        signal: new AbortController().signal, async beforeRequest() {}, assertAccount() {},
      })
      assert.equal(calls, 1)
      assert.ok(complete, label)
      await db('total_mblog').insert(row)
      summary.push({ id, 场景: label, is_article: row.is_article })
    }

    // 观察实际导出器筛选后的集合，避免在实验中重写同一条筛选规则。
    for (const isOnlyArticle of [false, true]) {
      const ids = new Set()
      await new GenerateCustomer().execute({
        config: {
          configList: [{ uid: user.id }], outputStartAtMs: 0, outputEndAtMs: 1735689700000,
          postAtOrderBy: 'asc', isOnlyArticle, imageQuilty: 'none',
          exportMarkdown: true, exportHtml: false, exportPdf: false,
        },
        onImages() {},
        async writeMarkdown(_uid, _author, posts) {
          for (const post of posts) ids.add(post.id)
        },
      })
      for (const row of summary) row[isOnlyArticle ? '仅微博文章' : '全部'] = ids.has(row.id) ? '收录' : '略过'
    }
    console.table(summary)
  } finally {
    await db.destroy()
  }
}

try {
  await inspect()
} finally {
  if (dirname(dataDir) === tmp) await rm(dataDir, { recursive: true, force: true })
}
