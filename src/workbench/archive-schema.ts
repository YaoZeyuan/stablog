import type { Knex } from 'knex'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { removeExternalArticleRetries } from './detail-progress.js'

// 已有本地备份中的 account_uid 原本指登录人。先改名，再让所有表统一指向被备份的博主。
// SQLite 的 RENAME COLUMN 会同步维护现有索引、主键和外键，整个过程与建表在同一事务。
async function upgradeAccountColumns(db: Knex) {
  const fields: { table_name: string; name: string }[] = await db.raw(`
    SELECT s.name AS table_name, c.name FROM sqlite_schema AS s, pragma_table_info(s.name) AS c
    WHERE s.type = 'table' AND s.name NOT LIKE 'sqlite_%'`)
  if (!fields.length) return false
  const has = (table: string, col: string) => fields.some(f => f.table_name === table && f.name === col)
  if (!has('backup_range', 'initial_expected')) {
    // 由 init.sql 重建带新状态文案的只读视图，历史任务和抓取记录不变。
    await db.raw('DROP VIEW IF EXISTS backup_range_overview')
  }
  for (const table of ['total_user', 'total_mblog', 'backup_target', 'backup_range',
    'backup_day', 'backup_detail', 'backup_detail_progress']) {
    const old = table.startsWith('total_') ? 'author_uid' : 'uid'
    if (has(table, old) && !has(table, 'account_uid')) {
      await db.raw('ALTER TABLE ?? RENAME COLUMN ?? TO account_uid', [table, old])
    }
  }
  if (has('backup_job', 'account_uid') && !has('backup_job', 'login_uid')) {
    await db.raw('ALTER TABLE backup_job RENAME COLUMN account_uid TO login_uid')
    await db.raw('ALTER TABLE backup_job ADD COLUMN account_uid TEXT')
    await db.raw(`UPDATE backup_job SET account_uid = (
      SELECT CASE WHEN count(*) = 1 THEN min(account_uid) END FROM backup_target WHERE job_id = backup_job.id
    )`)
  }
  const byRange = '(SELECT account_uid FROM backup_range WHERE id = range_id)'
  const sources = {
    backup_range_check: byRange,
    backup_range_retry: byRange,
    backup_seen: byRange,
    pending_detail: '(SELECT account_uid FROM total_mblog WHERE id = post_id)',
    backup_artifact: `(SELECT account_uid FROM backup_target WHERE job_id = backup_artifact.job_id
                       AND account_uid = substr(backup_artifact.id, 1, instr(backup_artifact.id, '-') - 1))`,
  }
  for (const [table, lookup] of Object.entries(sources)) {
    if (!has(table, 'account_uid') && fields.some(f => f.table_name === table)) {
      await db.raw('ALTER TABLE ?? ADD COLUMN account_uid TEXT', [table])
      await db.raw('UPDATE ?? SET account_uid = ' + lookup, [table])
    }
  }
  return has('backup_range', 'id') && !has('backup_range_check', 'range_id')
}

// 老任务只有运行日志记过首页提交时间。只还原与已落库时段完全对应的记录，
// 日志缺失时留空，避免用任务开始时间或升级时间冒充查询时间。
async function restoreQueryTimes(db: Knex, dataDir: string) {
  const ranges = await db('backup_range').whereNotNull('expected')
    .select('id', 'job_id', 'account_uid', 'start_date', 'end_date', 'expected')
  const groups = new Map<string, typeof ranges>()
  for (const row of ranges) {
    const group = groups.get(row.job_id) ?? []
    group.push(row)
    groups.set(row.job_id, group)
  }
  for (const [job, rows] of groups) {
    if (!/^[a-f0-9-]{36}$/.test(job)) continue
    const file = await open(join(dataDir, 'diagnostics', job, 'events.jsonl'), 'r').catch(() => null)
    if (!file) continue
    const index = new Map(rows.map(row => [[row.account_uid, row.start_date, row.end_date].join('/'), row]))
    const times = new Map<number, number>()
    try {
      for await (const line of file.readLines()) {
        if (!line.includes('page_committed')) continue
        let entry
        try { entry = JSON.parse(line) } catch { continue }
        if (entry?.jobId !== job || entry.event !== 'page_committed' || entry.page !== 1) continue
        const row = index.get([entry.uid, entry.startDate, entry.endDate].join('/'))
        const time = Date.parse(entry.time)
        if (row && row.expected === entry.total && Number.isFinite(time)) times.set(row.id, time)
      }
    } catch {
      // 无法完整读取的诊断日志不影响打开用户档案。
      continue
    } finally { await file.close() }
    for (const row of rows) {
      if (times.has(row.id)) await db('backup_range_check').insert({
        range_id: row.id, account_uid: row.account_uid, checked_at: times.get(row.id),
      })
    }
  }
}

export async function prepareArchiveSchema(knex: Knex, schemaSql: string, dataDir?: string) {
  await knex.transaction(async db => {
    const restore = await upgradeAccountColumns(db)
    for (const sql of schemaSql.split(';').map(sql => sql.trim()).filter(Boolean)) await db.raw(sql)
    // 长文或文章补齐后，下次搜索需要使用最新正文。
    await db.raw(`CREATE TRIGGER IF NOT EXISTS invalidate_archive_search
      AFTER UPDATE OF raw_json, account_uid ON total_mblog BEGIN
        DELETE FROM archive_search WHERE post_id = OLD.id;
      END`)
    if (!await db.schema.hasColumn('backup_job', 'export_progress')) {
      await db.schema.alterTable('backup_job', table => table.text('export_progress'))
    }
    if (!await db.schema.hasColumn('backup_job', 'output_folder')) {
      await db.schema.alterTable('backup_job', table => table.text('output_folder'))
    }
    if (!await db.schema.hasColumn('backup_range', 'initial_expected')) {
      await db.schema.alterTable('backup_range', table => table.integer('initial_expected'))
    }
    for (const column of ['failed_items', 'retry_count', 'retry_at']) {
      if (!await db.schema.hasColumn('backup_range', column)) {
        await db.schema.alterTable('backup_range', table => table.integer(column).notNullable().defaultTo(0))
      }
    }
    if (!await db.schema.hasColumn('backup_range', 'day_progress')) {
      await db.schema.alterTable('backup_range', table => table.text('day_progress').notNullable().defaultTo('{}'))
    }
    if (!await db.schema.hasColumn('backup_range', 'observed')) {
      await db.schema.alterTable('backup_range', table => table.integer('observed').notNullable().defaultTo(0))
      await db.raw(`UPDATE backup_range AS r SET observed = (
        SELECT coalesce(sum(d.observed), 0) FROM backup_day AS d
        WHERE d.job_id = r.job_id AND d.account_uid = r.account_uid AND d.date BETWEEN r.start_date AND r.end_date
      ) WHERE r.expected IS NOT NULL`)
    }
    if (restore && dataDir) await restoreQueryTimes(db, dataDir)
    const [version] = await db.raw('PRAGMA user_version')
    // v2 同时核对分享卡关联的长链接，清除被旧版误认成文章的站外分享。
    if (version.user_version < 2) {
      await removeExternalArticleRetries(db)
    }
    if (version.user_version < 3) {
      // 双层文章的显示位置可能改变，下一次搜索按原始微博重新生成命中片段。
      await db('archive_search').whereNot('article', '').whereNot('quote_article', '').delete()
      await db.raw('PRAGMA user_version = 3')
    }
  })
}
