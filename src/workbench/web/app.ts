type View = 'jobs' | 'archives' | 'logs'
type Auth = { state: string; uid?: string; message?: string }
type Artifact = { id: string; filename: string }
type Target = {
  uid: string
  screenName?: string
  stage: string
  rangeStart?: string
  rangeEnd?: string
  nextPage?: number
  endPage?: number
  verifiedRanges: number
  pendingRanges: number
  verifiedPosts: number
  addedPosts: number
  detailsCompleted: number
}
type Job = {
  id: string
  createdAt: number
  status: string
  phase: 'fetch' | 'html'
  config: { fetchStartDate: string; fetchEndDate: string; isSkipFetch: boolean; onlyRetry: boolean; verifyDaily: boolean }
  pendingErrors: number
  error?: string
  targets: Target[]
  artifacts: Artifact[]
}
type State = { auth: Auth; jobs: Job[] }
type ArchiveUser = { id?: string | number; idstr?: string; uid?: string; screen_name?: string }
type ArchivePage = { html: string; total: number }
type DailyCount = {
  date: string
  localCount: number
  observed: number
  expected: number | null
  status: 'verified' | 'mismatch' | 'pending' | 'grouped'
  issue?: string
}

const authLabels: Record<string, string> = {
  unknown: '正在读取登录状态',
  checking: '正在校验登录',
  authenticated: '微博已登录',
  login_required: '未登录',
  logging_in: '请在浏览器中完成登录',
  unavailable: '暂时无法校验登录',
}
const statusLabels: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  paused: '已暂停',
  interrupted: '已中断',
  waiting_login: '等待登录',
  waiting_network: '等待网络',
  needs_rescan: '待核对',
  complete: '已完成',
  failed: '失败',
}
const canPause = new Set(['queued', 'running', 'interrupted', 'waiting_login', 'waiting_network'])
const canResume = new Set(['paused', 'interrupted', 'waiting_login', 'waiting_network', 'needs_rescan', 'failed'])
const pageSize = 20
const token = location.hash.slice(1)
const validSession = /^[a-f0-9]{64}$/i.test(token)

function element<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const item = document.createElement(tag)
  if (text !== undefined) item.textContent = text
  if (className) item.className = className
  return item
}

const notice = element<HTMLParagraphElement>('notice')
const login = element<HTMLButtonElement>('login')
const logout = element<HTMLButtonElement>('logout')
const checkLogin = element<HTMLButtonElement>('check-login')
const loginCheckDialog = element<HTMLDialogElement>('login-check-dialog')
const createJob = element<HTMLButtonElement>('create-job')
const form = element<HTMLFormElement>('new-job')
const myUid = element<HTMLButtonElement>('my-uid')
const targetsField = element<HTMLTextAreaElement>('targets')
const jobFilter = element<HTMLSelectElement>('job-filter')
const fetchStart = element<HTMLInputElement>('fetch-start')
const fetchEnd = element<HTMLInputElement>('fetch-end')
const offline = element<HTMLInputElement>('offline')
const onlyRetry = element<HTMLInputElement>('only-retry')
const verifyDaily = element<HTMLInputElement>('verify-daily')
const dailyDialog = element<HTMLDialogElement>('daily-dialog')
const dailyMonth = element<HTMLSelectElement>('daily-month')
const dailyPrev = element<HTMLButtonElement>('daily-prev')
const dailyNext = element<HTMLButtonElement>('daily-next')
const dailyRows = element('daily-rows')
const dailyMessage = element('daily-message')
let dailyTarget: { jobId: string; uid: string }
let dailyRequest: AbortController | undefined
const copyFetchRange = element<HTMLButtonElement>('copy-fetch-range')
const rangeButtons = form.querySelectorAll<HTMLButtonElement>('button[data-range]')
const archiveSelect = element<HTMLSelectElement>('archive-user')
const archiveList = element('archive-list')
const archivePage = element<HTMLInputElement>('archive-page')
const archiveJump = element<HTMLButtonElement>('archive-jump')
const previousPosts = element<HTMLButtonElement>('previous-posts')
const nextPosts = element<HTMLButtonElement>('next-posts')
let view: View = 'jobs'
let offset = 0
let shownTotal = 0
let lastJobs = ''
let currentJobs: Job[] = []
let previousAuthMessage = ''
let authState = 'unknown'
let archiveRequest: AbortController | undefined
let archiveResizeObserver: ResizeObserver | undefined
let statePending = false

function showNotice(text: string, error = false) {
  notice.hidden = !text
  notice.textContent = text
  notice.dataset.error = String(error)
}

async function route(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers)
  headers.set('x-stablog-session', token)
  const response = await fetch(path, { ...options, headers, cache: 'no-store' })
  if (!response.ok) {
    const problem = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(problem?.error || `请求失败（${response.status}）`)
  }
  return response
}

async function read<T>(path: string, signal?: AbortSignal) {
  const response = await route(path, { signal })
  return await response.json() as T
}

function post(path: string, value?: unknown) {
  return route(path, value === undefined
    ? { method: 'POST' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })
}

async function run(control: HTMLButtonElement, operation: () => Promise<void>) {
  if (control.disabled) return
  control.disabled = true
  showNotice('')
  try {
    await operation()
  } catch (error) {
    showNotice(error instanceof Error ? error.message : String(error), true)
  } finally {
    control.disabled = control === login && ['logging_in', 'checking'].includes(authState)
  }
}

function action(label: string, operation: (control: HTMLButtonElement) => Promise<void>) {
  const button = node('button', label, 'secondary')
  button.type = 'button'
  button.addEventListener('click', () => { void run(button, () => operation(button)) })
  return button
}

function updateAuth(auth: Auth, notify = true) {
  authState = auth.state
  myUid.hidden = auth.state !== 'authenticated' || !auth.uid
  myUid.value = auth.state === 'authenticated' ? auth.uid || '' : ''
  const info = element<HTMLSpanElement>('auth-state')
  info.dataset.state = auth.state
  info.textContent = auth.uid ? `${authLabels[auth.state] ?? auth.state} · ${auth.uid}` : authLabels[auth.state] ?? auth.state
  login.hidden = auth.state === 'authenticated'
  login.disabled = auth.state === 'logging_in' || auth.state === 'checking'
  login.textContent = auth.state === 'logging_in' ? '等待登录' : '登录微博'
  checkLogin.hidden = !['unavailable', 'authenticated'].includes(auth.state)
  logout.hidden = auth.state !== 'authenticated'

  const message = auth.message || ''
  if (notify && message && message !== previousAuthMessage && !(auth.state === 'login_required' && message === '请重新登录微博')) {
    showNotice(message, auth.state === 'unavailable')
  }
  previousAuthMessage = message
}

myUid.addEventListener('click', () => {
  const uid = myUid.value
  if (!uid) return
  const previous = targetsField.value.trim()
  if (!previous.split(/[\s,，、]+/).includes(uid)) targetsField.value = [previous, uid].filter(Boolean).join('\n')
  targetsField.focus()
  targetsField.scrollTop = targetsField.scrollHeight
})

function showJobs() {
  const heading = element('job-heading')
  heading.focus({ preventScroll: true })
  heading.scrollIntoView({ block: 'start' })
}
element('jump-jobs').addEventListener('click', showJobs)
element('jump-create').addEventListener('click', () => {
  targetsField.focus({ preventScroll: true })
  form.scrollIntoView({ block: 'start' })
})

function showLoginCheckResult(message: string) {
  element('login-check-message').textContent = message
  loginCheckDialog.showModal()
}

function loginCheckMessage(auth: Auth) {
  if (auth.state === 'authenticated') {
    return auth.uid ? `微博登录有效，账号 UID ${auth.uid}。` : '微博登录有效。'
  }
  if (auth.state === 'login_required') return '当前没有可用的微博登录状态，请重新登录。'
  return auth.message || '暂时无法确认微博登录状态，请稍后重试。'
}

function targetLabel({ uid, screenName }: Target) {
  return screenName ? `${screenName}(${uid})` : uid
}

function dateRange(start: string, end: string) {
  return start === end ? start : `${start} 至 ${end}`
}

function fillDay(uid: string, date: string) {
  dailyDialog.close()
  element<HTMLTextAreaElement>('targets').value = uid
  offline.checked = onlyRetry.checked = false
  verifyDaily.checked = true
  fetchStart.value = fetchEnd.value = date
  updateDateRange()
  updateFormOptions()
  showNotice(`已填入账号 ${uid} 和 ${date}，确认后点击「创建备份任务」。`)
  notice.scrollIntoView({ block: 'start' })
  fetchStart.focus({ preventScroll: true })
}

const dailyLabels = { verified: '单日通过', mismatch: '待核对', pending: '待查询', grouped: '整段通过' }

function dailyEntries(uid: string, days: DailyCount[]) {
  const entries = document.createDocumentFragment()
  for (const [index, day] of days.entries()) {
    const row = node('tr')
    row.dataset.status = day.status
    const date = node('th')
    date.scope = 'row'
    const button = node('button', day.date.slice(5), 'secondary')
    button.type = 'button'
    button.setAttribute('aria-label', `将 ${day.date} 填入抓取表单`)
    button.addEventListener('click', () => fillDay(uid, day.date))
    date.append(button)
    const status = day.status === 'verified' && day.expected === 0 ? '确认无记录' : dailyLabels[day.status]
    row.append(date, node('td', String(day.localCount)), node('td', String(day.observed)),
      node('td', String(day.expected ?? '—')), node('td', status))
    entries.append(row)
    if (day.issue && day.issue !== days[index - 1]?.issue) {
      const explanation = node('tr')
      const message = node('td', day.issue, 'daily-issue')
      message.colSpan = 5
      explanation.append(message)
      entries.append(explanation)
    }
  }
  return entries
}

async function loadDaily() {
  dailyRequest?.abort()
  const current = new AbortController()
  dailyRequest = current
  const { jobId, uid } = dailyTarget
  dailyPrev.disabled = dailyMonth.selectedIndex <= 0
  dailyNext.disabled = dailyMonth.selectedIndex >= dailyMonth.options.length - 1
  dailyMessage.hidden = false
  dailyMessage.textContent = '正在读取明细…'
  dailyRows.replaceChildren()
  const path = `/api/jobs/${encodeURIComponent(jobId)}/daily/${encodeURIComponent(uid)}?month=${dailyMonth.value}`
  try {
    const { days } = await read<{ days: DailyCount[] }>(path, current.signal)
    if (current.signal.aborted) return
    dailyRows.replaceChildren(dailyEntries(uid, days))
    dailyMessage.hidden = days.length > 0
    if (!days.length) dailyMessage.textContent = '本月没有抓取日期。'
  } catch (error) {
    if (!current.signal.aborted) dailyMessage.textContent = error instanceof Error ? error.message : '明细加载失败，请刷新。'
  }
}

function openDaily(job: Job, target: Target) {
  dailyTarget = { jobId: job.id, uid: target.uid }
  const { fetchStartDate, fetchEndDate } = job.config
  element('daily-user').textContent = targetLabel(target)
  const month = new Date(fetchStartDate.slice(0, 7) + '-01T00:00:00Z')
  const choices: HTMLOptionElement[] = []
  while (month.toISOString().slice(0, 7) <= fetchEndDate.slice(0, 7)) {
    const option = node('option', `${month.getUTCFullYear()} 年 ${month.getUTCMonth() + 1} 月`)
    option.value = month.toISOString().slice(0, 7)
    choices.push(option)
    month.setUTCMonth(month.getUTCMonth() + 1)
  }
  dailyMonth.replaceChildren(...choices)
  dailyMonth.value = (target.rangeEnd || fetchEndDate).slice(0, 7)
  dailyDialog.showModal()
  void loadDaily()
}

dailyPrev.addEventListener('click', () => { dailyMonth.selectedIndex--; void loadDaily() })
dailyNext.addEventListener('click', () => { dailyMonth.selectedIndex++; void loadDaily() })
dailyMonth.addEventListener('change', () => { void loadDaily() })
element('daily-refresh').addEventListener('click', () => { void loadDaily() })
dailyDialog.addEventListener('close', () => {
  if (!dailyDialog.open) dailyRequest?.abort()
})

function jobProgress(target: Target, job: Job) {
  const item = node('li')
  const label = targetLabel(target)
  const details = job.targets.length > 1 ? [label] : []
  if (target.stage === 'pending') details.push('等待抓取')
  if (target.verifiedPosts) details.push(`已核对 ${target.verifiedPosts} 条微博`)
  else if (target.verifiedRanges && !job.config.onlyRetry) {
    const empty = target.stage === 'complete' && !target.pendingRanges
    details.push(empty ? '已核对，所选时段未查到微博' : `已核对 ${target.verifiedRanges} 个时段`)
  }
  if (target.addedPosts || (target.stage === 'complete' && target.verifiedPosts)) {
    details.push(`新增 ${target.addedPosts} 条`)
  }
  if (target.pendingRanges) details.push(`${target.pendingRanges} 个时段待核对`)
  if (target.detailsCompleted) details.push(`已补全 ${target.detailsCompleted} 条详情`)
  if (target.stage === 'details' && job.status === 'running') details.push('正在补全长文和文章')
  if (job.config.onlyRetry && target.stage === 'complete' && !target.detailsCompleted && !job.pendingErrors) {
    details.push('所选时段没有待补全的详情')
  }
  const subset = target.rangeStart !== job.config.fetchStartDate || target.rangeEnd !== job.config.fetchEndDate
  if (subset && target.rangeStart && target.rangeEnd && target.stage === 'fetch') {
    details.push(`当前 ${dateRange(target.rangeStart, target.rangeEnd)}`)
  }
  const showPage = target.stage === 'fetch' && job.status !== 'needs_rescan' && target.endPage > 1
  if (showPage) details.push(`第 ${target.nextPage} / ${target.endPage} 页`)
  if (details.length) {
    const summary = node('div', undefined, 'target-info')
    for (const text of details) summary.append(node('span', text))
    item.append(summary)
  }
  if (!job.config.onlyRetry) {
    const button = node('button', '每日明细', 'secondary')
    button.type = 'button'
    button.setAttribute('aria-label', `${label} 的每日明细`)
    button.addEventListener('click', () => openDaily(job, target))
    item.append(button)
  }
  if (showPage) {
    const progress = node('progress')
    progress.setAttribute('aria-label', `${label} 的抓取位置`)
    progress.max = target.endPage
    progress.value = Math.min(target.endPage, target.nextPage - 1)
    item.append(progress)
  }
  return item
}

function jobGroup(job: Job) {
  if (['needs_rescan', 'waiting_network', 'waiting_login', 'failed'].includes(job.status)
    || (job.status === 'complete' && job.pendingErrors && !job.config.isSkipFetch)) return 'issue'
  if (['paused', 'interrupted'].includes(job.status)) return 'paused'
  return job.status === 'complete' ? 'complete' : 'active'
}

function jobItem(job: Job) {
  const item = node('article', undefined, 'job')
  item.dataset.group = jobGroup(job)
  const title = node('div', undefined, 'job-title')
  const phase = job.phase === 'html' ? '正在生成 HTML' : '正在抓取'
  const needsAttention = item.dataset.group === 'issue'
  const status = job.status === 'running' ? phase : needsAttention && job.status === 'complete'
    ? '详情待补全' : statusLabels[job.status] ?? job.status
  const first = job.targets[0]
  const avatar = node('span', Array.from(first?.screenName || '微')[0], 'job-avatar')
  avatar.setAttribute('aria-hidden', 'true')
  const account = node('div', undefined, 'job-account')
  const name = node('h3', first?.screenName || first?.uid || '微博备份')
  if (first?.screenName) name.append(node('span', `(${first.uid})`))
  if (job.targets.length > 1) name.append(node('span', ` 等 ${job.targets.length} 个账号`))
  account.append(name)
  const { fetchStartDate, fetchEndDate, isSkipFetch, onlyRetry } = job.config
  const mode = onlyRetry ? '补抓失败项' : job.config.verifyDaily ? '逐日核对' : '抓取'
  account.append(node('p', isSkipFetch ? '使用本地档案生成 HTML' : `${mode} · ${dateRange(fetchStartDate, fetchEndDate)}`, 'job-range'))
  title.append(avatar, account, node('span', status, 'job-status'))
  item.append(title)
  if (!isSkipFetch) {
    const progressList = node('ul', undefined, 'job-targets')
    progressList.append(...job.targets.map(target => jobProgress(target, job)))
    if (job.pendingErrors) progressList.append(node('li', `还有 ${job.pendingErrors} 条详情待补全`))
    item.append(progressList)
  }
  if (job.status === 'complete' && !job.artifacts.length) {
    item.append(node('p', '本地档案中没有符合导出条件的微博，未生成 ZIP。', 'job-range'))
  }
  if (job.error) item.append(node('p', job.error, 'job-error'))
  const actions = node('div', undefined, 'job-actions')
  if (canPause.has(job.status)) {
    actions.append(action('暂停', async () => {
      await post(`/api/jobs/${encodeURIComponent(job.id)}/pause`)
      await refreshState()
    }))
  }
  if (canResume.has(job.status)) {
    actions.append(action(job.status === 'needs_rescan' ? '重扫待核对时段' : '继续', async () => {
      await post(`/api/jobs/${encodeURIComponent(job.id)}/resume`)
      await refreshState()
    }))
  }
  const inspect = node('button', needsAttention ? '排查问题' : '查看日志', 'text-action inspect-job')
  inspect.type = 'button'
  inspect.addEventListener('click', () => {
    logScope.value = job.id
    document.querySelector<HTMLButtonElement>('nav [data-view="logs"]').click()
    logScope.focus({ preventScroll: true })
    element('view-logs').scrollIntoView({ block: 'start' })
  })
  actions.append(inspect)
  for (const artifact of job.artifacts) {
    const save = action('', async () => saveArchive(artifact, job.id))
    save.classList.add('download')
    save.append(node('span', artifact.filename), node('strong', '保存'))
    save.setAttribute('aria-label', `保存 ${artifact.filename}`)
    item.append(save)
  }
  if (job.createdAt) {
    const date = new Date(job.createdAt)
    const created = node('time', date.toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }))
    created.dateTime = date.toISOString()
    created.title = '创建时间（北京时间）' + date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
    actions.prepend(created)
  }
  item.append(actions)
  return item
}

function displayJobs() {
  const all = jobFilter.value === 'all'
  const jobs = all ? currentJobs : currentJobs.filter(job => jobGroup(job) === jobFilter.value)
  const total = currentJobs.length
  jobFilter.hidden = !total
  element('jump-jobs').hidden = !total
  element('empty-jobs').hidden = !!total
  element('job-count').textContent = !total ? '' : all ? String(total) : `${jobs.length} / ${total}`
  const list = element('job-list')
  list.replaceChildren(...jobs.map(jobItem))
  if (total && !jobs.length) list.append(node('p', '当前状态下没有任务', 'empty'))
}
jobFilter.addEventListener('change', displayJobs)

async function refreshState() {
  if (statePending) return
  statePending = true
  try {
    const state = await read<State>('/api/state')
    updateAuth(state.auth)
    const jobs = JSON.stringify(state.jobs)
    if (jobs !== lastJobs) {
      lastJobs = jobs
      currentJobs = state.jobs
      updateLogJobs(state.jobs)
      displayJobs()
    }
  } finally {
    statePending = false
  }
}

function updateDateRange(preset?: string) {
  const beijingNow = Date.now() + 8 * 60 * 60 * 1000
  const daysAgo = (days: number) => new Date(beijingNow - days * 86_400_000).toISOString().slice(0, 10)
  const today = daysAgo(0)
  const starts: Record<string, string> = {
    all: fetchStart.min, week: daysAgo(6), month: daysAgo(29), year: today.slice(0, 4) + '-01-01',
  }
  if (preset) {
    fetchStart.value = starts[preset]
    fetchEnd.value = today
  }
  fetchStart.max = fetchEnd.max = today
  fetchEnd.min = fetchStart.value || fetchStart.min
  for (const button of rangeButtons) {
    const selected = fetchStart.value === starts[button.dataset.range] && fetchEnd.value === today
    button.setAttribute('aria-pressed', String(selected))
  }
}

function dateMs(value: string, end = false) {
  if (!value) return undefined
  const ms = Date.parse(value + (end ? 'T23:59:59.999+08:00' : 'T00:00:00+08:00'))
  if (!Number.isFinite(ms)) throw new Error('日期无效')
  return ms
}

function taskConfig() {
  const values = new FormData(form)
  const get = (name: string) => String(values.get(name) ?? '')
  const targets = [...new Set(get('targets').split(/\r?\n/).flatMap(line => {
    const value = line.trim()
    return /^[\d\s,，、]+$/.test(value) ? value.split(/[\s,，、]+/) : [value]
  }).filter(Boolean))]
  if (!targets.length || targets.length > 100) {
    throw new Error('请输入 1 到 100 项微博 UID 或主页链接')
  }
  const outputStartAtMs = dateMs(get('outputFrom'))
  const outputEndAtMs = dateMs(get('outputTo'), true)
  if (outputEndAtMs !== undefined && outputStartAtMs !== undefined && outputEndAtMs < outputStartAtMs) {
    throw new Error('导出结束日期不能早于起始日期')
  }
  return {
    configList: targets.map(uid => ({ uid })),
    fetchStartDate: get('fetchStartDate') || undefined,
    fetchEndDate: get('fetchEndDate') || undefined,
    outputStartAtMs,
    outputEndAtMs,
    imageQuilty: get('images'),
    postAtOrderBy: get('order'),
    volumeSplitBy: get('split'),
    volumeSplitCount: Number(get('splitCount')),
    verifyDaily: values.has('verifyDaily') && !values.has('offline') && !values.has('onlyRetry'),
    onlyRetry: values.has('onlyRetry'),
    isSkipFetch: values.has('offline'),
    isOnlyArticle: values.has('onlyArticle'),
    isOnlyOriginal: values.has('onlyOriginal'),
  }
}

function startArchiveRequest() {
  archiveRequest?.abort()
  const current = new AbortController()
  archiveRequest = current
  return current
}

function clearArchivePreview() {
  archiveResizeObserver?.disconnect()
  archiveResizeObserver = undefined
  archiveList.replaceChildren()
}

function showArchiveStatus(message: string) {
  clearArchivePreview()
  const status = node('p', message, 'empty')
  status.setAttribute('role', 'status')
  archiveList.append(status)
}

function showArchivePreview(html: string) {
  clearArchivePreview()
  const frame = node('iframe', undefined, 'archive-preview')
  frame.title = '微博档案预览'
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.referrerPolicy = 'no-referrer'
  frame.addEventListener('load', () => {
    const body = frame.contentDocument?.body
    if (!frame.isConnected || !body) return
    const resize = () => {
      const { top, bottom } = body.getBoundingClientRect()
      const bottomMargin = Number.parseFloat(getComputedStyle(body).marginBottom) || 0
      const height = String(Math.max(1, Math.ceil(Math.max(bottom + bottomMargin, top + body.scrollHeight))))
      if (frame.height !== height) frame.height = height
    }
    archiveResizeObserver = new ResizeObserver(resize)
    archiveResizeObserver.observe(body)
    resize()
  }, { once: true })
  frame.srcdoc = html
  archiveList.append(frame)
}

function updateArchivePaging(loading = false) {
  const pages = Math.ceil(shownTotal / pageSize)
  const disabled = loading || !pages
  archivePage.max = String(Math.max(1, pages))
  archivePage.value = String(Math.floor(offset / pageSize) + 1)
  archivePage.disabled = archiveJump.disabled = disabled
  previousPosts.disabled = disabled || offset === 0
  nextPosts.disabled = disabled || offset + pageSize >= shownTotal
  element('archive-page-count').textContent = pages ? `共 ${pages} 页` : ''
  element('archive-count').textContent = shownTotal
    ? `第 ${offset + 1}–${Math.min(offset + pageSize, shownTotal)} 条，共 ${shownTotal} 条` : ''
}

async function listArchives() {
  const current = startArchiveRequest()
  const wasDisabled = archiveSelect.disabled
  archiveSelect.disabled = true
  showArchiveStatus('正在读取本地档案…')
  updateArchivePaging(true)
  try {
    const { users } = await read<{ users: ArchiveUser[] }>('/api/archives', current.signal)
    if (current.signal.aborted) return
    const selected = archiveSelect.value
    archiveSelect.replaceChildren(...users.map(user => {
      const id = String(user.idstr ?? user.uid ?? user.id ?? '')
      const option = node('option', `${user.screen_name || id} · ${id}`)
      option.value = id
      return option
    }))
    if ([...archiveSelect.options].some(option => option.value === selected)) {
      archiveSelect.value = selected
    } else {
      offset = shownTotal = 0
    }
    if (!archiveSelect.options.length) archiveSelect.append(node('option', '暂无本地账号'))
    archiveSelect.disabled = !users.length
  } catch (error) {
    if (current.signal.aborted) return
    archiveSelect.disabled = wasDisabled
    showArchiveStatus('读取本地账号失败。')
    updateArchivePaging()
    throw error
  }
  await loadPosts(current)
}

async function loadPosts(current = startArchiveRequest()) {
  const user = archiveSelect.disabled ? '' : archiveSelect.value
  if (!user) {
    offset = shownTotal = 0
    showArchiveStatus('完成一次备份即可查看档案。')
    updateArchivePaging()
    return
  }
  showArchiveStatus('正在读取微博档案…')
  updateArchivePaging(true)
  try {
    while (!current.signal.aborted) {
      const { html, total } = await read<ArchivePage>(
        `/api/archives/${encodeURIComponent(user)}/preview?offset=${offset}&limit=${pageSize}`, current.signal)
      if (current.signal.aborted) return
      shownTotal = total
      const lastOffset = Math.max(0, Math.ceil(total / pageSize) - 1) * pageSize
      if (total > 0 && offset > lastOffset) {
        offset = lastOffset
        continue
      }
      if (html) showArchivePreview(html)
      else showArchiveStatus('这个账号尚无微博备份。')
      if (!total) offset = 0
      updateArchivePaging()
      return
    }
  } catch (error) {
    if (current.signal.aborted) return
    showArchiveStatus('读取微博档案失败。')
    updateArchivePaging()
    throw error
  }
}

type SaveResult = { status: string; message?: string }
const saves = new Map<string, (result: SaveResult) => void>()
window.addEventListener('message', event => {
  if (event.source !== parent || event.data?.type !== 'stablog:save-result') return
  saves.get(event.data.requestId)?.(event.data)
})

async function saveArchive(artifact: Artifact, jobId: string) {
  if (window.parent !== window) {
    const requestId = Array.from(crypto.getRandomValues(new Uint8Array(16)), part => part.toString(16).padStart(2, '0')).join('')
    const result = await new Promise<SaveResult>(resolve => {
      const timer = window.setTimeout(() => {
        saves.delete(requestId)
        resolve({ status: 'failed', message: 'DSH 保存请求超时，请重试' })
      }, 300_000)
      saves.set(requestId, reply => {
        window.clearTimeout(timer)
        saves.delete(requestId)
        resolve(reply)
      })
      parent.postMessage({ type: 'stablog:save', jobId, id: artifact.id, filename: artifact.filename, requestId }, '*')
    })
    if (result.status === 'cancelled') return
    if (result.status === 'requested') {
      showNotice('已发起下载')
      return
    }
    if (result.status !== 'saved') throw new Error(result.message || 'DSH 无法保存文件')
    showNotice('已保存文件')
    return
  }

  const id = encodeURIComponent(artifact.id)
  const target = `/api/artifacts/${encodeURIComponent(jobId)}/${id}`
  const file = await (await route(target)).blob()
  const url = URL.createObjectURL(file)
  const anchor = node('a')
  anchor.href = url
  anchor.download = artifact.filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

type LogSnapshot = {
  text: string
  developer: boolean
  dshConnected: boolean
  folder: string
  writeFailure: string
  analysis: string
  analyzing: boolean
}

const logScope = element<HTMLSelectElement>('log-scope')
const developerMode = element<HTMLInputElement>('developer-mode')
const analyzeLog = element<HTMLButtonElement>('analyze-log')
const copyReport = element<HTMLButtonElement>('copy-report')
const reportPrompt = element<HTMLTextAreaElement>('report-prompt')
const analyzing = new Set<string>()
let logRequest: AbortController | undefined
let logData: LogSnapshot | undefined
let scopeVersion = 0
let savingDeveloper = false
let logView = 'events'
const logViews = document.querySelectorAll<HTMLButtonElement>('button[data-log-view]')
const events = element('log-events')
const rawLog = element('log')
let logRenderVersion = 0

async function updateLogContent() {
  const version = ++logRenderVersion
  rawLog.hidden = logView !== 'raw'
  events.hidden = !rawLog.hidden
  if (!validSession || events.hidden) return
  if (!logData) {
    events.textContent = rawLog.textContent
    return
  }
  try {
    const { renderLogEvents } = await import('./log-events.js')
    if (version === logRenderVersion) renderLogEvents(events, logData.text, logView === 'issues')
  } catch (error) {
    if (version === logRenderVersion) events.textContent = '事件列表加载失败，请切换到「日志原文」。' + error.message
  }
}

for (const button of logViews) {
  button.addEventListener('click', () => {
    logView = button.dataset.logView
    for (const item of logViews) item.setAttribute('aria-pressed', String(item === button))
    void updateLogContent()
    if (!rawLog.hidden) rawLog.scrollTop = rawLog.scrollHeight
  })
}

function updateLogJobs(jobs: Job[]) {
  const selected = logScope.value
  const options = jobs.map(job => {
    const time = new Date(job.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    const option = node('option', `${time} · ${job.targets.map(targetLabel).join('、')}`)
    option.value = job.id
    return option
  })
  // Keep a selected older task even if it falls out of the latest jobs list.
  if (selected && selected !== 'service' && !jobs.some(job => job.id === selected)) {
    options.push(logScope.selectedOptions[0])
  }
  element('log-jobs').replaceChildren(...options)
  logScope.value = selected
}

function diagnosticMessage(message = '', error = false) {
  const status = element('diagnostic-message')
  status.hidden = !message
  status.className = error ? 'job-error' : 'log-note'
  status.textContent = message
}

function displayLog() {
  const scope = logScope.value
  const developer = !!logData?.developer
  const pending = analyzing.has(scope) || logData?.analyzing
  developerMode.disabled = !logData || savingDeveloper
  if (!savingDeveloper && logData) developerMode.checked = developer
  element('log-folder').textContent = logData?.folder ? `诊断目录 · ${logData.folder}` : ''
  const failure = element('log-write-error')
  failure.hidden = !logData?.writeFailure
  failure.textContent = logData?.writeFailure ? `日志写入失败，${logData.writeFailure}` : ''
  element('log-hint').hidden = !developer || !!scope
  element('diagnostics').hidden = !developer || !scope || savingDeveloper
  const standalone = logData?.dshConnected === false
  analyzeLog.hidden = standalone
  element('developer-hint').textContent = standalone
    ? '当前为独立调试环境。开启后会记录后续抓取响应，可复制排障提示词到 DSH 新会话。在 DSH 内打开插件可直接分析。'
    : '开启后在本机完整记录后续抓取响应。点击「让 DSH 排障」时，日志原文会交给 DSH 默认模型分析。'
  analyzeLog.disabled = !!pending
  element('analysis-label').textContent = pending ? 'DSH 分析中…' : '让 DSH 排障'
  element('analysis-result').hidden = !logData?.analysis
  const analysis = element('analysis-text')
  const result = logData?.analysis || ''
  if (analysis.textContent !== result) analysis.textContent = result
  const log = rawLog
  const text = logData ? logData.text || '暂无日志' : '正在读取日志…'
  if (log.textContent !== text) {
    const follow = !logData || log.scrollTop + log.clientHeight >= log.scrollHeight - 8
    log.textContent = text
    if (follow) log.scrollTop = log.scrollHeight
    void updateLogContent()
  }
}

function cancelLogRead() {
  logRequest?.abort()
  logRequest = undefined
}

async function loadLog() {
  if (logRequest || savingDeveloper) return
  const request = new AbortController()
  logRequest = request
  const query = logScope.value ? `?jobId=${encodeURIComponent(logScope.value)}` : ''
  try {
    const data = await read<LogSnapshot>('/api/log' + query, request.signal)
    if (request.signal.aborted) return
    logData = data
    displayLog()
  } catch (error) {
    if (!request.signal.aborted) {
      if (!logData) {
        rawLog.textContent = '日志读取失败，请刷新。'
        void updateLogContent()
      }
      throw error
    }
  } finally {
    if (logRequest === request) logRequest = undefined
  }
}

function selectLog() {
  cancelLogRead()
  scopeVersion++
  logData = undefined
  diagnosticMessage()
  reportPrompt.value = ''
  element('manual-copy').hidden = true
  copyReport.disabled = false
  displayLog()
  return loadLog().catch(onError)
}

async function changeDeveloperMode() {
  if (savingDeveloper || !logData) return
  const enabled = developerMode.checked
  savingDeveloper = true
  cancelLogRead()
  displayLog()
  try {
    const response = await post('/api/developer', { enabled })
    const result = await response.json() as { enabled: boolean }
    developerMode.checked = result.enabled
  } catch (error) {
    developerMode.checked = !enabled
    onError(error)
  } finally {
    savingDeveloper = false
    selectLog()
  }
}

async function requestAnalysis() {
  const id = logScope.value
  if (!id || !logData?.developer || savingDeveloper || analyzing.has(id) || logData.analyzing) return
  analyzing.add(id)
  diagnosticMessage()
  displayLog()
  try {
    const response = await route(`/api/diagnostics/${encodeURIComponent(id)}/analyze`, {
      method: 'POST', signal: AbortSignal.timeout(180_000),
    })
    const { text } = await response.json() as { text: string }
    if (id === logScope.value && logData?.developer) {
      cancelLogRead()
      logData.analysis = text
      logData.analyzing = false
    }
  } catch (error) {
    if (id === logScope.value && logData?.developer) {
      const message = error.name === 'TimeoutError' ? '分析已超过 3 分钟，请稍后刷新查看结果。' : error.message
      diagnosticMessage(message, true)
    }
  } finally {
    analyzing.delete(id)
    if (id === logScope.value) displayLog()
  }
}

async function copyDiagnosticPrompt() {
  const id = logScope.value
  if (!id || !logData?.developer || savingDeveloper || copyReport.disabled) return
  const version = scopeVersion
  copyReport.disabled = true
  element('manual-copy').hidden = true
  diagnosticMessage('正在生成排障提示词…')
  try {
    const response = await post(`/api/diagnostics/${encodeURIComponent(id)}/report`)
    const { file, prompt } = await response.json() as { file: string; prompt: string }
    if (version !== scopeVersion || !logData?.developer || savingDeveloper) return
    try {
      await navigator.clipboard.writeText(prompt)
      if (version === scopeVersion) diagnosticMessage(`排障提示词已复制。报告保存在 ${file}`)
    } catch {
      if (version !== scopeVersion) return
      diagnosticMessage(`报告保存在 ${file}`)
      reportPrompt.value = prompt
      element('manual-copy').hidden = false
      reportPrompt.focus()
      reportPrompt.select()
    }
  } catch (error) {
    if (version === scopeVersion) diagnosticMessage(error.message, true)
  } finally {
    if (version === scopeVersion) copyReport.disabled = false
  }
}

logScope.addEventListener('change', selectLog)
developerMode.addEventListener('change', () => { void changeDeveloperMode() })
analyzeLog.addEventListener('click', () => { void requestAnalysis() })
copyReport.addEventListener('click', () => { void copyDiagnosticPrompt() })

function onError(error: unknown) {
  showNotice(error instanceof Error ? error.message : String(error), true)
}

for (const tab of document.querySelectorAll<HTMLButtonElement>('nav [data-view]')) {
  tab.addEventListener('click', () => {
    const previousView = view
    view = tab.dataset.view as View
    for (const other of document.querySelectorAll<HTMLButtonElement>('nav [data-view]')) {
      const selected = other === tab
      if (selected) other.setAttribute('aria-current', 'page')
      else other.removeAttribute('aria-current')
      element(`view-${other.dataset.view}`).hidden = !selected
    }
    if (!validSession) return
    if (view === 'archives') void listArchives().catch(onError)
    else if (previousView === 'archives') {
      archiveRequest?.abort()
      clearArchivePreview()
    }
    if (view === 'logs') selectLog()
  })
}

updateDateRange('all')
for (const button of rangeButtons) {
  button.addEventListener('click', () => updateDateRange(button.dataset.range))
}
fetchStart.addEventListener('input', () => updateDateRange())
fetchEnd.addEventListener('input', () => updateDateRange())
window.addEventListener('focus', () => {
  const selected = form.querySelector<HTMLButtonElement>('button[data-range][aria-pressed="true"]')
  updateDateRange(selected?.dataset.range)
})

function setExportDates(from: string, to: string) {
  form.querySelector<HTMLInputElement>('[name="outputFrom"]').value = from
  form.querySelector<HTMLInputElement>('[name="outputTo"]').value = to
}
copyFetchRange.addEventListener('click', () => setExportDates(fetchStart.value, fetchEnd.value))
element('clear-export-range').addEventListener('click', () => setExportDates('', ''))

form.addEventListener('submit', event => {
  event.preventDefault()
  void run(createJob, async () => {
    await post('/api/jobs', taskConfig())
    jobFilter.value = 'all'
    showNotice('备份任务已创建')
    await refreshState()
    if (window.matchMedia('(max-width: 759px)').matches) showJobs()
  })
})
function updateFormOptions() {
  element<HTMLFieldSetElement>('fetch-settings').disabled = offline.checked
  element('fetch-settings').hidden = offline.checked
  copyFetchRange.hidden = offline.checked
  verifyDaily.disabled = offline.checked || onlyRetry.checked
  element('daily-option').hidden = verifyDaily.disabled
  element('split-count-field').hidden = new FormData(form).get('split') !== 'count'
}
form.addEventListener('change', updateFormOptions)

login.addEventListener('click', () => {
  void run(login, async () => {
    await post('/api/login')
    await refreshState()
  })
})
checkLogin.addEventListener('click', () => {
  void run(checkLogin, async () => {
    let auth: Auth
    try {
      const response = await post('/api/login/check')
      auth = await response.json() as Auth
    } catch (error) {
      const reason = error instanceof Error && !(error instanceof TypeError) ? error.message : '请稍后重试。'
      showLoginCheckResult(`登录检查失败。${reason}`)
      return
    }
    updateAuth(auth, false)
    showLoginCheckResult(loginCheckMessage(auth))
    void refreshState().catch(onError)
  })
})
element<HTMLButtonElement>('close-login-check').addEventListener('click', () => loginCheckDialog.close())
loginCheckDialog.addEventListener('close', () => (checkLogin.hidden ? login : checkLogin).focus())
logout.addEventListener('click', () => {
  void run(logout, async () => {
    await post('/api/logout')
    await refreshState()
  })
})
archiveSelect.addEventListener('change', () => { offset = shownTotal = 0; void loadPosts().catch(onError) })
previousPosts.addEventListener('click', () => { offset = Math.max(0, offset - pageSize); void loadPosts().catch(onError) })
nextPosts.addEventListener('click', () => { offset += pageSize; void loadPosts().catch(onError) })
element<HTMLFormElement>('archive-page-form').addEventListener('submit', event => {
  event.preventDefault()
  if (archivePage.disabled) return
  const requested = archivePage.valueAsNumber
  if (!Number.isInteger(requested)) {
    archivePage.value = String(Math.floor(offset / pageSize) + 1)
    return
  }
  const page = Math.min(Math.max(1, requested), Math.ceil(shownTotal / pageSize))
  offset = (page - 1) * pageSize
  void loadPosts().catch(onError)
})
const refreshLog = element<HTMLButtonElement>('refresh-log')
refreshLog.addEventListener('click', () => { void run(refreshLog, loadLog) })

if (validSession) {
  void refreshState().catch(onError)
  const timer = window.setInterval(() => {
    void refreshState().catch(onError)
    if (view === 'logs') void loadLog().catch(onError)
  }, 2500)
  window.addEventListener('pagehide', () => window.clearInterval(timer), { once: true })
} else {
  showNotice('请从 DSH 打开稳部落工作台。', true)
  login.disabled = createJob.disabled = refreshLog.disabled = true
}
