type Level = 'info' | 'success' | 'warning' | 'error'
export type ResponseEvidence = Record<string, {
  result: Record<string, unknown>
  error: { fieldValue: unknown; recordId?: string }
}>
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', timeStyle: 'medium', hourCycle: 'h23' })
const timestamp = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' })
type LogEvent = {
  time?: string
  event?: string
  jobId?: string
  requestId?: string
  requestedAt?: string
  method?: string
  headers?: Record<string, string>
  query?: Record<string, string | string[]>
  result?: Record<string, unknown>
  outcome?: 'unavailable'
  responseFile?: string
  uid?: string
  loginUid?: string
  accountUid?: string
  postId?: string
  resourceId?: string
  sourcePostId?: string
  startDate?: string
  endDate?: string
  coveredStartDate?: string
  coveredEndDate?: string
  page?: number
  retry?: number
  maxRetries?: number
  delayMs?: number
  received?: number
  reusedRanges?: number
  recovery?: { unit: 'week' | 'day'; count: number; reason: string }
  total?: number
  pageCount?: number
  initialExpected?: number
  expected?: number
  observed?: number
  duplicates?: number
  skippedPostIds?: string[]
  failedItems?: { index?: number; postId?: string; field: string; issue: string }[]
  added?: number
  accounts?: number
  imported?: number
  skipped?: number
  issue?: string
  problem?: { uid?: string; account_uid?: string; start_date?: string; end_date?: string; issue?: string; problem_count?: number }
  config?: { configList?: { uid: string }[]; fetchStartDate?: string; fetchEndDate?: string; isSkipFetch?: boolean }
  httpStatus?: number
  durationMs?: number
  loadMs?: number
  initMs?: number
  processed?: number
  url?: string
  error?: {
    message?: string; httpStatus?: number; endpoint?: string; reason?: string
    field?: string; fieldValue?: unknown; recordId?: string; issue?: string
  } | string
  responseWriteError?: string
  status?: string
  phase?: 'fetch' | 'html'
  state?: string
  level?: string
  message?: string
  text?: string
  code?: number | string
  signal?: string
  filename?: string
  volumes?: number
  version?: string
  enabled?: boolean
}

const labels: Record<string, string> = {
  service_stopped: '服务停止', startup_failed: '启动失败', child_error: '进程错误',
  child_stderr: '进程输出', child_exit: '进程退出',
  service_started: '服务启动', startup_error: '启动失败', recovery_failed: '恢复失败', auth_failed: '登录异常',
  dev_ready: '开发工作台已就绪',
  developer_mode: '开发者模式', http_error: '服务错误', diagnosis_failed: '排障失败',
  archive_imported: '档案导入完成',
  archive_export_started: '开始导出 JSON', archive_export_ready: '已确定导出范围', archive_export_progress: '读取 JSON 档案',
  archive_export_completed: 'JSON 传输完成', archive_export_cancelled: 'JSON 传输取消或中断',
  archive_export_failed: 'JSON 导出失败',
  job_created: '任务创建', job_started: '任务开始', job_stopped: '任务停止', job_complete: '任务完成',
  job_status: '任务状态', job_deleted: '任务已删除', job_failed: '任务失败', worker_failed: '执行失败', queue_failed: '队列异常',
  resume_requested: '继续任务', pause_requested: '暂停任务', login_checked: '登录检查',
  target_started: '开始抓取', target_complete: '抓取结束', needs_rescan: '部分时段抓取异常',
  log_cleanup_failed: '自动清理日志失败', cache_size_failed: '统计缓存占用失败',
  ranges_reused: '沿用历史记录', range_resumed: '接续未读列表页', account_reset: '已清空该博主的档案和旧任务',
  page_started: '抓取列表', page_committed: '列表已保存', day_end_confirmed: '单日列表已读到空页', detail_started: '获取详情',
  page_retry_scheduled: '列表等待重试', page_retry_exhausted: '列表重试失败',
  list_item_failed: '微博抓取失败',
  detail_pending: '详情待补', detail_failed: '详情失败', longtext_reused: '复用本地全文',
  article_reused: '复用本地文章',
  longtext_unavailable: '全文不可见，保留列表正文', article_deleted: '原文章已删除，保留微博正文',
  article_unavailable: '文章不可见，保留微博正文',
  request: '发出请求', response: '收到响应',
  response_capture_failed: '响应存档失败', request_failed: '请求失败', api_failed: '接口异常',
  html_queued: '等待导出', html_started: '开始导出', html_log: '导出日志', volume_saved: '分卷已保存',
}

function severity(entry: LogEvent, status: number): Level {
  const name = entry.event ?? ''
  // 用户主动暂停时，任务会携带被取消的请求异常。
  if (name === 'job_stopped') return 'info'
  if (name === 'page_retry_scheduled') return 'warning'
  if (name === 'page_retry_exhausted') return 'error'
  if (name === 'child_exit') return entry.state === 'stopping' && !entry.code && !entry.signal ? 'info' : 'error'
  if (name === 'child_stderr') return 'warning'
  // 明确的可见性限制仍保留真实 HTTP 状态码和 ok 字段。
  if (name === 'response' && entry.outcome === 'unavailable' && !entry.error && !entry.responseWriteError) return 'info'
  const ok = entry.result?.ok
  if (entry.error || entry.responseWriteError || status >= 400 || ok === false || ok === 0 || ok === '0' || /_(failed|error)$/.test(name) ||
    entry.status === 'failed' || /^(error|fatal)$/i.test(entry.level)) return 'error'
  if (entry.issue || entry.recovery || entry.problem || name === 'needs_rescan' || name === 'detail_pending' ||
    ['waiting_login', 'waiting_network', 'needs_rescan'].includes(entry.status) ||
    ['login_required', 'unavailable'].includes(entry.state) || /^warn(ing)?$/i.test(entry.level)) return 'warning'
  if (entry.state === 'authenticated' || ['job_complete', 'target_complete', 'page_committed', 'day_end_confirmed', 'volume_saved', 'response', 'archive_export_completed'].includes(name)) {
    return 'success'
  }
  return 'info'
}

function queryDate(value: string) {
  if (!/^\d{1,11}$/.test(value)) return ''
  return new Date((Number(value) + 8 * 3600) * 1000).toISOString().slice(0, 10)
}

function requestParams(entry: LogEvent, url?: URL) {
  const params = new URLSearchParams(url?.search)
  if (entry.query && typeof entry.query === 'object') {
    for (const [key, value] of Object.entries(entry.query)) {
      params.delete(key)
      for (const item of Array.isArray(value) ? value : [value]) params.append(key, item)
    }
  }
  return params
}

function summarize(entry: LogEvent) {
  const error = typeof entry.error === 'string' ? { message: entry.error } : entry.error
  const status = entry.httpStatus ?? error?.httpStatus
  const level = severity(entry, status)
  const url = entry.url ? URL.parse(entry.url, 'http://localhost') : undefined
  const params = requestParams(entry, url)
  const endpoint = error?.endpoint || url?.pathname
  const name = entry.event
  const title = Object.hasOwn(labels, name) ? labels[name] : name || '运行日志'
  const description: string[] = []
  const metric: string[] = []
  const config = entry.config
  const uid = entry.uid || entry.problem?.account_uid || entry.problem?.uid || params?.get('uid')
  if (typeof endpoint === 'string') description.push(endpoint.split('/').pop() || endpoint)
  if (uid) description.push('UID ' + uid)
  else if (Array.isArray(config?.configList) && config.configList.length) {
    const targets = config.configList
    description.push(targets.length === 1 && targets[0]?.uid ? 'UID ' + targets[0].uid : `${targets.length} 个账号`)
  } else if (entry.loginUid || entry.accountUid) description.push('登录账号 ' + (entry.loginUid || entry.accountUid))
  const resourceId = params?.get('id') || params?.get('cid')
  if (entry.postId) description.push('微博 ' + entry.postId)
  else if (resourceId) description.push((url?.pathname.includes('/article/') ? '文章 ' : '微博 ') + resourceId)
  if (name === 'article_reused') {
    if (entry.resourceId) description.push('文章 ' + entry.resourceId)
    if (entry.sourcePostId) description.push('来自微博 ' + entry.sourcePostId)
  }
  const start = entry.startDate || entry.problem?.start_date || config?.fetchStartDate || queryDate(params?.get('starttime'))
  const end = entry.endDate || entry.problem?.end_date || config?.fetchEndDate || queryDate(params?.get('endtime'))
  if (start && !config?.isSkipFetch) description.push(end && start !== end ? start + ' 至 ' + end : start)
  const page = entry.page ?? params?.get('page')
  if (page) description.push(`第 ${page} 页`)
  if (name === 'page_retry_scheduled') {
    description.push(`${Math.ceil(entry.delayMs / 1000)} 秒后自动重试（${entry.retry} / ${entry.maxRetries}）`)
  }
  if (name === 'page_retry_exhausted') description.push(`已自动重试 ${entry.retry} 次，仍未成功`)
  if (name === 'ranges_reused') metric.push(`沿用 ${entry.reusedRanges} 个时段`)
  if (name === 'page_committed') {
    if (!entry.issue && entry.received !== undefined) description.push(`本页 ${entry.received} 条，共 ${entry.total} 条`)
    if (entry.skippedPostIds?.length) description.push(`无查看权限，已跳过 ${entry.skippedPostIds.length} 条`)
    const changed = entry.initialExpected != null && entry.total !== entry.initialExpected
    if (changed) description.push(`首页显示 ${entry.initialExpected} 条，最高 ${entry.expected} 条`)
    if (entry.duplicates) description.push(`本页重复 ${entry.duplicates} 条`)
    if (entry.recovery) {
      description.push(entry.recovery.reason)
      metric.push(`拆为 ${entry.recovery.count} 个时段`)
    } else if (changed || entry.duplicates || entry.issue) {
      if (entry.observed != null) description.push(`本段去重后 ${entry.observed} 条`)
      if (!entry.issue && entry.page < entry.pageCount) description.push(`继续抓取至第 ${entry.pageCount} 页`)
    }
    if (entry.coveredStartDate && entry.coveredEndDate) {
      description.push(`首批已覆盖 ${entry.coveredStartDate} 至 ${entry.coveredEndDate}`)
    }
    if (entry.added !== undefined) metric.push(`新增 ${entry.added} 条`)
  }
  if (name === 'service_started' && entry.version) description.push('稳部落 v' + entry.version)
  if (name === 'dev_ready') description.push(`源码加载 ${entry.loadMs} ms，工作台初始化 ${entry.initMs} ms`)
  if (name === 'archive_imported') {
    description.push(`${entry.accounts} 个账号`)
    metric.push(`新增 ${entry.imported} 条，跳过 ${entry.skipped} 条`)
  }
  if (name?.startsWith('archive_export_')) {
    if (entry.total != null) description.push(entry.processed
      ? `已读取 ${entry.processed} / ${entry.total} 条` : `共 ${entry.total} 条`)
    if (entry.code) description.push(String(entry.code))
  }
  if (name === 'child_exit') description.push(entry.signal || `退出码 ${entry.code ?? '未知'}`)
  if (name === 'child_stderr' && entry.text) description.push(entry.text.trim().split('\n')[0])
  if (name === 'developer_mode') description.push(entry.enabled ? '已开启' : '已关闭')
  if (name === 'login_checked' && entry.state === 'authenticated') description.push('登录有效')
  if (name === 'login_checked' && entry.state === 'login_required') description.push('需要登录')
  if (name === 'job_status' && entry.status === 'paused') description.push('已暂停')
  if (name === 'job_started' && entry.phase) metric.push(entry.phase === 'html' ? '导出阶段' : '抓取阶段')
  if (name === 'html_queued') description.push('抓取已结束，已加入导出队列')
  if (entry.volumes !== undefined) metric.push(`${entry.volumes} 卷`)
  if (name === 'response' && entry.result?.listCount !== undefined) {
    const total = entry.result.total === undefined ? '' : `，共 ${entry.result.total} 条`
    description.push(`本页 ${entry.result.listCount} 条` + total)
  }
  if (status) metric.push('HTTP ' + status)
  if (entry.durationMs !== undefined) metric.push(entry.durationMs + ' ms')
  if (error?.field) {
    const value = error.fieldValue === undefined ? '' : ' = ' + JSON.stringify(error.fieldValue)
    description.push(error.field + (value.length > 100 ? value.slice(0, 100) + '…' : value))
  } else if (error?.reason) description.push(error.reason)
  const message = entry.issue || entry.problem?.issue || entry.responseWriteError || (name === 'list_item_failed' && entry.message)
    || error?.message || entry.message || entry.filename || entry.result?.message
  if (message && name !== 'job_stopped') description.push(String(message))
  if (name === 'needs_rescan') {
    if (entry.problem?.problem_count) metric.push(`共 ${entry.problem.problem_count} 个异常时段`)
    description.push('到「任务中心」点击「重新抓取异常时段」')
  }
  const recovery = entry.recovery && (entry.recovery.unit === 'day' ? '按天补查' : '按周补查')
  return { level, title: recovery || (entry.issue ? '时段抓取异常' : title), description: description.join(' · '), metric: metric.join(' · ') }
}

function parseEvent(line: string): LogEvent {
  try {
    const value = JSON.parse(line)
    if (typeof value?.event === 'string') return value
  } catch {
    // 旧日志和日志尾部被截断的行仍可查看原文。
  }
  const level = /失败|异常|错误|\b(error|failed|fatal)\b/i.test(line) ? 'error' : /警告|\bwarn(ing)?\b/i.test(line) ? 'warning' : 'info'
  return { message: line, level }
}

function matchesPrevious(failure: LogEvent, previous: LogEvent) {
  const error = typeof failure.error === 'object' && failure.error
  if (!error || !failure.responseFile || !error.field || !previous?.url || previous.event !== 'response') return false
  if (error.httpStatus && previous.httpStatus !== error.httpStatus) return false
  return !error.endpoint || URL.parse(previous.url, 'http://localhost')?.pathname === error.endpoint
}

function linkedEvents(text: string, scope: string, evidence: ResponseEvidence) {
  const last = new Map<string, LogEvent>()
  const requests = new Map<string, LogEvent>()
  return text.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const entry = parseEvent(line)
    const id = entry.jobId || scope
    if (!id || (scope && id !== scope)) return { entry, line, inferred: false }
    entry.jobId = id
    const saved = entry.responseFile && evidence[id + '/' + entry.responseFile]
    if (saved && entry.error && typeof entry.error === 'object') {
      entry.result ??= saved.result
      entry.error = { ...saved.error, ...entry.error }
    }
    const key = entry.requestId && id + '/' + entry.requestId
    const previous = last.get(id)
    // Older versions saved an independent filename on a schema failure.
    // Never match by URL alone, or cross a subsequent request / task boundary.
    const inferred = !key && id !== 'service' && ['job_failed', 'detail_failed'].includes(entry.event) &&
      matchesPrevious(entry, previous)
    const related = inferred ? previous : key && requests.get(key)
    if (related) {
      entry.url ??= related.url
      entry.method ??= related.method
      entry.headers ??= related.headers
      entry.requestedAt ??= related.requestedAt ?? (related.event === 'request' ? related.time : undefined)
      entry.query ??= related.query
      entry.requestId ??= related.requestId
      entry.httpStatus ??= related.httpStatus
      entry.durationMs ??= related.durationMs
      entry.result ??= related.result
      entry.responseFile ??= related.responseFile
    }
    if (key) requests.set(key, entry)
    last.set(id, entry)
    return { entry, line, inferred }
  })
}

const queryLabels: Record<string, string> = {
  uid: '账号', id: '内容 ID', cid: '文章 ID', page: '页码', count: '每页条数',
  starttime: '开始时间', endtime: '结束时间', scene: '场景', locale: '语言',
  hasori: '原创', hasret: '转发', hastext: '文字', haspic: '图片', hasvideo: '视频', hasmusic: '音乐',
}
const resultLabels: Record<string, string> = {
  ok: '微博返回标记', total: '微博显示', listCount: '本页条数', message: '微博提示', code: '业务代码',
  uid: '账号', idstr: '微博 ID', title: '标题', bytes: '字节数', format: '格式', textLength: '正文长度', preview: '返回片段',
}

// Copy only the non-authentication headers passed by the Weibo client.
function reportContext(entry: LogEvent, params: URLSearchParams, inferred: boolean) {
  const headers = Object.fromEntries(Object.entries(entry.headers ?? {}).filter(([key]) =>
    ['accept', 'referer', 'x-requested-with'].includes(key.toLowerCase())))
  const query = Object.fromEntries([...new Set(params.keys())].map(key => {
    const values = params.getAll(key)
    return [key, values.length === 1 ? values[0] : values]
  }))
  return JSON.stringify({ ...entry, query, headers, ...(inferred && { inferredFromPreviousResponse: true }) })
}

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

function apiDetails(document: Document, entry: LogEvent, inferred: boolean) {
  const block = document.createElement('div')
  block.className = 'log-details'
  const error = typeof entry.error === 'object' ? entry.error : undefined
  const url = entry.url && URL.parse(entry.url, 'http://localhost')
  const endpoint = url ? url.origin + url.pathname : error?.endpoint
  if (endpoint) {
    const path = document.createElement('code')
    path.textContent = [entry.method, endpoint].filter(Boolean).join(' ')
    block.append(path)
  }
  if (entry.requestId) {
    const id = document.createElement('small')
    id.textContent = '请求编号 ' + entry.requestId
    block.append(id)
  }
  if (inferred) {
    const note = document.createElement('p')
    note.className = 'log-note'
    note.textContent = '旧日志未标注请求编号。请求参数取自同一任务紧邻的上一条响应。'
    block.append(note)
  }
  function fields(title: string, values: [string, string][], labels: Record<string, string>) {
    if (!values.length) return
    const heading = document.createElement('h4')
    heading.textContent = title
    const grid = document.createElement('dl')
    if (title === '异常详情') grid.className = 'log-problems'
    for (const [key, value] of values) {
      const pair = document.createElement('div')
      if (key === 'preview' || value.length > 80) pair.className = 'log-wide'
      const term = document.createElement('dt')
      term.textContent = Object.hasOwn(labels, key) ? labels[key] + ' · ' + key : key
      const data = document.createElement('dd')
      data.textContent = value || '（空）'
      if ((key === 'starttime' || key === 'endtime') && queryDate(value)) {
        const date = document.createElement('small')
        date.textContent = timestamp.format(Number(value) * 1000)
        data.append(date)
      }
      pair.append(term, data)
      grid.append(pair)
    }
    block.append(heading, grid)
  }
  const params = requestParams(entry, url)
  fields('请求参数', [...params], queryLabels)
  const results: [string, string][] = []
  const status = entry.httpStatus ?? error?.httpStatus
  if (status) results.push(['HTTP 状态码', String(status)])
  if (entry.durationMs !== undefined) results.push(['耗时', entry.durationMs + ' ms'])
  for (const [key, value] of Object.entries(entry.result ?? {})) {
    results.push([key, typeof value === 'object' ? JSON.stringify(value) : String(value)])
  }
  fields('返回摘要', results, resultLabels)
  const problems: [string, string][] = []
  if (error?.field) problems.push(['异常字段', error.field])
  if (error?.fieldValue !== undefined) problems.push(['字段原值', JSON.stringify(error.fieldValue)])
  if (error?.recordId) problems.push(['记录 ID', error.recordId])
  if (error?.reason) problems.push(['异常类型', error.reason])
  if (error?.issue) problems.push(['检查结果', error.issue])
  if (Array.isArray(entry.failedItems)) {
    for (const item of entry.failedItems) {
      const label = item.index == null ? '跳过' : `第 ${item.index + 1} 条`
      problems.push([label, [item.postId, item.field, item.issue].filter(Boolean).join(' · ')])
    }
  }
  fields('异常详情', problems, {})
  const hasBody = typeof entry.responseFile === 'string' && entry.responseFile.endsWith('.txt') && uuid.test(entry.responseFile.slice(0, -4))
  if ((hasBody || (!entry.responseFile && (entry.error || entry.failedItems))) && (entry.jobId === 'service' || uuid.test(entry.jobId))) {
    const actions = document.createElement('div')
    actions.className = 'job-actions'
    for (const copy of hasBody ? [false, true] : [true]) {
      const button = document.createElement('button')
      if (!copy) button.className = 'secondary'
      button.type = 'button'
      button.textContent = copy ? '复制排障信息' : '查看返回原文'
      button.dataset.responseFile = entry.responseFile ?? ''
      button.dataset.jobId = entry.jobId
      if (copy) button.dataset.report = reportContext(entry, params, inferred)
      actions.append(button)
    }
    const note = document.createElement('span')
    note.className = 'log-note'
    note.textContent = hasBody
      ? '排障信息含诊断目录和完整返回原文。请先检查正文、账号和本机路径等隐私信息，再分享给排障人员。'
      : '本次请求没有保存返回原文，可复制请求参数和异常信息。'
    actions.append(note)
    block.append(actions)
  } else if (entry.event === 'response') {
    const note = document.createElement('p')
    note.className = 'log-note'
    note.textContent = '这条记录没有保存返回原文。'
    block.append(note)
  }
  return block
}

function logEntry(document: Document, entry: LogEvent, line: string, inferred: boolean) {
  const summary = summarize(entry)
  const details = document.createElement('details')
  details.className = 'log-event'
  details.dataset.level = summary.level
  const heading = document.createElement('summary')
  heading.className = 'log-summary'
  const time = document.createElement('time')
  time.className = 'log-time'
  const date = new Date(entry.time)
  if (Number.isFinite(date.getTime())) {
    time.dateTime = date.toISOString()
    time.title = timestamp.format(date)
    time.textContent = clock.format(date)
  } else time.textContent = '—'
  heading.append(time)
  for (const [name, value] of [['kind', summary.title], ['description', summary.description], ['metric', summary.metric]]) {
    const span = document.createElement('span')
    span.className = 'log-' + name
    span.textContent = value
    heading.append(span)
  }
  const payload = document.createElement('pre')
  payload.className = 'log-payload'
  payload.textContent = line
  details.append(heading)
  const apiError = entry.event === 'request_failed' || entry.event === 'api_failed' ||
    (typeof entry.error === 'object' && entry.error?.endpoint)
  if (entry.url || entry.query || entry.result || entry.responseFile || entry.requestId || apiError || entry.failedItems) {
    const original = document.createElement('details')
    original.className = 'log-original'
    const label = document.createElement('summary')
    label.textContent = '原始事件'
    original.append(label, payload)
    details.append(apiDetails(document, entry, inferred), original)
  } else details.append(payload)
  return details
}

// 仅保留当前日志的节点。刷新或切换异常筛选时复用同一条记录，保留展开状态。
const lists = new WeakMap<HTMLElement, { scope: string; items: Map<string, HTMLDetailsElement[]> }>()

export function renderLogEvents(container: HTMLElement, text: string, onlyIssues: boolean, scope = '', evidence: ResponseEvidence = {}): void {
  const cache = lists.get(container)
  const previous = cache?.scope === scope ? cache.items : undefined
  const current = new Map<string, HTMLDetailsElement[]>()
  const visible: HTMLDetailsElement[] = []
  for (const { entry, line, inferred } of linkedEvents(text, scope, evidence)) {
    if (scope && entry.jobId && entry.jobId !== scope) continue
    const key = entry.requestId ? line + '\n' + entry.requestId : line
    const matches = current.get(key) ?? []
    const item = previous?.get(key)?.[matches.length] ?? logEntry(container.ownerDocument, entry, line, inferred)
    matches.push(item)
    current.set(key, matches)
    if (!onlyIssues || item.dataset.level === 'error' || item.dataset.level === 'warning') visible.push(item)
  }
  lists.set(container, { scope, items: current })
  if (!visible.length) {
    const empty = container.ownerDocument.createElement('p')
    empty.className = 'log-empty'
    empty.textContent = onlyIssues ? '当前日志中没有异常记录' : '暂无日志'
    container.replaceChildren(empty)
    return
  }
  visible.reverse()
  if (container.children.length !== visible.length || visible.some((item, index) => container.children[index] !== item)) {
    container.replaceChildren(...visible)
  }
}
