import { prepareArchiveSchema } from './archive-schema.js'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import type { Knex } from 'knex'
import { normalizeFetchRange } from './date-range.js'
import { weiboDay } from '../library/weibo-date.js'
import { reserveBookFolder } from './book-path.js'
import { pdfSizeMb } from './pdf-limits.js'
import { PdfBrowserError } from './system-browser.js'
import { rangeProblem } from './range-problem.js'
import { incompleteJobIds, pendingDetails, resetMismatches, scanProgress, scanTarget, type ScanTarget } from './range-scan.js'
import type { FetchOptions, WorkbenchFetcher } from '../command/fetch/customer.js'
import type { BackupTaskConfig } from '../type/namespace/task_config.js'
import type { HtmlArtifact, HtmlProgress, renderHtml as renderBackupHtml } from './html.js'

const { default: StringUtil } = createRequire(import.meta.url)('../library/util/string.js') as typeof import('../library/util/string.js')

type BackupStatus = 'queued' | 'running' | 'paused' | 'interrupted' | 'waiting_login' |
  'waiting_network' | 'needs_rescan' | 'complete' | 'failed' | 'deleted'
type BackupJobRow = {
  id: string
  status: BackupStatus
  phase: 'fetch' | 'html'
  config: string
  login_uid: string | null
  account_uid: string | null
  export_progress: string | null
  output_folder?: string | null
  error: string
  created_at: number
  updated_at: number
}
type BackupTargetWithUser = ScanTarget & {
  profile: string | null
  added_posts: number
  details_completed: number
  pages_committed: number
}
type AuthSnapshot = { state: string; uid?: string }
type ActiveJob = { id: string; controller: AbortController; exportProgress?: HtmlProgress }
type JobPhase = BackupJobRow['phase']
type Worker = { active?: ActiveJob; work?: Promise<void>; wake: boolean }
type FetchTurn = { retryAt: number; detailCursors: Map<string, string> }
type RetryRange = { jobId: string; uid: string; rangeId: number }
type RetryDetails = { jobId: string }
type NewTask = Partial<BackupTaskConfig> & { rebuildConfirmed?: boolean }
type JobOptions = {
  knex: Knex
  auth: {
    status(): AuthSnapshot
    check(): Promise<AuthSnapshot>
    requireLogin(uid: string): void
  }
  createFetcher(jobId: string): WorkbenchFetcher
  avatarUrl?(sources: unknown[]): string | undefined
  renderHtml: typeof renderBackupHtml
  runtimeDirectory?: string
  schemaSql: string
  dataDir?: string
  beforeStart?(): Promise<void>
  onEvent?(jobId: string, event: { event: string;[key: string]: unknown }): void
  requestIntervalMs?: number
}

// 测试阶段使用较短间隔，上线前改为 5 秒。
export const DEFAULT_REQUEST_INTERVAL_MS = 1_000

const JOBS = 'backup_job'
const TARGETS = 'backup_target'
const ARTIFACTS = 'backup_artifact'
const JOB_PAGE_SIZE = 10
const ACTIVE = ['queued', 'running']
const RESUMABLE = ['paused', 'interrupted', 'waiting_login', 'waiting_network', 'needs_rescan', 'failed']
const NETWORK_ERRORS = new Set(['WEIBO_UNAVAILABLE', 'WEIBO_RATE_LIMITED'])

class JobError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message)
  }
}

function filteredJobs(db: Knex, filter: string) {
  const query = db(JOBS).whereNot('status', 'deleted')
  switch (filter) {
    case 'all': return query
    case 'active': return query.whereIn('status', ACTIVE)
    case 'paused': return query.whereIn('status', ['paused', 'interrupted'])
    case 'complete': return query.where('status', 'complete').whereNotIn('id', incompleteJobIds(db))
    case 'issue':
      return query.where(function () {
        this.whereIn('status', ['waiting_login', 'waiting_network', 'needs_rescan', 'failed'])
          .orWhereIn('id', incompleteJobIds(db))
      })
    default: throw new JobError('INVALID_JOB_FILTER', '任务状态筛选无效', 400)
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

function imageMode(value: unknown, withImages: boolean): BackupTaskConfig['imageQuilty'] {
  if (!withImages || value === 'none') return 'none'
  return value === 'raw' ? 'raw' : 'auto'
}

function normalizeConfig(input: NewTask): BackupTaskConfig {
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
  const { fetchMode } = input
  if (fetchMode !== undefined && ((fetchMode !== 'rebuild' && fetchMode !== 'resume') ||
    input.isSkipFetch || input.onlyRetry || input.verifyDaily)) {
    throw new JobError('INVALID_CONFIG', '请选择一种抓取方式', 400)
  }
  if (fetchMode === 'rebuild' && input.rebuildConfirmed !== true) {
    throw new JobError('INVALID_CONFIG', '请先确认清空所选博主的本地档案和旧任务', 400)
  }
  let range: ReturnType<typeof normalizeFetchRange>
  try {
    range = input.isSkipFetch === true || fetchMode ? normalizeFetchRange() : normalizeFetchRange(input.fetchStartDate, input.fetchEndDate)
  } catch (error) {
    throw new JobError('INVALID_CONFIG', error.message, 400)
  }
  const startDate = integerOption(input.outputStartAtMs, 0, 0)
  const volumeSplitBy = input.volumeSplitBy === 'year' ? 'year' : 'single'
  const { exportPdf = true, exportMarkdown = false, exportHtml = false } = input
  const formats = [exportPdf, exportMarkdown, exportHtml]
  if (formats.some(value => typeof value !== 'boolean') || !formats.some(Boolean)) {
    throw new JobError('INVALID_CONFIG', '请至少选择一种导出格式（PDF、纯文本或 HTML）', 400)
  }
  return {
    configList,
    bookTitle: String(input.bookTitle ?? '').slice(0, 200),
    comment: String(input.comment ?? '').slice(0, 400),
    enableAutoConfig: input.enableAutoConfig === true,
    fetchStartDate: range.startDate,
    fetchEndDate: range.endDate,
    ...(fetchMode && { fetchMode }),
    verifyDaily: input.isSkipFetch !== true && input.onlyRetry !== true && input.verifyDaily === true,
    outputStartAtMs: startDate,
    outputEndAtMs: integerOption(input.outputEndAtMs, undefined, startDate),
    imageQuilty: imageMode(input.imageQuilty, exportPdf || exportHtml),
    postAtOrderBy: input.postAtOrderBy === 'desc' ? 'desc' : 'asc',
    volumeSplitBy,
    volumeSplitCount: exportHtml ? integerOption(input.volumeSplitCount, 5000, 1) : 5000,
    pdfVolumeSizeMb: exportPdf ? integerOption(input.pdfVolumeSizeMb, pdfSizeMb[volumeSplitBy], pdfSizeMb.min, pdfSizeMb.max) : undefined,
    pdfVolumePostCount: exportPdf ? integerOption(input.pdfVolumePostCount, undefined, 1, 500000) : undefined,
    onlyRetry: input.isSkipFetch !== true && input.onlyRetry === true,
    isSkipFetch: input.isSkipFetch === true,
    exportPdf,
    exportMarkdown,
    exportHtml,
    isOnlyArticle: input.isOnlyArticle === true,
    isOnlyOriginal: input.isOnlyOriginal === true,
  }
}

function savedConfig(json: string): BackupTaskConfig {
  const config: BackupTaskConfig = JSON.parse(json)
  // 旧任务创建时一定包含 HTML，恢复时保留原来选择的格式。
  config.exportHtml ??= true
  config.exportPdf = config.exportPdf === true
  config.exportMarkdown = config.exportMarkdown === true
  config.imageQuilty = imageMode(config.imageQuilty, config.exportPdf || config.exportHtml)
  return config
}

function authFailure(state: string, loginUid: string | null) {
  if (state === 'unavailable' || state === 'checking' || state === 'unknown') {
    return new JobError('WEIBO_UNAVAILABLE', '暂时无法验证微博登录，请重试')
  }
  return new JobError('LOGIN_REQUIRED', loginUid
    ? '请用原账号重新登录微博，然后在此任务点击「继续」'
    : '请登录微博后点击「继续」')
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

export async function createJobs({ knex, auth, createFetcher, avatarUrl, renderHtml, runtimeDirectory, schemaSql, dataDir, onEvent, beforeStart,
  requestIntervalMs = DEFAULT_REQUEST_INTERVAL_MS }: JobOptions) {
  await prepareArchiveSchema(knex, schemaSql, dataDir)
  // 上个进程遗留的排队任务也要暂停，避免新建或继续其他任务时一起执行。
  await knex(JOBS).whereIn('status', ['running', 'queued', 'interrupted'])
    .update({ status: 'paused', updated_at: Date.now() })

  // SQLite 保存两个队列的待办项。每个阶段只运行一个任务，互不占用对方的名额。
  const workers: Record<JobPhase, Worker> = { fetch: { wake: false }, html: { wake: false } }
  // 断点和重试时间在 SQLite。这里只记录本次运行中让出抓取队列的任务，手动暂停即移除。
  const deferred = new Map<string, FetchTurn>()
  let retryTimer: ReturnType<typeof setTimeout>
  // 同一任务从抓取队列交给导出队列时不重复检查。单独导出、重试和手动恢复都算一次启动。
  const handedOff = new Set<string>()
  let maintenance: Promise<void> | undefined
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

  async function readArtifacts(job: Pick<BackupJobRow, 'id' | 'status'>, database = knex): Promise<HtmlArtifact[]> {
    const files: HtmlArtifact[] = await database(ARTIFACTS).where({ job_id: job.id })
      .select('id', 'filename', 'archive_path as archivePath', 'account_uid as accountUid')
    // 历史成品只更新下载名。已知的总卷数沿用原值，仅在任务完成后才按账号、格式推算缺失值。
    const complete = ['complete', 'needs_rescan'].includes(job.status)
    const counts = new Map<string, number>()
    const group = (file: HtmlArtifact) => file.accountUid + (file.id.endsWith('-pdf') ? '/pdf' : file.id.endsWith('-md') ? '/md' : '/html')
    if (complete && files.some(file => !file.filename.includes('卷(共'))) {
      for (const file of files) counts.set(group(file), (counts.get(group(file)) ?? 0) + 1)
    }
    for (const file of files) {
      // 仅匹配旧卷名，已带阅读器推荐语的 PDF 无需再次处理。
      const record = /^(.+)-微博整理-(?:第\d+卷(?:\(共(\d+)卷\))?-)?(?:(\d+)条-)?\((\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})\)(\.pdf|\.zip)$/.exec(file.filename)
      if (!record) continue
      const [, name, savedTotal, posts, first, last, extension] = record
      // 早期只记录了日期范围，无法从文件名推算条数。
      if (!posts) {
        if (extension === '.zip') file.filename = file.filename.replace(/^(.*-微博整理-)/, '$1HTML-')
        else file.filename = StringUtil.authorFilename(name, file.filename.slice(name.length, -4) + StringUtil.pdfReadingHint + '.pdf')
        continue
      }
      const number = Number(file.id.split('-')[1])
      if (!Number.isSafeInteger(number) || number < 1) continue
      const author = name.endsWith(`(${file.accountUid})`) ? name.slice(0, -file.accountUid.length - 2) : name
      const total = savedTotal ? Number(savedTotal) : counts.get(group(file))
      file.filename = StringUtil.volumeTitle(author, file.accountUid, number, total, Number(posts), first, last,
        extension === '.zip' ? 'html' : 'pdf') + extension
    }
    return files.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
  }

  async function snapshot(job: BackupJobRow, database = knex) {
    const config = savedConfig(job.config)
    const exporting = workers.html.active
    const exportProgress: HtmlProgress | undefined = exporting?.id === job.id && job.status === 'running'
      ? exporting.exportProgress : job.export_progress ? JSON.parse(job.export_progress) : undefined
    const [targets, artifacts, progress] = await Promise.all([
      database<BackupTargetWithUser>(TARGETS)
        .select(`${TARGETS}.*`, database.raw(`
          CASE WHEN json_valid(total_user.raw_json) THEN
            json_extract(total_user.raw_json, '$.screen_name', '$.avatar_hd', '$.avatar_large', '$.profile_image_url')
          END AS profile
        `))
        .leftJoin('total_user', 'total_user.account_uid', `${TARGETS}.account_uid`)
        .where(`${TARGETS}.job_id`, job.id)
        .orderBy(`${TARGETS}.sequence`),
      readArtifacts(job, database),
      scanProgress(database, job.id, config),
    ])
    return {
      id: job.id, status: job.status, phase: job.phase, config,
      accountUid: job.account_uid, loginUid: job.login_uid, createdAt: job.created_at, updatedAt: job.updated_at,
      error: job.status === 'needs_rescan' ? job.error.replace(/可重扫待核对时段。$/, '') : job.error,
      targets: targets.map(target => {
        const [name, ...avatars]: unknown[] = target.profile ? JSON.parse(target.profile) : []
        return {
          uid: target.account_uid, screenName: typeof name === 'string' ? name.trim() || undefined : undefined,
          avatarUrl: avatarUrl?.(avatars), stage: target.stage,
          pagesCommitted: target.pages_committed, addedPosts: target.added_posts,
          detailsCompleted: target.details_completed, ...progress.target(target.account_uid),
        }
      }),
      artifacts: artifacts.map(({ id, filename }) => ({ id, filename })), pendingErrors: progress.pendingErrors,
      ...(job.phase === 'fetch' && ACTIVE.includes(job.status) && progress.pageRetry && { pageRetry: progress.pageRetry }),
      ...(exportProgress && { exportProgress: { ...exportProgress } }),
    }
  }

  async function getJob(id: string, database = knex) {
    const job = await database(JOBS).where({ id }).whereNot('status', 'deleted').first()
    if (!job) throw new JobError('JOB_NOT_FOUND', '备份任务不存在', 404)
    return job
  }

  async function retryPlan(database: Knex, { jobId, uid, rangeId }: RetryRange) {
    const original = await getJob(jobId, database)
    const range = await database('backup_range').where({ id: rangeId, job_id: jobId, account_uid: uid }).first()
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
    const config = savedConfig(original.config)
    return {
      config: normalizeConfig({
        ...config, configList: config.configList.filter(target => target.uid === uid),
        fetchMode: undefined,
        fetchStartDate: range.start_date, fetchEndDate: range.end_date, onlyRetry: false, isSkipFetch: false,
      }),
      loginUid: original.login_uid, range,
    }
  }

  async function checkDetailRetry(database: Knex, jobId: string, resumingId?: string) {
    const active = database(JOBS).whereIn('status', ['queued', 'running'])
      .whereRaw("json_extract(config, '$.retryDetailOf') = ?", [jobId])
    if (resumingId) active.whereNot('id', resumingId)
    if (await active.first('id')) {
      throw new JobError('DETAIL_RETRY_ACTIVE', '该任务的详情补抓已在排队或执行中')
    }
  }

  async function detailRetryPlan(database: Knex, jobId: string) {
    const original = await getJob(jobId, database)
    const config = savedConfig(original.config)
    // 补抓只需等待正在执行的抓取任务，不必等原任务导出完毕。
    if (original.phase !== 'html') throw new JobError('FETCH_NOT_FINISHED', '请等当前任务抓取结束后再补抓详情')
    await checkDetailRetry(database, jobId)
    if (config.isSkipFetch || !await pendingDetails(database, config, jobId).first('pending_detail.post_id')) {
      throw new JobError('NO_PENDING_DETAILS', '该任务没有待补全的详情')
    }
    return {
      config: { ...config, fetchMode: undefined, onlyRetry: true, isSkipFetch: false, verifyDaily: false, retryDetailOf: jobId },
      loginUid: original.login_uid, range: undefined,
    }
  }

  // 清理会移除旧任务及下载索引。排队和恢复时都检查，避免另一条队列继续用旧配置写回。
  async function checkResetConflict(db: Knex, config: BackupTaskConfig, resumingId?: string) {
    const uids = config.configList.map(target => target.uid)
    let clearing: string[] = []
    if (config.fetchMode === 'rebuild') {
      clearing = resumingId ? await db(TARGETS).where({ job_id: resumingId, stage: 'pending' }).pluck('account_uid') : uids
    }
    const query = db('backup_target AS t').join('backup_job AS j', 'j.id', 't.job_id')
      .whereIn('t.account_uid', uids)
      .where(q => {
        q.whereIn('j.status', ACTIVE)
        // 删除任务会立即隐藏卡片，导出线程还可能在收尾。
        if (workers.html.active) q.orWhere('j.id', workers.html.active.id)
      })
      .where(q => q.whereIn('t.account_uid', clearing).orWhere(pending =>
        pending.where('t.stage', 'pending').whereRaw("json_extract(j.config, '$.fetchMode') = 'rebuild'")))
    if (resumingId) query.whereNot('j.id', resumingId)
    const busy = await query.first('t.account_uid')
    if (busy) throw new JobError('ACCOUNT_BUSY', `博主 ${busy.account_uid} 有任务正在排队或执行。请等任务结束或先暂停，再清空重抓或创建其他任务。`)
  }

  async function enqueue(request: { input: NewTask } | RetryRange | RetryDetails) {
    if (shutdown) throw new JobError('SHUTDOWN', '稳部落服务正在停止')
    const { job, config } = await knex.transaction(async database => {
      const account = auth.status()
      const { config, loginUid, range } = 'input' in request
        ? { config: normalizeConfig(request.input), loginUid: account.state === 'authenticated' ? account.uid ?? null : null, range: undefined }
        : 'rangeId' in request ? await retryPlan(database, request) : await detailRetryPlan(database, request.jobId)
      await checkResetConflict(database, config)
      const now = Date.now()
      const job: BackupJobRow = {
        id: randomUUID(), status: 'queued', phase: config.isSkipFetch ? 'html' : 'fetch',
        config: JSON.stringify(config), login_uid: loginUid, export_progress: null,
        account_uid: config.configList.length === 1 ? config.configList[0].uid : null, error: '', created_at: now, updated_at: now
      }
      await database(JOBS).insert(job)
      const stage = range ? 'fetch' : config.isSkipFetch ? 'complete' : config.onlyRetry ? 'details' : 'pending'
      await database(TARGETS).insert(config.configList.map(({ uid }, sequence) => ({ job_id: job.id, account_uid: uid, sequence, stage })))
      if (range) {
        // 原账号的资料已保存，直接从选中时段第一页开始，独立保存断点和导出文件。
        const { account_uid, kind, start_date, end_date } = range
        await database('backup_range').insert({ job_id: job.id, account_uid, kind, start_date, end_date })
        await database('backup_range_retry').insert({ account_uid, range_id: range.id, retry_job_id: job.id })
          .onConflict('range_id').merge()
      }
      return { job, config }
    })
    const result = await snapshot(job)
    onEvent?.(job.id, { event: 'job_created', config, loginUid: job.login_uid, ...('jobId' in request && { retryOf: request }) })
    kick(job.phase)
    return result
  }

  function setJob(id: string, updates: Partial<BackupJobRow>, database = knex) {
    // 停止时仍可能有进度写入或异常回调，不能把已删除的任务改回暂停或失败。
    return database(JOBS).where({ id }).whereNot('status', 'deleted').update({ ...updates, updated_at: Date.now() })
  }

  function savedProgress(task: ActiveJob) {
    return task.exportProgress ? JSON.stringify(task.exportProgress) : null
  }

  async function stopJob(id: string, action: 'pause' | 'delete') {
    const job = await knex.transaction(async database => {
      const job = await getJob(id, database)
      const active = workers[job.phase].active
      const task = job.status === 'running' && active?.id === id ? active : undefined
      if (action === 'delete') {
        // 保留原任务及关联的时段、断点和导出文件，只将任务移出队列和列表。
        await setJob(id, { status: 'deleted', ...(task?.exportProgress && { export_progress: savedProgress(task) }) }, database)
      } else if (['queued', 'interrupted', 'waiting_login', 'waiting_network'].includes(job.status)) {
        await setJob(id, { status: 'paused' }, database)
      }
      task?.controller.abort()
      return job
    })
    handedOff.delete(id)
    if (deferred.delete(id)) kick('fetch')
    onEvent?.(id, { event: action === 'delete' ? 'job_deleted' : 'pause_requested', phase: job.phase, status: job.status })
  }

  // 抓取时才能拿到最新昵称。首次导出时确定目录，后续恢复任务不随改名或跨天而移动。
  async function outputFolder(root: string, job: BackupJobRow, config: BackupTaskConfig) {
    if (job.output_folder) return job.output_folder
    const [{ uid }] = config.configList
    const [profile] = await knex.raw(`SELECT CASE WHEN json_valid(raw_json) THEN json_extract(raw_json, '$.screen_name') END AS name
      FROM total_user WHERE account_uid = ? LIMIT 1`, [uid])
    const name = typeof profile?.name === 'string' ? profile.name.trim() : ''
    const count = config.configList.length
    const others = count > 1 ? ` 等 ${count} 个账号` : ''
    const title = name ? `(${uid})` : uid
    const suffix = `${title}${others}-生成于-${weiboDay(Date.now() / 1000)}`
    // 任务目录本身也是 HTML 页面和图片路径的一部分，为下层文件名预留空间。
    const base = StringUtil.authorFilename(name, suffix, 100)
    const reserved = await knex(JOBS).whereNotNull('output_folder').pluck('output_folder')
    const folder = await reserveBookFolder(root, base, new Set(reserved))
    await setJob(job.id, { output_folder: folder })
    return folder
  }

  async function renderExport(task: ActiveJob, job: BackupJobRow, config: BackupTaskConfig) {
    // 轮询直接读取内存快照。图片并发下载时合并写入，前一次写入尚未完成就跳过本次。
    let changed = false
    let closed = false
    let saving: Promise<unknown> | undefined
    const timer = setInterval(() => {
      if (closed || !changed || saving) return
      changed = false
      saving = setJob(task.id, { export_progress: savedProgress(task) })
        .catch(error => {
          changed = true
          onEvent?.(task.id, { event: 'export_progress_failed', error })
        })
        .finally(() => { saving = undefined })
    }, 1000)
    try {
      return await renderHtml({
        config, jobId: task.id, signal: task.controller.signal, runtimeDirectory,
        resolveOutputFolder: root => outputFolder(root, job, config),
        onProgress(progress) {
          if (closed) return
          task.exportProgress = { ...progress }
          changed = true
        },
        onVolumePublished: async ({ id, filename, archivePath, accountUid }) => {
          await knex(ARTIFACTS).insert({ job_id: task.id, account_uid: accountUid ?? id.split('-')[0], id, filename, archive_path: archivePath })
            .onConflict(['job_id', 'id']).merge()
          onEvent?.(task.id, { event: 'volume_saved', id, filename, archivePath })
        },
        onPdfNamesReady: files => knex.transaction(async db => {
          for (const { id, filename, archivePath } of files) {
            task.controller.signal.throwIfAborted()
            await db(ARTIFACTS).where({ job_id: task.id, id }).update({ filename, archive_path: archivePath })
          }
        }),
      })
    } finally {
      // 先等定时写入结束，再将最终进度与任务状态一起保存，避免旧进度覆盖下一次导出。
      closed = true
      clearInterval(timer)
      await saving
    }
  }

  async function run(job: BackupJobRow, task: ActiveJob) {
    const { signal } = task.controller
    const { phase } = job
    try {
      signal.throwIfAborted()
      const config = savedConfig(job.config)
      const turn = deferred.get(job.id)
      deferred.delete(job.id)
      if (!turn && !handedOff.delete(job.id) && beforeStart) {
        // 两条队列同时启动时共用一次清理。清理出错不能中断备份。
        maintenance ??= Promise.resolve().then(beforeStart).catch(error => {
          onEvent?.('service', { event: 'log_cleanup_failed', error })
        }).finally(() => { maintenance = undefined })
        await maintenance
        signal.throwIfAborted()
      }
      if (!turn) onEvent?.(job.id, { event: 'job_started', phase, config, loginUid: job.login_uid })
      if (phase === 'fetch') {
        const current = turn && auth.status()
        const verified = current?.state === 'authenticated' ? current : await auth.check()
        if (verified !== current) onEvent?.(job.id, { event: 'login_checked', ...verified })
        signal.throwIfAborted()
        if (verified.state !== 'authenticated' || !verified.uid) throw authFailure(verified.state, job.login_uid)
        const uid = String(verified.uid)
        if (job.login_uid && uid !== job.login_uid) {
          throw new JobError('LOGIN_REQUIRED', '请切回开始备份时使用的微博账号')
        }
        if (!job.login_uid) {
          await setJob(job.id, { login_uid: uid })
          job.login_uid = uid
        }
        const fetcher = createFetcher(job.id)
        // 多个账号同时等待时，先处理最早到期的页。下一个账号到期后，在页或详情保存后切换。
        const targets = await knex(TARGETS).where({ job_id: job.id }).whereNot('stage', 'complete')
          .select('*', knex.raw(`(SELECT min(retry_at) FROM backup_range r WHERE r.job_id = backup_target.job_id
            AND r.account_uid = backup_target.account_uid AND r.state = 'pending' AND r.retry_at > 0) AS retry_at`))
          .orderByRaw('retry_at ASC NULLS LAST').orderBy('sequence')
        let retryAt = Infinity
        const options = fetchOptions(job.id, uid, signal)
        const detailCursors = turn?.detailCursors ?? new Map<string, string>()
        for (const [index, target] of targets.entries()) {
          signal.throwIfAborted()
          onEvent?.(job.id, { event: 'target_started', uid: target.account_uid, stage: target.stage })
          const otherRetry = Math.min(retryAt, targets[index + 1]?.retry_at ?? Infinity)
          const next = await scanTarget(knex, target, config, fetcher, {
            ...options, detailCursors, shouldYield: () => otherRetry <= Date.now() || dueJob() !== undefined,
          })
          if (next !== undefined) {
            retryAt = Math.min(retryAt, next)
            if (next === 0) break
            continue
          }
          onEvent?.(job.id, { event: 'target_complete', uid: target.account_uid })
        }
        if (Number.isFinite(retryAt)) {
          await knex.transaction(async database => {
            options.assertAccount()
            await setJob(job.id, { status: 'queued' }, database)
            deferred.set(job.id, { retryAt, detailCursors })
          })
          return
        }
        // 与暂停、删除串行交接，避免已停止的任务进入导出队列。
        await knex.transaction(async database => {
          signal.throwIfAborted()
          await setJob(job.id, { phase: 'html', status: 'queued', export_progress: null }, database)
          handedOff.add(job.id)
        })
        onEvent?.(job.id, { event: 'html_queued' })
        kick('html')
        return
      }
      onEvent?.(job.id, { event: 'html_started' })
      const artifacts = await renderExport(task, job, config)
      signal.throwIfAborted()
      const problem = await knex.transaction(async database => {
        signal.throwIfAborted()
        const obsolete = database(ARTIFACTS).where({ job_id: job.id })
        if (artifacts.length) obsolete.whereNotIn('id', artifacts.map(artifact => artifact.id))
        await obsolete.delete()
        const { problem: mismatch, error } = await rangeProblem(database, job.id)
        await setJob(job.id, {
          status: mismatch ? 'needs_rescan' : 'complete', error, export_progress: savedProgress(task),
        }, database)
        return mismatch
      })
      const pdfVolumes = artifacts.filter(artifact => artifact.id.endsWith('-pdf')).length
      const markdownVolumes = artifacts.filter(artifact => artifact.id.endsWith('-md')).length
      onEvent?.(job.id, {
        event: problem ? 'needs_rescan' : 'job_complete', problem,
        volumes: artifacts.length, pdfVolumes, markdownVolumes, htmlVolumes: artifacts.length - pdfVolumes - markdownVolumes,
      })
    } catch (error) {
      deferred.delete(job.id)
      handedOff.delete(job.id)
      onEvent?.(job.id, { event: signal.aborted ? 'job_stopped' : 'job_failed', phase, error })
      let status: BackupStatus = 'failed'
      let message = '备份任务失败，请查看运行日志或重试'
      if (signal.aborted) {
        status = shutdown ? 'interrupted' : 'paused'
        message = ''
      } else if (error instanceof PdfBrowserError) {
        message = error.message
      } else if (phase === 'fetch' && error?.code === 'LOGIN_REQUIRED') {
        if (!(error instanceof JobError) && job.login_uid) auth.requireLogin(job.login_uid)
        status = 'waiting_login'
        message = error instanceof JobError ? error.message : '微博登录已失效，请用原账号登录后点击「继续」'
      } else if (phase === 'fetch' && NETWORK_ERRORS.has(error?.code)) {
        const verified = error.code === 'WEIBO_RATE_LIMITED' ? undefined : await auth.check().catch(() => undefined)
        status = verified?.state === 'login_required' ? 'waiting_login' : 'waiting_network'
        message = status === 'waiting_login' ? '微博登录已失效，请用原账号登录后点击「继续」' : fetchProblem(error)
      }
      const changed = await setJob(job.id, { status, error: message, export_progress: savedProgress(task) })
      if (changed) onEvent?.(job.id, { event: 'job_status', status, message })
    }
  }

  function dueJob(now = Date.now()) {
    for (const [id, turn] of deferred) {
      if (turn.retryAt > 0 && turn.retryAt <= now) return id
    }
  }

  async function nextJob(phase: JobPhase): Promise<BackupJobRow | undefined> {
    const queue = knex(JOBS).where({ status: 'queued', phase })
    if (phase === 'fetch') {
      clearTimeout(retryTimer)
      const now = Date.now()
      const due = dueJob(now)
      if (due) queue.orderByRaw('id = ? DESC', [due])
      const waiting = [...deferred].filter(([, turn]) => turn.retryAt > now)
      if (waiting.length) {
        queue.whereNotIn('id', waiting.map(([id]) => id))
        const earliest = Math.min(...waiting.map(([, turn]) => turn.retryAt))
        retryTimer = setTimeout(() => kick('fetch'), earliest - now)
      }
    }
    return queue.orderBy('created_at').orderBy('rowid').first()
  }

  function kick(phase: JobPhase) {
    const worker = workers[phase]
    worker.wake = true
    if (worker.work || shutdown) return
    worker.work = (async () => {
      while (!shutdown) {
        worker.wake = false
        const queued = { status: 'queued', phase }
        const job = await nextJob(phase)
        if (!job || shutdown) break
        // 先登记停止信号，再将任务改为运行中。排队时已被暂停的任务不能被领取。
        const task = { id: job.id, controller: new AbortController() }
        worker.active = task
        try {
          const claimed = await knex(JOBS).where({ ...queued, id: job.id })
            .update({ status: 'running', updated_at: Date.now(), export_progress: null })
          if (claimed) await run(job, task)
        } catch (error) {
          onEvent?.(job.id, { event: 'worker_failed', phase, error })
          throw error
        } finally {
          worker.active = undefined
        }
      }
    })().catch(error => {
      onEvent?.('service', { event: 'queue_failed', phase, error })
      console.error('稳部落任务数据库操作失败', error)
    }).finally(() => {
      worker.work = undefined
      if (worker.wake && !shutdown) kick(phase)
    })
  }

  return {
    async hasActiveJobs() {
      // 删除运行中的任务会先隐藏卡片，两条队列仍可能在释放图片和日志文件。
      const active = await knex(JOBS).whereIn('status', ACTIVE).first('id')
      return Boolean(active || workers.fetch.active || workers.html.active)
    },
    async inspect(id: string) {
      return knex.transaction(async database => {
        const job = await snapshot(await getJob(id, database), database)
        const unresolved = await database('backup_range').where({ job_id: id })
          .whereIn('state', ['pending', 'mismatch']).orderBy('state').orderBy('end_date', 'desc').limit(30)
        return { ...job, unresolved }
      })
    },
    async list() {
      // 导出可能持续很久，不能让新建任务把仍在运行或等待的任务挤出可操作列表。
      const recent = knex(JOBS).select('id').whereNot('status', 'deleted')
        .orderBy('created_at', 'desc').orderBy('rowid', 'desc').limit(100)
      const jobs = await knex(JOBS).whereIn('id', recent).orWhereIn('status', ACTIVE)
        .orderBy('created_at', 'desc').orderBy('rowid', 'desc')
      return Promise.all(jobs.map(job => snapshot(job)))
    },
    async page(requested: number, filter = 'all', focusJob?: string) {
      return knex.transaction(async db => {
        const all = filteredJobs(db, 'all')
        const filtered = filteredJobs(db, filter)
        const total = Number((await all.clone().count({ n: '*' }).first()).n)
        const matched = filter === 'all' ? total : Number((await filtered.clone().count({ n: '*' }).first()).n)
        const page = Math.max(1, Math.min(requested, Math.ceil(matched / JOB_PAGE_SIZE)))
        const ids: string[] = await filtered.orderBy('created_at', 'desc').orderBy('rowid', 'desc')
          .limit(JOB_PAGE_SIZE).offset((page - 1) * JOB_PAGE_SIZE).pluck('id')
        // 两条执行队列和正在查看的任务明细不受筛选、翻页影响，也不占本页名额。
        const rows = await all.where(function () {
          this.whereIn('id', ids).orWhereIn('status', ACTIVE)
          if (focusJob) this.orWhere('id', focusJob)
        }).orderBy('created_at', 'desc').orderBy('rowid', 'desc')
        const jobs = await Promise.all(rows.map(row => snapshot(row, db)))
        return { jobs, jobPage: { page, total, matched, ids } }
      })
    },
    create(input: NewTask) {
      return enqueue({ input })
    },
    retryRange(jobId: string, uid: string, rangeId: number) {
      return enqueue({ jobId, uid, rangeId })
    },
    retryDetails(jobId: string) {
      return enqueue({ jobId })
    },
    async resume(id: string) {
      const phase = await knex.transaction(async database => {
        const job = await getJob(id, database)
        onEvent?.(id, { event: 'resume_requested', status: job.status })
        if (!RESUMABLE.includes(job.status)) return job.phase
        const config = savedConfig(job.config)
        await checkResetConflict(database, config, id)
        if (config.retryDetailOf) await checkDetailRetry(database, config.retryDetailOf, id)
        const rescan = job.status === 'needs_rescan'
        if (rescan) await resetMismatches(database, id)
        const phase = rescan ? 'fetch' : job.phase
        await setJob(id, { status: 'queued', phase, error: '', ...(rescan && { export_progress: null }) }, database)
        return phase
      })
      kick(phase)
      return snapshot(await getJob(id))
    },
    async pause(id: string) {
      await stopJob(id, 'pause')
      return snapshot(await getJob(id))
    },
    async remove(id: string) {
      await stopJob(id, 'delete')
      return { deleted: true }
    },
    async forgetArtifacts() {
      // 只移除已清空的本机成品入口，任务、抓取断点和微博档案保留。
      await knex.transaction(async db => {
        await db(JOBS).whereIn('id', db(ARTIFACTS).select('job_id')).update({
          export_progress: db.raw("json_set(coalesce(export_progress, '{}'), '$.booksCleared', json('true'))"),
        })
        await db(ARTIFACTS).delete()
        await db(JOBS).whereNotNull('output_folder').update({ output_folder: null })
      })
    },
    async listArtifacts(jobId: string) {
      const job = await getJob(jobId)
      if (!['complete', 'needs_rescan'].includes(job.status)) {
        throw new JobError('JOB_NOT_READY', '导出完成后才能一次保存全部文件')
      }
      const rows = await readArtifacts(job)
      if (!rows.length) throw new JobError('ARTIFACT_NOT_FOUND', '本次任务没有可下载的文件', 404)
      return rows.map(file => ({ ...file, outputFolder: job.output_folder }))
    },
    async getArtifact(jobId: string, id: string) {
      const job = await knex(JOBS).where({ id: jobId }).first('id', 'status', 'output_folder')
      const artifact = job && (await readArtifacts(job)).find(file => file.id === id)
      if (!artifact) throw new JobError('ARTIFACT_NOT_FOUND', '生成文件不存在', 404)
      return { id, filename: artifact.filename, archivePath: artifact.archivePath, outputFolder: job.output_folder }
    },
    async shutdown() {
      shutdown = true
      clearTimeout(retryTimer)
      for (const worker of Object.values(workers)) worker.active?.controller.abort()
      await Promise.all(Object.values(workers).map(worker => worker.work))
    },
  }
}
