type Level = 'info' | 'success' | 'warning' | 'error'
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', timeStyle: 'medium', hourCycle: 'h23' })
const timestamp = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' })
type LogEvent = {
  time?: string
  event?: string
  uid?: string
  accountUid?: string
  postId?: string
  startDate?: string
  endDate?: string
  page?: number
  received?: number
  total?: number
  added?: number
  issue?: string
  problem?: { uid?: string; start_date?: string; end_date?: string; issue?: string }
  config?: { configList?: { uid: string }[]; fetchStartDate?: string; fetchEndDate?: string; isSkipFetch?: boolean }
  httpStatus?: number
  durationMs?: number
  url?: string
  error?: { message?: string; httpStatus?: number; endpoint?: string; reason?: string; field?: string } | string
  responseWriteError?: string
  status?: string
  state?: string
  level?: string
  message?: string
  text?: string
  code?: number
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
  developer_mode: '开发者模式', http_error: '服务错误', diagnosis_failed: '排障失败',
  job_created: '任务创建', job_started: '任务开始', job_stopped: '任务停止', job_complete: '任务完成',
  job_status: '任务状态', job_failed: '任务失败', worker_failed: '执行失败', queue_failed: '队列异常',
  resume_requested: '继续任务', pause_requested: '暂停任务', login_checked: '登录检查',
  target_started: '开始抓取', target_complete: '抓取结束', needs_rescan: '待核对',
  page_started: '抓取列表', page_committed: '列表已保存', detail_started: '获取详情',
  detail_pending: '详情待补', detail_failed: '详情失败', longtext_reused: '复用本地全文', request: '发出请求', response: '收到响应',
  response_capture_failed: '响应存档失败', request_failed: '请求失败',
  html_started: '开始导出', html_log: '导出日志', volume_saved: '分卷已保存',
}

function severity(entry: LogEvent, status: number): Level {
  const name = entry.event ?? ''
  // 用户主动暂停时，任务会携带被取消的请求异常。
  if (name === 'job_stopped') return 'info'
  if (name === 'child_exit') return entry.state === 'stopping' && !entry.code && !entry.signal ? 'info' : 'error'
  if (name === 'child_stderr') return 'warning'
  if (entry.error || entry.responseWriteError || status >= 400 || /_(failed|error)$/.test(name) ||
    entry.status === 'failed' || /^(error|fatal)$/i.test(entry.level)) return 'error'
  if (entry.issue || entry.problem || name === 'needs_rescan' || name === 'detail_pending' ||
    ['waiting_login', 'waiting_network', 'needs_rescan'].includes(entry.status) ||
    ['login_required', 'unavailable'].includes(entry.state) || /^warn(ing)?$/i.test(entry.level)) return 'warning'
  if (entry.state === 'authenticated' || ['job_complete', 'target_complete', 'page_committed', 'volume_saved', 'response'].includes(name)) {
    return 'success'
  }
  return 'info'
}

function queryDate(value: string) {
  if (!/^\d{1,11}$/.test(value)) return ''
  return new Date((Number(value) + 8 * 3600) * 1000).toISOString().slice(0, 10)
}

function summarize(entry: LogEvent) {
  const error = typeof entry.error === 'string' ? { message: entry.error } : entry.error
  const status = entry.httpStatus ?? error?.httpStatus
  const level = severity(entry, status)
  const url = entry.url ? URL.parse(entry.url, 'http://localhost') : undefined
  const params = url?.searchParams
  const endpoint = error?.endpoint || url?.pathname
  const name = entry.event
  const title = Object.hasOwn(labels, name) ? labels[name] : name || '运行日志'
  const description: string[] = []
  const metric: string[] = []
  const config = entry.config
  const uid = entry.uid || entry.problem?.uid || params?.get('uid')
  if (typeof endpoint === 'string') description.push(endpoint.split('/').pop() || endpoint)
  if (uid) description.push('UID ' + uid)
  else if (Array.isArray(config?.configList) && config.configList.length) {
    const targets = config.configList
    description.push(targets.length === 1 && targets[0]?.uid ? 'UID ' + targets[0].uid : `${targets.length} 个账号`)
  } else if (entry.accountUid) description.push('登录账号 ' + entry.accountUid)
  const resourceId = params?.get('id') || params?.get('cid')
  if (entry.postId) description.push('微博 ' + entry.postId)
  else if (resourceId) description.push((url.pathname.includes('/article/') ? '文章 ' : '微博 ') + resourceId)
  const start = entry.startDate || entry.problem?.start_date || config?.fetchStartDate || queryDate(params?.get('starttime'))
  const end = entry.endDate || entry.problem?.end_date || config?.fetchEndDate || queryDate(params?.get('endtime'))
  if (start && !config?.isSkipFetch) description.push(end && start !== end ? start + ' 至 ' + end : start)
  const page = entry.page ?? params?.get('page')
  if (page) description.push(`第 ${page} 页`)
  if (name === 'page_committed') {
    if (!entry.issue && entry.received !== undefined) description.push(`本页 ${entry.received} 条，共 ${entry.total} 条`)
    if (entry.added !== undefined) metric.push(`新增 ${entry.added} 条`)
  }
  if (name === 'service_started' && entry.version) description.push('稳部落 v' + entry.version)
  if (name === 'child_exit') description.push(entry.signal || `退出码 ${entry.code ?? '未知'}`)
  if (name === 'child_stderr' && entry.text) description.push(entry.text.trim().split('\n')[0])
  if (name === 'developer_mode') description.push(entry.enabled ? '已开启' : '已关闭')
  if (name === 'login_checked' && entry.state === 'authenticated') description.push('登录有效')
  if (name === 'login_checked' && entry.state === 'login_required') description.push('需要登录')
  if (name === 'job_status' && entry.status === 'paused') description.push('已暂停')
  if (entry.volumes !== undefined) metric.push(`${entry.volumes} 卷`)
  if (status) metric.push('HTTP ' + status)
  if (entry.durationMs !== undefined) metric.push(entry.durationMs + ' ms')
  const message = entry.issue || entry.problem?.issue || entry.responseWriteError || error?.message || entry.message || entry.filename
  if (message && name !== 'job_stopped') description.push(message)
  if (error?.field) description.push(error.field)
  else if (error?.reason) description.push(error.reason)
  return { level, title: entry.issue ? '待核对' : title, description: description.join(' · '), metric: metric.join(' · ') }
}

function logEntry(document: Document, line: string) {
  let entry: LogEvent
  try {
    const value = JSON.parse(line)
    if (typeof value?.event === 'string') entry = value
  } catch {
    // 旧日志和日志尾部被截断的行仍可查看原文。
  }
  if (!entry) {
    const level = /失败|异常|错误|\b(error|failed|fatal)\b/i.test(line) ? 'error' : /警告|\bwarn(ing)?\b/i.test(line) ? 'warning' : 'info'
    entry = { message: line, level }
  }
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
    time.title = timestamp.format(date) + '（北京时间）'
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
  payload.textContent = entry.event ? JSON.stringify(entry, null, 2) : line
  details.append(heading, payload)
  return details
}

// 仅保留当前日志的节点。刷新或切换异常筛选时复用同一条记录，保留展开状态。
const lists = new WeakMap<HTMLElement, Map<string, HTMLDetailsElement[]>>()

export function renderLogEvents(container: HTMLElement, text: string, onlyIssues: boolean): void {
  const previous = lists.get(container)
  const current = new Map<string, HTMLDetailsElement[]>()
  const visible: HTMLDetailsElement[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const matches = current.get(line) ?? []
    const item = previous?.get(line)?.[matches.length] ?? logEntry(container.ownerDocument, line)
    matches.push(item)
    current.set(line, matches)
    if (!onlyIssues || item.dataset.level === 'error' || item.dataset.level === 'warning') visible.push(item)
  }
  lists.set(container, current)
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
