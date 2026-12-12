import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Knex } from 'knex'
import { normalizeFetchRange } from './date-range.js'
import { resetMismatches, scanProgress, scanTarget, type ScanTarget } from './range-scan.js'
import type { FetchOptions, WorkbenchFetcher } from '../command/fetch/customer.js'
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
type BackupTargetWithUser = ScanTarget & {
  screen_name: string | null
  added_posts: number
  details_completed: number
  pages_committed: number
}
type AuthSnapshot = { state: string; uid?: string }
type RetryRange = { jobId: string; uid: string; rangeId: number }
type JobOptions = {
  knex: Knex
  auth: {
    status(): AuthSnapshot
    check(): Promise<AuthSnapshot>
    requireLogin(uid: string): void
  }
  createFetcher(jobId: string): WorkbenchFetcher
  renderHtml: typeof renderBackupHtml
  runtimeDirectory?: string
  schemaSql: string
  onEvent?(jobId: string, event: { event: string; [key: string]: unknown }): void
  requestIntervalMs?: number
}

// 测试阶段使用较短间隔，上线前改为 30 秒。
export const DEFAULT_REQUEST_INTERVAL_MS = 10_000

const JOBS = 'backup_job'
const TARGETS = 'backup_target'
const ARTIFACTS = 'backup_artifact'
const RESUMABLE = ['paused', 'interrupted', 'waiting_login', 'waiting_network', 'needs_rescan', 'failed']
const NETWORK_ERRORS = new Set(['WEIBO_UNAVAILABLE', 'WEIBO_RATE_LIMITED'])

class JobError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message)
  }
}

function integerOption(value: unknown, defaultValue: number | undefined, min: number, max = Number.MAX_SAFE_INTEGER) {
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
  let range: ReturnType<typeof normalizeFetchRange>
  try {
    range = input.isSkipFetch === true ? normalizeFetchRange() : normalizeFetchRange(input.fetchStartDate, input.fetchEndDate)
  } catch (error) {
    throw new JobError('INVALID_CONFIG', error.message, 400)
  }
  const startDate = integerOption(input.outputStartAtMs, 0, 0)
  return {
    configList,
    bookTitle: String(input.bookTitle ?? '').slice(0, 200),
    comment: String(input.comment ?? '').slice(0, 400),
    enableAutoConfig: input.enableAutoConfig === true,
    fetchStartDate: range.startDate,
    fetchEndDate: range.endDate,
    verifyDaily: input.isSkipFetch !== true && input.onlyRetry !== true && input.verifyDaily === true,
    outputStartAtMs: startDate,
    outputEndAtMs: integerOption(input.outputEndAtMs, undefined, startDate),
    imageQuilty: ['none', 'default', 'raw', 'hd'].includes(input.imageQuilty) ? input.imageQuilty : 'default',
    postAtOrderBy: input.postAtOrderBy === 'asc' ? 'asc' : 'desc',
    volumeSplitBy: ['year', 'month', 'count', 'single'].includes(input.volumeSplitBy) ? input.volumeSplitBy : 'single',
    volumeSplitCount: integerOption(input.volumeSplitCount, 1000, 1, 500000),
    onlyRetry: input.isSkipFetch !== true && input.onlyRetry === true,
    isSkipFetch: input.isSkipFetch === true,
    isOnlyArticle: input.isOnlyArticle === true,
    isOnlyOriginal: input.isOnlyOriginal === true,
  }
}

function authFailure(state: string) {
  if (state === 'unavailable' || state === 'checking' || state === 'unknown') {
    return new JobError('WEIBO_UNAVAILABLE', '暂时无法验证微博登录，请重试')
  }
  return new JobError('LOGIN_REQUIRED', '请重新登录微博后继续')
}

function fetchProblem(error: { code?: string; reason?: string; httpStatus?: number; field?: string }) {
  if (error.code === 'WEIBO_RATE_LIMITED') return '微博限制了访问频率，已保留进度，请稍后继续'
  const reason = error.reason === 'schema' ? '微博接口返回的数据格式异常' + (error.field ? `（${error.field}）` : '')
    : error.reason === 'invalid_json' ? '微博接口未返回有效的 JSON'
    : error.reason === 'profile_mismatch' ? '微博返回的账号与目标 UID 不符'
    : error.reason === 'timeout' ? '请求微博超时'
    : error.reason === 'network' ? '连接微博失败'
    : error.httpStatus ? `微博请求失败（HTTP ${error.httpStatus}）`
    : '微博暂不可用'
  return `${reason}，已保留进度。可点「排查问题」查看原因`
}

export async function createJobs({ knex, auth, createFetcher, renderHtml, runtimeDirectory, schemaSql, onEvent,
  requestIntervalMs = DEFAULT_REQUEST_INTERVAL_MS }: JobOptions) {
  await knex.transaction(async database => {
    for (const sql of schemaSql.split(';').map(sql => sql.trim()).filter(Boolean)) await database.raw(sql)
    if (!await database.schema.hasColumn('backup_range', 'observed')) {
      await database.schema.alterTable('backup_range', table => table.integer('observed').notNullable().defaultTo(0))
      await database.raw(`UPDATE backup_range AS r SET observed = (
        SELECT coalesce(sum(d.observed), 0) FROM backup_day AS d
        WHERE d.job_id = r.job_id AND d.uid = r.uid AND d.date BETWEEN r.start_date AND r.end_date
      ) WHERE r.expected IS NOT NULL`)
    }
  })
  await knex(JOBS).where({ status: 'running' }).update({ status: 'interrupted', updated_at: Date.now() })

  let work: Promise<void> | undefined
  let active: { id: string; controller: AbortController } | undefined
  const pauseRequests = new Set<string>()
  let wake = false
  let shutdown = false
  let nextRequestAt = 0

  // A single worker serializes requests across jobs, accounts and details.
  function fetchOptions(jobId: string, uid: string, signal: AbortSignal): FetchOptions {
    function assertAccount() {
      signal.throwIfAborted()
      const current = auth.status()
      if (current.state === 'login_required' || String(current.uid) !== uid) {
        throw new JobError('LOGIN_REQUIRED', '请切回开始备份时使用的微博账号')
      }
    }
    return {
      signal, assertAccount, onEvent: entry => onEvent?.(jobId, entry),
      async beforeRequest() {
        const wait = nextRequestAt - Date.now()
        if (wait > 0) await delay(wait, undefined, { signal })
        assertAccount()
        nextRequestAt = Date.now() + requestIntervalMs
      },
    }
  }

  async function snapshot(job: BackupJobRow, database = knex) {
    const config: BackupTaskConfig = JSON.parse(job.config)
    const [targets, artifacts, progress] = await Promise.all([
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
      scanProgress(database, job.id, config),
    ])
    return {
      id: job.id, status: job.status, phase: job.phase, config,
      accountUid: job.account_uid, error: job.error, createdAt: job.created_at, updatedAt: job.updated_at,
      targets: targets.map(target => ({
        uid: target.uid, screenName: target.screen_name?.trim() || undefined, stage: target.stage,
        pagesCommitted: target.pages_committed, addedPosts: target.added_posts,
        detailsCompleted: target.details_completed, ...progress.target(target.uid),
      })),
      artifacts, pendingErrors: progress.pendingErrors,
    }
  }

  async function getJob(id: string, database = knex) {
    const job = await database(JOBS).where({ id }).first()
    if (!job) throw new JobError('JOB_NOT_FOUND', '备份任务不存在', 404)
    return job
  }

  async function retryPlan(database: Knex, { jobId, uid, rangeId }: RetryRange) {
    const original = await getJob(jobId, database)
    const range = await database('backup_range').where({ id: rangeId, job_id: jobId, uid }).first()
    if (!range) throw new JobError('RANGE_NOT_FOUND', '任务中没有该账号或时段', 404)
    if (!['complete', 'needs_rescan'].includes(original.status)) {
      throw new JobError('JOB_NOT_FINISHED', '任务结束后才能单独重查时段')
    }
    if (!['verified', 'limited', 'mismatch'].includes(range.state) ||
        await database('backup_range').where({ parent_id: rangeId }).first('id')) {
      throw new JobError('RANGE_NOT_RETRYABLE', '请选择已结束的最小子时段重查')
    }
    const activeRetry = await database('backup_range_retry').join(JOBS, 'retry_job_id', 'backup_job.id')
      .where({ range_id: rangeId }).whereIn('status', ['queued', 'running']).first('retry_job_id')
    if (activeRetry) throw new JobError('RANGE_RETRY_ACTIVE', '该时段的重查任务正在排队或执行中')
    const config: BackupTaskConfig = JSON.parse(original.config)
    return {
      config: normalizeConfig({
        ...config, configList: config.configList.filter(target => target.uid === uid),
        fetchStartDate: range.start_date, fetchEndDate: range.end_date, onlyRetry: false, isSkipFetch: false,
      }),
      accountUid: original.account_uid, range,
    }
  }

  async function enqueue(request: { input: Partial<BackupTaskConfig> } | RetryRange) {
    if (shutdown) throw new JobError('SHUTDOWN', '稳部落服务正在停止')
    const { job, config } = await knex.transaction(async database => {
      const account = auth.status()
      const { config, accountUid, range } = 'input' in request
        ? { config: normalizeConfig(request.input), accountUid: account.state === 'authenticated' ? account.uid ?? null : null, range: undefined }
        : await retryPlan(database, request)
      const now = Date.now()
      const job: BackupJobRow = { id: randomUUID(), status: 'queued', phase: config.isSkipFetch ? 'html' : 'fetch',
        config: JSON.stringify(config), account_uid: accountUid, error: '', created_at: now, updated_at: now }
      await database(JOBS).insert(job)
      const stage = range ? 'fetch' : config.isSkipFetch ? 'complete' : config.onlyRetry ? 'details' : 'pending'
      await database(TARGETS).insert(config.configList.map(({ uid }, sequence) => ({ job_id: job.id, uid, sequence, stage })))
      if (range) {
        // 原账号的资料已保存，直接从选中时段第一页开始，独立保存断点和导出文件。
        const { uid, kind, start_date, end_date } = range
        await database('backup_range').insert({ job_id: job.id, uid, kind, start_date, end_date })
        await database('backup_range_retry').insert({ range_id: range.id, retry_job_id: job.id })
          .onConflict('range_id').merge()
      }
      return { job, config }
    })
    const result = await snapshot(job)
    onEvent?.(job.id, { event: 'job_created', config, accountUid: job.account_uid, ...('jobId' in request && { retryOf: request }) })
    kick()
    return result
  }

  function setJob(id: string, updates: Partial<BackupJobRow>, database = knex) {
    return database(JOBS).where({ id }).update({ ...updates, updated_at: Date.now() })
  }

  async function run(job: BackupJobRow, controller: AbortController) {
    const { signal } = controller
    let phase = job.phase
    try {
      const config: BackupTaskConfig = JSON.parse(job.config)
      onEvent?.(job.id, { event: 'job_started', phase, config, accountUid: job.account_uid })
      if (job.phase === 'fetch' && !config.isSkipFetch) {
        const verified = await auth.check()
        onEvent?.(job.id, { event: 'login_checked', ...verified })
        signal.throwIfAborted()
        if (verified.state !== 'authenticated' || !verified.uid) throw authFailure(verified.state)
        const uid = String(verified.uid)
        if (job.account_uid && uid !== job.account_uid) {
          throw new JobError('LOGIN_REQUIRED', '请切回开始备份时使用的微博账号')
        }
        if (!job.account_uid) {
          await setJob(job.id, { account_uid: uid })
          job.account_uid = uid
        }
        const fetcher = createFetcher(job.id)
        const targets = await knex(TARGETS).where({ job_id: job.id }).orderBy('sequence')
        const options = fetchOptions(job.id, uid, signal)
        for (const target of targets) {
          signal.throwIfAborted()
          if (target.stage === 'complete') continue
          onEvent?.(job.id, { event: 'target_started', uid: target.uid, stage: target.stage })
          await scanTarget(knex, target, config, fetcher, options)
          onEvent?.(job.id, { event: 'target_complete', uid: target.uid })
        }
      }
      signal.throwIfAborted()
      phase = 'html'
      await setJob(job.id, { phase })
      onEvent?.(job.id, { event: 'html_started' })
      const artifacts = await renderHtml({ config, jobId: job.id, signal, runtimeDirectory,
        onVolumePublished: async ({ id, filename, archivePath }) => {
          await knex(ARTIFACTS).insert({ job_id: job.id, id, filename, archive_path: archivePath })
            .onConflict(['job_id', 'id']).merge()
          onEvent?.(job.id, { event: 'volume_saved', id, filename, archivePath })
        },
      })
      signal.throwIfAborted()
      const problem = await knex.transaction(async database => {
        const obsolete = database(ARTIFACTS).where({ job_id: job.id })
        if (artifacts.length) obsolete.whereNotIn('id', artifacts.map(artifact => artifact.id))
        await obsolete.delete()
        const mismatch = await database('backup_range').where({ job_id: job.id, state: 'mismatch' })
          .orderBy('end_date', 'desc').first()
        const error = mismatch ? `${mismatch.start_date} 至 ${mismatch.end_date}，${mismatch.issue}。可重扫待核对时段。` : ''
        await setJob(job.id, { status: mismatch ? 'needs_rescan' : 'complete', error }, database)
        return mismatch
      })
      onEvent?.(job.id, { event: problem ? 'needs_rescan' : 'job_complete', problem, volumes: artifacts.length })
    } catch (error) {
      onEvent?.(job.id, { event: signal.aborted ? 'job_stopped' : 'job_failed', phase, error })
      let status: BackupStatus = 'failed'
      let message = '备份任务失败，请查看运行日志或重试'
      if (signal.aborted) {
        status = shutdown ? 'interrupted' : 'paused'
        message = ''
      } else if (error?.code === 'LOGIN_REQUIRED') {
        if (!(error instanceof JobError) && job.account_uid) auth.requireLogin(job.account_uid)
        status = 'waiting_login'
        message = error instanceof JobError ? error.message : '微博登录已失效，请登录后继续'
      } else if (NETWORK_ERRORS.has(error?.code)) {
        const verified = error.code === 'WEIBO_RATE_LIMITED' ? undefined : await auth.check().catch(() => undefined)
        status = verified?.state === 'login_required' ? 'waiting_login' : 'waiting_network'
        message = status === 'waiting_login' ? '微博登录已失效，请登录后继续' : fetchProblem(error)
      }
      await setJob(job.id, { status, error: message })
      onEvent?.(job.id, { event: 'job_status', status, message })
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
        catch (error) {
          onEvent?.(job.id, { event: 'worker_failed', error })
          throw error
        }
        finally { active = undefined }
      }
    })().catch(error => {
      onEvent?.('service', { event: 'queue_failed', error })
      console.error('稳部落任务数据库操作失败', error)
    }).finally(() => {
      work = undefined
      if (wake && !shutdown) kick()
    })
  }

  return {
    async inspect(id: string) {
      return knex.transaction(async database => {
        const job = await snapshot(await getJob(id, database), database)
        const unresolved = await database('backup_range').where({ job_id: id })
          .whereIn('state', ['pending', 'mismatch']).orderBy('state').orderBy('end_date', 'desc').limit(30)
        return { ...job, unresolved }
      })
    },
    async list() {
      const jobs = await knex(JOBS).orderBy('created_at', 'desc').limit(100)
      return Promise.all(jobs.map(job => snapshot(job)))
    },
    create(input: Partial<BackupTaskConfig>) {
      return enqueue({ input })
    },
    retryRange(jobId: string, uid: string, rangeId: number) {
      return enqueue({ jobId, uid, rangeId })
    },
    async resume(id: string) {
      const job = await getJob(id)
      onEvent?.(id, { event: 'resume_requested', status: job.status })
      if (job.status === 'needs_rescan') {
        await knex.transaction(async database => {
          const changed = await database(JOBS).where({ id, status: 'needs_rescan' })
            .update({ status: 'queued', phase: 'fetch', error: '', updated_at: Date.now() })
          if (!changed) return
          await resetMismatches(database, id)
        })
      } else if (RESUMABLE.includes(job.status)) {
        await knex(JOBS).where({ id, status: job.status }).update({ status: 'queued', error: '', updated_at: Date.now() })
      }
      kick()
      return snapshot(await getJob(id))
    },
    async pause(id: string) {
      const job = await getJob(id)
      onEvent?.(id, { event: 'pause_requested', status: job.status })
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
