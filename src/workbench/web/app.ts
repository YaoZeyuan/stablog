type View = 'jobs' | 'archives' | 'logs'
type Auth = { state: string; uid?: string; message?: string }
type Artifact = { id: string; filename: string }
type Target = { uid: string; screenName?: string; stage: string; nextPage: number; endPage: number | null; pagesCommitted: number }
type Job = {
  id: string
  status: string
  phase: 'fetch' | 'html'
  error?: string
  targets: Target[]
  artifacts: Artifact[]
}
type State = { auth: Auth; jobs: Job[] }
type ArchiveUser = { id?: string | number; idstr?: string; uid?: string; screen_name?: string }
type ArchivePage = { html: string; total: number }

const authLabels: Record<string, string> = {
  unknown: '正在读取登录状态',
  checking: '正在校验登录',
  authenticated: '微博已登录',
  login_required: '请登录微博',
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
  needs_rescan: '待重查页码',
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
  const info = element<HTMLSpanElement>('auth-state')
  info.dataset.state = auth.state
  info.textContent = auth.uid ? `${authLabels[auth.state] ?? auth.state} · ${auth.uid}` : authLabels[auth.state] ?? auth.state
  login.hidden = auth.state === 'authenticated'
  login.disabled = auth.state === 'logging_in' || auth.state === 'checking'
  login.textContent = auth.state === 'logging_in' ? '等待登录' : '登录微博'
  checkLogin.hidden = !['unavailable', 'authenticated'].includes(auth.state)
  logout.hidden = auth.state !== 'authenticated'

  const message = auth.message || ''
  if (notify && message && message !== previousAuthMessage) {
    showNotice(message, auth.state === 'unavailable')
  }
  previousAuthMessage = message
}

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

function jobProgress(target: Target) {
  const item = node('li')
  const label = targetLabel(target)
  const details = [label, `已处理 ${target.pagesCommitted} 页`]
  if (target.stage === 'retry') details.push('补抓中')
  if (target.stage === 'complete') details.push('抓取阶段完成')
  if (target.stage === 'fetch') details.push(`下次处理第 ${target.nextPage}${target.endPage === null ? '' : ` / ${target.endPage}`} 页`)
  item.append(node('span', details.join(' · ')))
  if (target.stage === 'fetch' && target.endPage && target.nextPage > 0) {
    const progress = node('progress')
    progress.setAttribute('aria-label', `${label} 的抓取位置`)
    progress.max = target.endPage
    progress.value = Math.min(target.endPage, target.nextPage - 1)
    item.append(progress)
  }
  return item
}

function jobItem(job: Job) {
  const item = node('article', undefined, 'job')
  const title = node('div', undefined, 'job-title')
  const labels = job.targets.map(targetLabel)
  const phase = job.status === 'running' ? (job.phase === 'html' ? ' · 正在生成 HTML' : ' · 正在抓取') : ''
  title.append(node('h3', labels.join('、') || '微博备份'), node('span', (statusLabels[job.status] ?? job.status) + phase, 'job-status'))
  item.append(title)
  if (job.targets.length) {
    const progressList = node('ul', undefined, 'job-targets')
    progressList.append(...job.targets.map(jobProgress))
    item.append(progressList)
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
    actions.append(action(job.status === 'needs_rescan' ? '重新扫描' : '继续', async () => {
      await post(`/api/jobs/${encodeURIComponent(job.id)}/resume`)
      await refreshState()
    }))
  }
  for (const artifact of job.artifacts) {
    actions.append(action(`保存 ${artifact.filename}`, async () => {
      await saveArchive(artifact, job.id)
    }))
  }
  if (actions.childElementCount) item.append(actions)
  return item
}

async function refreshState() {
  if (statePending) return
  statePending = true
  try {
    const state = await read<State>('/api/state')
    updateAuth(state.auth)
    const jobs = JSON.stringify(state.jobs)
    if (jobs !== lastJobs) {
      lastJobs = jobs
      element('job-count').textContent = state.jobs.length ? `共 ${state.jobs.length} 项` : ''
      element('job-list').replaceChildren(...(state.jobs.length ? state.jobs.map(jobItem) : [node('p', '暂无备份任务', 'empty')]))
    }
  } finally {
    statePending = false
  }
}

function dateMs(value: string, end = false) {
  if (!value) return undefined
  const ms = new Date(value + (end ? 'T23:59:59.999' : 'T00:00:00')).getTime()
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
  const fetchStartAtPageNo = Number(get('fromPage') || 1)
  const fetchEndAtPageNo = get('toPage') ? Number(get('toPage')) : undefined
  const outputStartAtMs = dateMs(get('outputFrom'))
  const outputEndAtMs = dateMs(get('outputTo'), true)
  if (fetchEndAtPageNo !== undefined && fetchEndAtPageNo < fetchStartAtPageNo) throw new Error('结束页必须大于等于起始页')
  if (outputEndAtMs !== undefined && outputStartAtMs !== undefined && outputEndAtMs < outputStartAtMs) {
    throw new Error('结束日期必须大于等于起始日期')
  }
  return {
    configList: targets.map(uid => ({ uid })),
    fetchStartAtPageNo,
    fetchEndAtPageNo,
    outputStartAtMs,
    outputEndAtMs,
    imageQuilty: get('images'),
    postAtOrderBy: get('order'),
    volumeSplitBy: get('split'),
    volumeSplitCount: Number(get('splitCount')),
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

async function loadLog() {
  const { text } = await read<{ text: string }>('/api/log')
  element('log').textContent = text || '暂无日志'
}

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
    if (view === 'logs') void loadLog().catch(onError)
  })
}

form.addEventListener('submit', event => {
  event.preventDefault()
  void run(createJob, async () => {
    await post('/api/jobs', taskConfig())
    showNotice('备份任务已创建')
    await refreshState()
  })
})
form.addEventListener('change', () => {
  const values = new FormData(form)
  element<HTMLFieldSetElement>('fetch-settings').disabled = values.has('offline')
  element('split-count-field').hidden = values.get('split') !== 'count'
})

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
