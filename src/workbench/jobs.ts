import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Knex } from 'knex'
import type { WorkbenchFetcher } from '../command/fetch/customer.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'
import type { renderHtml as renderBackupHtml } from './html.js'

type BackupStatus = 'queued' | 'running' | 'paused' | 'interrupted' | 'waiting_login' |
  'waiting_network' | 'needs_rescan' | 'complete' | 'failed'
type BackupJobRow = {
  id: string
  status: BackupStatus
  phase: 'fetch' | 'html'
  config: string
  account_uid: string | null
  error: string
  created_at: number
  updated_at: number
}
type BackupTargetRow = {
  job_id: string
  uid: string
  sequence: number
  stage: 'pending' | 'fetch' | 'retry' | 'complete'
  next_page: number
  end_page: number | null
  last_mid: string | null
  last_offset: number | null
  pages_committed: number
}
type BackupTargetWithUser = BackupTargetRow & { screen_name: string | null }
type AuthSnapshot = { state: string; uid?: string }
type JobOptions = {
  knex: Knex
  auth: {
    status(): AuthSnapshot
    check(): Promise<AuthSnapshot>
    csrfToken(): string | Promise<string>
  }
  createFetcher(st: string): WorkbenchFetcher
  renderHtml: typeof renderBackupHtml
  runtimeDirectory?: string
  schemaSql: string
  pageDelay?: number
  rescanRadius?: number
}
type Fetcher = ReturnType<JobOptions['createFetcher']>
type FetchOptions = { signal: AbortSignal; wait(ms: number): Promise<unknown>; assertAccount(): void }
type FetchedBatch = Awaited<ReturnType<Fetcher['prepareWorkbenchPage']>>

const JOBS = 'dsh_backup_job'
const TARGETS = 'dsh_backup_target'
const ARTIFACTS = 'dsh_backup_artifact'
const RESUMABLE = ['paused', 'interrupted', 'waiting_login', 'waiting_network', 'needs_rescan', 'failed']
const NETWORK_ERRORS = new Set(['WEIBO_UNAVAILABLE', 'WEIBO_RATE_LIMITED'])

const JOB_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ${JOBS} (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, phase TEXT NOT NULL,
    config TEXT NOT NULL, account_uid TEXT, error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${TARGETS} (
    job_id TEXT NOT NULL REFERENCES ${JOBS}(id), uid TEXT NOT NULL, sequence INTEGER NOT NULL,
    stage TEXT NOT NULL, next_page INTEGER NOT NULL, end_page INTEGER,
    last_mid TEXT, last_offset INTEGER, pages_committed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (job_id, uid)
  )`,
  `CREATE TABLE IF NOT EXISTS ${ARTIFACTS} (
    job_id TEXT NOT NULL REFERENCES ${JOBS}(id), id TEXT NOT NULL,
    filename TEXT NOT NULL, archive_path TEXT NOT NULL,
    PRIMARY KEY (job_id, id)
  )`,
]

class JobError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message)
  }
}

function integerOption(value: unknown, defaultValue: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === '') return defaultValue
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new JobError('INVALID_CONFIG', '任务范围设置无效', 400)
  }
  return number
}

function normalizeConfig(input: Partial<BackupTaskConfig>): BackupTaskConfig {
  const targets = Array.isArray(input?.configList) ? input.configList : []
  if (targets.length === 0 || targets.length > 100) {
    throw new JobError('INVALID_CONFIG', '请提供一到一百个微博 UID', 400)
  }
  const used = new Set()
  const configList = targets.map(target => {
    const uid = String(target?.uid ?? '').trim().replace(/^0+/, '')
    if (!/^\d{1,25}$/.test(uid) || used.has(uid)) {
      throw new JobError('INVALID_CONFIG', '微博 UID 必须为数字且不能重复', 400)
    }
    used.add(uid)
    return { uid, rawInputText: uid, comment: String(target.comment ?? '').slice(0, 400) }
  })
  const startPage = Math.max(integerOption(input.fetchStartAtPageNo, 1, 0, 10000), 1)
  const endPage = integerOption(input.fetchEndAtPageNo, 10000, startPage, 10000)
  const startDate = integerOption(input.outputStartAtMs, 0, 0)
  return {
    configList,
    bookTitle: String(input.bookTitle ?? '').slice(0, 200),
    comment: String(input.comment ?? '').slice(0, 400),
    enableAutoConfig: input.enableAutoConfig === true,
    fetchStartAtPageNo: startPage,
    fetchEndAtPageNo: endPage,
    outputStartAtMs: startDate,
    outputEndAtMs: integerOption(input.outputEndAtMs, Date.now(), startDate),
    imageQuilty: ['none', 'default', 'raw', 'hd'].includes(input.imageQuilty) ? input.imageQuilty : 'default',
    postAtOrderBy: input.postAtOrderBy === 'asc' ? 'asc' : 'desc',
    volumeSplitBy: ['year', 'month', 'count', 'single'].includes(input.volumeSplitBy) ? input.volumeSplitBy : 'single',
    volumeSplitCount: integerOption(input.volumeSplitCount, 1000, 1, 500000),
    onlyRetry: input.onlyRetry === true,
    isSkipFetch: input.isSkipFetch === true,
    isOnlyArticle: input.isOnlyArticle === true,
    isOnlyOriginal: input.isOnlyOriginal === true,
  }
}

function marker(post: { mid?: string | number; id?: string | number }) {
  return String(post.mid || post.id || '')
}

function serializeTarget(target: BackupTargetWithUser) {
  return {
    uid: target.uid,
    screenName: target.screen_name?.trim() || undefined,
    stage: target.stage,
    nextPage: target.next_page,
    endPage: target.end_page,
    lastMid: target.last_mid,
    pagesCommitted: target.pages_committed,
  }
}

function authFailure(state: string) {
  if (state === 'unavailable' || state === 'checking' || state === 'unknown') {
    return new JobError('WEIBO_UNAVAILABLE', '暂时无法验证微博登录，请重试')
  }
  return new JobError('LOGIN_REQUIRED', '请重新登录微博后继续')
}

export async function createJobs({ knex, auth, createFetcher, renderHtml, runtimeDirectory, schemaSql,
  pageDelay = 20_000, rescanRadius = 8 }: JobOptions) {
  for (const sql of schemaSql.split(';').map(sql => sql.trim()).filter(Boolean)) await knex.raw(sql)
  for (const sql of JOB_SCHEMA) await knex.raw(sql)
  await knex(JOBS).where({ status: 'running' }).update({ status: 'interrupted', updated_at: Date.now() })

  let work: Promise<void> | undefined
  let active: { id: string; controller: AbortController } | undefined
  const pauseRequests = new Set<string>()
  let wake = false
  let shutdown = false

  async function snapshot(job: BackupJobRow, database = knex) {
    const [targets, artifacts, pending] = await Promise.all([
      database<BackupTargetWithUser>(TARGETS)
        .select(`${TARGETS}.*`, database.raw(`
          CASE WHEN json_valid(total_user.raw_json) THEN
            CASE WHEN json_type(total_user.raw_json, '$.screen_name') = 'text'
              THEN json_extract(total_user.raw_json, '$.screen_name')
            END
          END AS screen_name
        `))
        .leftJoin('total_user', 'total_user.author_uid', `${TARGETS}.uid`)
        .where(`${TARGETS}.job_id`, job.id)
        .orderBy(`${TARGETS}.sequence`),
      database(ARTIFACTS).select('id', 'filename').where({ job_id: job.id }).orderBy('id'),
      database('fetch_error_record').count({ count: '*' }).whereIn('author_uid',
        database(TARGETS).select('uid').where({ job_id: job.id })),
    ])
    return {
      id: job.id, status: job.status, phase: job.phase, config: JSON.parse(job.config),
      accountUid: job.account_uid, error: job.error, createdAt: job.created_at, updatedAt: job.updated_at,
      targets: targets.map(serializeTarget), artifacts, pendingErrors: Number(pending[0]?.count ?? 0),
    }
  }

  async function getJob(id: string) {
    const job = await knex(JOBS).where({ id }).first()
    if (!job) throw new JobError('JOB_NOT_FOUND', '备份任务不存在', 404)
    return job
  }

  function setJob(id: string, updates: Partial<BackupJobRow>, database = knex) {
    return database(JOBS).where({ id }).update({ ...updates, updated_at: Date.now() })
  }

  function setTarget(jobId: string, uid: string, updates: Partial<BackupTargetRow>, database = knex) {
    return database(TARGETS).where({ job_id: jobId, uid }).update(updates)
  }

  async function saveBatch(database: Knex, { rows, failures }: FetchedBatch) {
    for (const { complete, ...row } of rows) {
      const insert = database('total_mblog').insert(row).onConflict('id')
      await (complete ? insert.merge() : insert.ignore())
    }
    for (const record of failures) {
      await database('fetch_error_record').insert(record)
        .onConflict(['author_uid', 'resource_type', 'long_text_weibo_id', 'article_url', 'lastest_page_mid']).merge()
    }
  }

  async function commitBatch(job: BackupJobRow, target: BackupTargetRow, posts: Parameters<Fetcher['prepareWorkbenchPage']>[1],
    updates: Partial<BackupTargetRow>, fetcher: Fetcher, options: FetchOptions) {
    options.assertAccount()
    const batch = await fetcher.prepareWorkbenchPage(target.uid, posts, options)
    options.assertAccount()
    await knex.transaction(async database => {
      await saveBatch(database, batch)
      await setTarget(job.id, target.uid, updates, database)
      await setJob(job.id, { error: '' }, database)
    })
    Object.assign(target, updates)
  }

  async function retryPending(job: BackupJobRow, target: BackupTargetRow, fetcher: Fetcher, options: FetchOptions) {
    const failures = await knex('fetch_error_record').where({ author_uid: target.uid }).orderBy('id')
    for (const failure of failures) {
      options.assertAccount()
      if (failure.resource_type === 'weibo_page') continue
      const post = JSON.parse(failure.mblog_json)
      if (!post?.user || !marker(post)) continue
      const result = await fetcher.prepareWorkbenchPage(target.uid, [post], options)
      options.assertAccount()
      await knex.transaction(async database => {
        await saveBatch(database, result)
        if (result.rows[0]?.complete) await database('fetch_error_record').where({ id: failure.id }).del()
      })
    }
    await setTarget(job.id, target.uid, { stage: 'complete' })
  }

  async function runTarget(job: BackupJobRow, target: BackupTargetRow, config: BackupTaskConfig, fetcher: Fetcher, options: FetchOptions) {
    const readPage = async (page: number) => {
      await options.wait(pageDelay)
      options.assertAccount()
      const posts = await fetcher.fetchWorkbenchPage(target.uid, page, options)
      options.assertAccount()
      return posts
    }
    if (target.stage === 'pending') {
      if (config.onlyRetry) {
        target.stage = 'retry'
        await setTarget(job.id, target.uid, { stage: target.stage })
      } else {
        const { user, totalPages } = await fetcher.fetchWorkbenchUser(target.uid, options)
        options.assertAccount()
        const end = Math.min(totalPages, config.fetchEndAtPageNo)
        const stage = target.next_page <= end ? 'fetch' : 'retry'
        await knex.transaction(async database => {
          await database('total_user').insert(user).onConflict('author_uid').merge()
          await setTarget(job.id, target.uid, { end_page: end, stage }, database)
        })
        target.end_page = end
        target.stage = stage
      }
    } else if (target.stage === 'fetch' && target.last_mid) {
      const previous = target.next_page - 1
      let restored = false
      const candidates = [previous]
      for (let distance = 1; distance <= rescanRadius; distance++) {
        if (previous - distance >= 1) candidates.push(previous - distance)
        candidates.push(previous + distance)
      }
      for (const page of candidates) {
        const posts = await readPage(page)
        const offset = posts.findIndex(post => marker(post) === target.last_mid)
        if (offset < 0) continue
        const remaining = posts.slice(offset + 1)
        // If the saved post moved further inside its page, the former end may
        // have spilled into one additional page. Re-read that full boundary.
        const end = Math.max(page, (target.end_page ?? page) + (page - previous) + Number(offset > (target.last_offset ?? offset)))
        const next = page + 1
        await commitBatch(job, target, remaining, {
          stage: next <= end ? 'fetch' : 'retry', next_page: next, end_page: end,
          last_mid: marker(posts[posts.length - 1]), last_offset: posts.length - 1,
        }, fetcher, options)
        restored = true
        break
      }
      if (!restored) {
        throw new JobError('CHECKPOINT_MOVED', '找不到上次保存的微博位置，请从原抓取范围重新扫描。已保存内容会按微博 ID 去重。')
      }
    }

    while (target.stage === 'fetch') {
      const posts = await readPage(target.next_page)
      const next = target.next_page + 1
      const stage = !posts.length || next > (target.end_page ?? next) ? 'retry' : 'fetch'
      await commitBatch(job, target, posts, {
        stage, next_page: next,
        last_mid: posts.length ? marker(posts[posts.length - 1]) : target.last_mid,
        last_offset: posts.length ? posts.length - 1 : target.last_offset,
        pages_committed: target.pages_committed + Number(posts.length > 0),
      }, fetcher, options)
    }
    if (target.stage === 'retry') await retryPending(job, target, fetcher, options)
  }

  async function run(job: BackupJobRow, controller: AbortController) {
    const { signal } = controller
    try {
      const config: BackupTaskConfig = JSON.parse(job.config)
      if (job.phase === 'fetch' && !config.isSkipFetch) {
        const verified = await auth.check()
        signal.throwIfAborted()
        if (verified.state !== 'authenticated' || !verified.uid) throw authFailure(verified.state)
        const uid = String(verified.uid)
        if (job.account_uid && uid !== job.account_uid) {
          throw new JobError('LOGIN_REQUIRED', '请切回开始备份时使用的微博账号')
        }
        if (!job.account_uid) await setJob(job.id, { account_uid: uid })
        const fetcher = createFetcher(await auth.csrfToken())
        const targets = await knex(TARGETS).where({ job_id: job.id }).orderBy('sequence')
        const options: FetchOptions = { signal, wait: (ms) => delay(ms, undefined, { signal }), assertAccount() {
          signal.throwIfAborted()
          const current = auth.status()
          if (current.state === 'login_required' || (current.uid && String(current.uid) !== uid)) {
            throw new JobError('LOGIN_REQUIRED', '请切回开始备份时使用的微博账号')
          }
        } }
        for (const target of targets) {
          signal.throwIfAborted()
          if (target.stage !== 'complete') await runTarget(job, target, config, fetcher, options)
        }
      }
      signal.throwIfAborted()
      await setJob(job.id, { phase: 'html' })
      const artifacts = await renderHtml({ config, jobId: job.id, signal, runtimeDirectory,
        onVolumePublished: async ({ id, filename, archivePath }) => {
          await knex(ARTIFACTS).insert({ job_id: job.id, id, filename, archive_path: archivePath })
            .onConflict(['job_id', 'id']).merge()
        },
      })
      signal.throwIfAborted()
      await knex.transaction(async database => {
        const obsolete = database(ARTIFACTS).where({ job_id: job.id })
        if (artifacts.length) obsolete.whereNotIn('id', artifacts.map(artifact => artifact.id))
        await obsolete.delete()
        await database(JOBS).where({ id: job.id }).update({ status: 'complete', error: '', updated_at: Date.now() })
      })
    } catch (error) {
      let status: BackupStatus = 'failed'
      let message = '备份任务失败，请查看运行日志或重试'
      if (signal.aborted) {
        status = shutdown ? 'interrupted' : 'paused'
        message = ''
      } else if (error?.code === 'LOGIN_REQUIRED') {
        status = 'waiting_login'
        message = error instanceof JobError ? error.message : '微博登录已失效，请登录后继续'
      } else if (NETWORK_ERRORS.has(error?.code)) {
        const verified = error.code === 'WEIBO_RATE_LIMITED' ? undefined : await auth.check().catch(() => undefined)
        status = verified?.state === 'login_required' ? 'waiting_login' : 'waiting_network'
        message = status === 'waiting_login' ? '微博登录已失效，请登录后继续' : '微博暂不可用，已保留进度，可稍后重试'
      } else if (error?.code === 'CHECKPOINT_MOVED') {
        status = 'needs_rescan'
        message = error.message
      }
      await setJob(job.id, { status, error: message })
    }
  }

  function kick() {
    wake = true
    if (work || shutdown) return
    work = (async () => {
      while (!shutdown) {
        wake = false
        const job = await knex(JOBS).where({ status: 'queued' }).orderBy('created_at').first()
        if (!job) break
        if (!await knex(JOBS).where({ id: job.id, status: 'queued' }).update({ status: 'running', updated_at: Date.now() })) continue
        const controller = new AbortController()
        active = { id: job.id, controller }
        if (shutdown || pauseRequests.delete(job.id)) controller.abort()
        try { await run(job, controller) }
        finally { active = undefined }
      }
    })().catch(error => {
      console.error('稳部落任务数据库操作失败', error?.code ?? '')
    }).finally(() => {
      work = undefined
      if (wake && !shutdown) kick()
    })
  }

  return {
    async list() {
      const jobs = await knex(JOBS).orderBy('created_at', 'desc').limit(100)
      return Promise.all(jobs.map(job => snapshot(job)))
    },
    async create(input: Partial<BackupTaskConfig>) {
      if (shutdown) throw new JobError('SHUTDOWN', '稳部落服务正在停止')
      const config = normalizeConfig(input)
      const account = auth.status()
      const now = Date.now()
      const job: BackupJobRow = { id: randomUUID(), status: 'queued', phase: config.isSkipFetch ? 'html' : 'fetch',
        config: JSON.stringify(config), account_uid: account.state === 'authenticated' ? account.uid ?? null : null,
        error: '', created_at: now, updated_at: now }
      await knex.transaction(async database => {
        await database(JOBS).insert(job)
        await database(TARGETS).insert(config.configList.map(({ uid }, sequence) => ({
          job_id: job.id, uid, sequence, stage: config.isSkipFetch ? 'complete' : 'pending', next_page: config.fetchStartAtPageNo,
        })))
      })
      const result = await snapshot(job)
      kick()
      return result
    },
    async resume(id: string) {
      const job = await getJob(id)
      if (job.status === 'needs_rescan') {
        const config = JSON.parse(job.config)
        await knex.transaction(async database => {
          const changed = await database(JOBS).where({ id, status: 'needs_rescan' })
            .update({ status: 'queued', error: '', updated_at: Date.now() })
          if (!changed) return
          await database(TARGETS).where({ job_id: id, stage: 'fetch' }).update({
            stage: 'pending', next_page: config.fetchStartAtPageNo, last_mid: null, last_offset: null,
            end_page: null, pages_committed: 0,
          })
        })
      } else if (RESUMABLE.includes(job.status)) {
        await knex(JOBS).where({ id, status: job.status }).update({ status: 'queued', error: '', updated_at: Date.now() })
      }
      kick()
      return snapshot(await getJob(id))
    },
    async pause(id: string) {
      const job = await getJob(id)
      if (active?.id === id) active.controller.abort()
      else if (job.status === 'running') pauseRequests.add(id)
      if (['queued', 'interrupted', 'waiting_login', 'waiting_network'].includes(job.status)) {
        const changed = await knex(JOBS).where({ id, status: job.status }).update({ status: 'paused', updated_at: Date.now() })
        if (!changed && job.status === 'queued') {
          if (active?.id === id) active.controller.abort()
          else if ((await getJob(id)).status === 'running') pauseRequests.add(id)
        }
      }
      return snapshot(await getJob(id))
    },
    async recover() {
      await knex(JOBS).where({ status: 'interrupted' }).update({ status: 'queued', updated_at: Date.now() })
      const current = auth.status()
      if (current.state === 'authenticated' && current.uid) {
        await knex(JOBS).where({ status: 'waiting_login' })
          .andWhere(query => query.where({ account_uid: String(current.uid) }).orWhereNull('account_uid'))
          .update({ status: 'queued', updated_at: Date.now() })
      }
      kick()
    },
    async getArtifact(jobId: string, id: string) {
      const artifact = await knex(ARTIFACTS).where({ job_id: jobId, id }).first()
      if (!artifact) throw new JobError('ARTIFACT_NOT_FOUND', '生成文件不存在', 404)
      return { id, filename: artifact.filename, archivePath: artifact.archive_path }
    },
    async shutdown() {
      shutdown = true
      active?.controller.abort()
      await work
    },
  }
}
