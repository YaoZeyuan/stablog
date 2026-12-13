import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { pipeline } from 'node:stream/promises'
import { JSONParser, TokenizerError, TokenParserError } from '@streamparser/json'
import BetterSqlite from 'better-sqlite3'
import type { Knex } from 'knex'
import { z } from 'zod'
import { archiveRow } from '../command/fetch/customer.js'
import { weiboDay, weiboDayStart, weiboFileTime } from '../library/weibo-date.js'
import type { TypeMblog } from '../type/namespace/weibo.js'
import { downloadHeaders } from './artifact-download.js'

const { default: StringUtil } = createRequire(import.meta.url)('../library/util/string.js') as typeof import('../library/util/string.js')
const version = '1.0.0'
const idPattern = /^\d{1,25}$/

class TransferError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

// 旧版用户 ID 可能是数字。微博 ID 可能超出安全整数范围，优先使用完整的 idstr。
const identifiers = {
  idstr: z.string().regex(idPattern).optional(),
  id: z.union([z.string().regex(idPattern), z.number()]).optional(),
}
function normalizeId<T extends { idstr?: string; id?: string | number }>(fields: T, ctx: z.RefinementCtx) {
  const { idstr, id } = fields
  const exactId = typeof id === 'string' || Number.isSafeInteger(id) ? String(id) : undefined
  const value = idstr ?? exactId
  if (!value || !idPattern.test(value) || (idstr && exactId && exactId !== idstr)) {
    ctx.addIssue({ code: 'custom', message: '编号无效' })
    return z.NEVER
  }
  return { ...fields, id: value, idstr: value }
}
const user = z.looseObject({
  ...identifiers,
  screen_name: z.string().default(''),
  profile_image_url: z.string().default(''),
  profile_url: z.string().default(''),
  avatar_hd: z.string().default(''),
}).transform(normalizeId)
const account = z.object({
  info: user,
  record_list: z.array(z.unknown()),
  total_export_mblog_count: z.int().nonnegative().optional(),
})
const content = z.looseObject({
  text: z.string(),
  text_raw: z.string().nullish(),
  raw_text: z.string().nullish(),
  pics: z.array(z.looseObject({
    pid: z.string().optional(), url: z.string().optional(), large: z.looseObject({ url: z.string() }),
  })).nullish(),
  article: z.looseObject({ title: z.string(), content: z.string() }).nullish(),
  url_struct: z.array(z.looseObject({})).nullish(),
})
const post = content.extend({
  ...identifiers,
  user,
  // 已删除或不可见的原微博可能只剩下状态码。
  retweeted_status: content.partial({ text: true }).extend({
    ...identifiers, user: user.nullish(), created_timestamp_at: z.int().optional(),
  }).nullish(),
  created_timestamp_at: z.int().positive().max(253402300799),
}).transform(normalizeId)

export async function importArchive(filename: string, request: IncomingMessage) {
  // 先写本次连接的 SQLite 临时表，文件读完后才锁定主库。中途失败或断开都不会留下半份档案。
  const db = new BetterSqlite(filename, { fileMustExist: true })
  try {
    db.exec(`CREATE TEMP TABLE incoming (
      id TEXT PRIMARY KEY, account_uid TEXT, is_retweet INTEGER, is_article INTEGER,
      post_publish_at INTEGER, raw_json TEXT, complete INTEGER
    )`)
    const stage = db.prepare(`INSERT INTO incoming VALUES
      (@id, @account_uid, @is_retweet, @is_article, @post_publish_at, @raw_json, @complete)
      ON CONFLICT(id) DO NOTHING`)
    const owner = db.prepare('SELECT account_uid FROM incoming WHERE id = ?')
    const profiles = new Map<string, string>()
    let hasVersion = false
    let total = 0
    let count = 0
    const parser = new JSONParser({
      paths: ['$.version', '$.export_data.*', '$.export_data.*.record_list.*'],
      keepStack: false,
    })
    parser.onValue = ({ value, stack, parent, key }) => {
      if (stack.length === 1) {
        if (hasVersion || value !== version) throw new TransferError('请选择稳部落导出的 1.0.0 格式 JSON 文件')
        hasVersion = true
        return
      }
      if (stack.length === 2) {
        const group = account.safeParse(value)
        if (typeof key !== 'string' || profiles.has(key) || !group.success || group.data.info.id !== key ||
            (group.data.total_export_mblog_count !== undefined && group.data.total_export_mblog_count !== count)) {
          throw new TransferError('账号资料、微博列表或记录条数不匹配，请检查档案')
        }
        profiles.set(key, JSON.stringify(group.data.info))
        count = 0
        return
      }

      const uid = stack[2].key
      const parsed = post.safeParse(value)
      if (!Array.isArray(parent) || typeof uid !== 'string' || !parsed.success || parsed.data.user.id !== uid) {
        throw new TransferError(`账号 ${uid} 的第 ${count + 1} 条微博无效，请检查作者、微博 ID、正文和发布时间`)
      }
      // 账号本身也会触发 onValue。及时释放已处理的微博，只保留账号元数据。
      parent.pop()
      const row = archiveRow(uid, parsed.data as TypeMblog)
      const saved = stage.run({ ...row, complete: Number(row.complete) })
      if (!saved.changes && owner.get(row.id).account_uid !== uid) {
        throw new TransferError(`微博 ${row.id} 同时属于多个账号`)
      }
      count++
      total++
    }
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) parser.write(chunk)
      if (!parser.isEnded) throw new TransferError('JSON 文件不完整，请重新选择档案')
    } catch (error) {
      request.resume()
      if (error instanceof TokenizerError || error instanceof TokenParserError) {
        throw new TransferError('JSON 格式无效或文件不完整，请重新选择档案')
      }
      throw error
    }
    if (!hasVersion || !profiles.size) throw new TransferError('没有找到稳部落的账号档案，请检查文件格式')

    const imported = db.transaction(() => {
      const conflict = db.prepare(`SELECT i.id FROM incoming i JOIN total_mblog m ON m.id = i.id
        WHERE i.account_uid <> m.account_uid LIMIT 1`).get()
      if (conflict) throw new TransferError(`微博 ${conflict.id} 与本地记录的所属账号不一致`)
      const saveProfile = db.prepare('INSERT INTO total_user (account_uid, raw_json) VALUES (?, ?) ON CONFLICT(account_uid) DO NOTHING')
      for (const [uid, info] of profiles) saveProfile.run(uid, info)
      db.exec('DELETE FROM incoming WHERE EXISTS (SELECT 1 FROM total_mblog m WHERE m.id = incoming.id)')
      const { changes } = db.prepare(`INSERT INTO total_mblog (id, account_uid, is_retweet, is_article, post_publish_at, raw_json)
        SELECT id, account_uid, is_retweet, is_article, post_publish_at, raw_json FROM incoming`).run()
      db.exec('INSERT INTO pending_detail (account_uid, post_id) SELECT account_uid, id FROM incoming WHERE complete = 0')
      return changes
    }).immediate()
    return { accounts: profiles.size, firstUid: profiles.keys().next().value, imported, skipped: total - imported }
  } finally {
    db.close()
  }
}

function dayBoundary(input: string, end: boolean) {
  if (!input) return end ? Number.MAX_SAFE_INTEGER : 0
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || weiboDay(weiboDayStart(input)) !== input) {
    throw new TransferError('请选择有效的导出日期')
  }
  return weiboDayStart(input) + (end ? 86399 : 0)
}

const exportRows = 'FROM total_mblog WHERE account_uid = ? AND post_publish_at BETWEEN ? AND ?'

function exportSelection(uid: string, params: URLSearchParams) {
  const from = params.get('from')
  const to = params.get('to')
  const lower = dayBoundary(from, false)
  const upper = dayBoundary(to, true)
  if (upper < lower) throw new TransferError('导出结束日期不能早于起始日期')
  return { from, to, bindings: [uid, lower, upper] }
}

export async function countArchiveExport(db: Knex, uid: string, params: URLSearchParams) {
  const { bindings } = exportSelection(uid, params)
  // 只查账号和日期索引，区分账号不存在与所选时段为零条。
  const [row] = await db.raw(`SELECT (SELECT count(*) ${exportRows}) AS total
    FROM total_user WHERE account_uid = ?`, [...bindings, uid])
  if (!row) throw new TransferError('本地没有这个账号的档案', 404)
  return { total: row.total }
}

export async function exportArchive(filename: string, uid: string, params: URLSearchParams, response: ServerResponse) {
  const { from, to, bindings } = exportSelection(uid, params)
  const db = new BetterSqlite(filename, { readonly: true })
  try {
    // 先取一致的快照，慢速保存文件时不占用备份任务的主库读锁。
    const profile = db.prepare('SELECT raw_json FROM total_user WHERE account_uid = ?').get(uid)
    if (!profile) throw new TransferError('本地没有这个账号的档案', 404)
    db.prepare(`CREATE TEMP TABLE outgoing AS SELECT post_publish_at, raw_json
      ${exportRows} ORDER BY post_publish_at, id`).run(...bindings)
    const { first, last, total } = db.prepare(`SELECT min(post_publish_at) AS first, max(post_publish_at) AS last,
      count(*) AS total FROM outgoing`).get()
    if (!total) throw new TransferError('所选日期范围内没有微博', 404)
    const start = from || weiboDay(first)
    const end = to || weiboDay(last)
    const author = JSON.parse(profile.raw_json)
    const info = {
      info: author,
      start_at: weiboDayStart(start), end_at: weiboDayStart(end) + 86399,
      start_at_str: start + ' 00:00:00', end_at_str: end + ' 23:59:59',
      total_export_mblog_count: total,
    }
    function* parts() {
      yield `{"version":"${version}","export_data":{"${uid}":${JSON.stringify(info).slice(0, -1)},"record_list":[\n`
      let comma = ''
      for (const { raw_json } of db.prepare('SELECT raw_json FROM outgoing ORDER BY rowid').iterate()) {
        yield comma + raw_json
        comma = ',\n'
      }
      yield '\n]}}}\n'
    }
    // 旧版文件名取实际首末微博的发布时间，JSON 内仍保留用户选择的起止日期。
    const name = typeof author?.screen_name === 'string' ? author.screen_name.trim() : ''
    const range = `从${weiboFileTime(first)}到${weiboFileTime(last)}`
    const suffix = `-${uid}-${range}-共${total}条-v${version}-稳部落数据导出记录.json`
    response.writeHead(200, downloadHeaders(StringUtil.authorFilename(name || '稳部落', suffix)))
    await pipeline(parts(), response)
  } finally {
    db.close()
  }
}
