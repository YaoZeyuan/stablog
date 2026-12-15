type Status = { state: 'stopped' | 'starting' | 'running' | 'stopping' | 'failed'; url?: string; message?: string }
type ServiceAction = 'start' | 'stop'
type React = {
  createElement(element: string, attributes: Record<string, unknown>, ...children: unknown[]): unknown
  useState<T>(initial: T): [T, (value: T) => void]
  useRef<T>(initial: T): { current: T }
  useEffect(effect: () => (() => void) | void, dependencies: readonly unknown[]): void
}
type Context = {
  effect(setup: () => () => void): void
  get?(name: 'pluginNavigation'): { openBundle(name: string): void } | undefined
  slots: {
    inject(slot: string, register: () => () => void): void
    register(options: { name: string; id?: string; key?: string }, component: (props: { wide: boolean }) => unknown): () => void
  }
  sidebarRightTabs: { register(tab: object): () => void }
  sidebarRight: { openTab(kind: string): void }
  fileActions: {
    canSaveAs: boolean
    save(source: { url: string; name: string; read(signal: AbortSignal): Promise<Blob> }, mode: 'saveAs' | 'download'):
      Promise<{ status: string }>
  }
}
type Loader = {
  load(module: { id: string; factory(require: (name: string) => unknown): { inject: string[]; apply(context: Context): void } }): void
}

// DSH evaluates client bundles as classic scripts in a shared browser realm.
;(() => {
  const tab = 'stablog-workbench'
  const title = '稳部落'
  const idPattern = /^[a-zA-Z0-9_-]{1,100}$/
  const sidebarCss = `
  div:has(> [data-slot="sidebar.footer.action"] .stablog-sidebar-entry[data-wide]){flex-wrap:wrap}
  .stablog-sidebar-entry{box-sizing:border-box;min-width:0;padding-block:4px}
  .stablog-sidebar-entry[data-wide]{flex:0 0 100%;width:100%;padding-inline:calc(var(--dsh-sidebar-paint-inset,10px) + 1px)}
  .stablog-sidebar-button{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:100%;min-height:30px;padding:3px 7px;border-radius:var(--dsw-radius-md,8px);background:light-dark(#f7ede5,#3d2d24);border:1px solid light-dark(#d2b39d,#896a57);color:light-dark(#713e26,#f0ccb4);font:inherit;font-weight:600;line-height:1.2;white-space:nowrap;cursor:pointer}
  .stablog-sidebar-entry[data-wide] .stablog-sidebar-button{min-height:38px}
  .stablog-sidebar-button:hover{background:light-dark(#f1e0d3,#50392d)}
  .stablog-sidebar-button:focus-visible{outline:2px solid currentColor;outline-offset:2px}
  .stablog-sidebar-error{margin:4px 0 0;font-size:12px;text-align:center;color:var(--dsw-alias-label-secondary,inherit)}
  `
  const workbenchCss = `
  .stablog-workbench{display:flex;flex-direction:column;width:100%;height:100%;min-height:24rem;color-scheme:light dark;container-type:inline-size;background:light-dark(#f5f6f2,#141b19);color:light-dark(#1b3029,#ebf3ee)}
  .stablog-service{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:0 14px;box-sizing:border-box;width:100%;padding:6px clamp(12px,2.7cqw,32px);border-bottom:1px solid light-dark(#dfe5df,#32433b);background:light-dark(#fff,#1c2622);font-size:13px}
  .stablog-service-heading{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px;line-height:1.45}
  .stablog-service-heading strong{font-weight:650}
  .stablog-service-status,.stablog-service-description{font-size:12px;color:light-dark(#54665f,#acbbb3)}
  .stablog-service-description{grid-column:2;grid-row:1;margin:0;overflow-wrap:anywhere}
  .stablog-service-error{color:light-dark(#a54230,#ffb6a7)}
  .stablog-service-switch{grid-column:3;grid-row:1;display:grid;place-items:center;min-width:40px;min-height:32px;padding:0;border:0;border-radius:8px;background:transparent;cursor:pointer}
  @container (max-width:520px){.stablog-service-description{grid-row:2;grid-column:1/-1;padding-bottom:3px}}
  .stablog-service-switch:focus-visible{outline:2px solid light-dark(#186a52,#8ed6b8);outline-offset:1px}
  .stablog-service-switch:disabled{cursor:default;opacity:.65}
  .stablog-service-track{position:relative;width:34px;height:20px;border-radius:12px;background:light-dark(#697d73,#596b62)}
  .stablog-service-track::after{content:'';position:absolute;inset:3px auto auto 3px;width:14px;height:14px;border-radius:50%;background:#fff}
  .stablog-service-switch[aria-checked="true"] .stablog-service-track{background:light-dark(#186a52,#257656)}
  .stablog-service-switch[aria-checked="true"] .stablog-service-track::after{transform:translateX(14px)}
  `
  const serviceStates: Record<Status['state'], string> = {
    stopped: '已停止', starting: '正在启动', running: '运行中', stopping: '正在停止', failed: '启动或运行失败',
  }

  function localWorkbench(input?: string) {
    if (typeof input !== 'string') return
    try {
      const url = new URL(input)
      if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.pathname === '/'
          && !url.search && !url.username && !url.password && /^#[a-f0-9]{64}$/.test(url.hash)) {
        return url
      }
    } catch { /* The service hasn't provided a valid workbench link yet. */ }
  }

  function exportUrl(request: Record<string, unknown>) {
    if (request.type === 'stablog:save') {
      const { jobId, id } = request
      if (typeof jobId !== 'string' || !idPattern.test(jobId) || typeof id !== 'string' || !idPattern.test(id)) return
      return new URL(`/stablog/artifacts/${jobId}/${id}`, window.location.href)
    }
    if (request.type !== 'stablog:save-json' || typeof request.uid !== 'string' || !/^\d{1,25}$/.test(request.uid)) return
    const url = new URL(`/stablog/archives/${request.uid}/export`, window.location.href)
    for (const key of ['from', 'to']) {
      const value = request[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || (value && !/^\d{4}-\d{2}-\d{2}$/.test(value))) return
      url.searchParams.set(key, value)
    }
    return url
  }

  function saveName(input: unknown, extension: string, fallback: string) {
    const name = typeof input === 'string' ? input.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') : ''
    const stem = name.toLowerCase().endsWith(extension) ? name.slice(0, -extension.length) : ''
    return stem ? stem.slice(0, 200 - extension.length) + extension : fallback
  }

  type Progress = (stage: 'choosing' | 'preparing' | 'writing' | 'saving', processed?: number, total?: number) => void
  type JsonExport = { progress: Progress; total?: number }

  // 必须在用户手势有效时选择文件，不能先等待导出接口返回。
  async function chooseFile(filename: string, progress?: Progress) {
    const host = window as Window & { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle> }
    if (!host.showSaveFilePicker || !navigator.userActivation?.isActive) return
    progress?.('choosing')
    try {
      return await host.showSaveFilePicker({ suggestedName: filename })
    } catch (error) {
      // 某些宿主暴露了该 API，但禁止在当前窗口中打开。
      if (error.name === 'SecurityError' || error.name === 'NotAllowedError') return
      throw error
    }
  }

  function trackRecords(response: Response, signal: AbortSignal, json: JsonExport) {
    const count = Number(response.headers.get('x-stablog-record-count') || NaN)
    const hasCount = Number.isSafeInteger(count) && count >= 0
    const total = hasCount ? count : json.total
    const footer = ']}}}\n'
    let processed = 0
    let header = true
    let lineStart = true
    let footerLength = 0
    json.progress('writing', 0, total)
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        // exportArchive 首行是档案信息，末行以 ] 开头。只扫描 LF，保留跨块的行首与结尾状态。
        for (let offset = 0; offset < chunk.length;) {
          if (footerLength || (lineStart && chunk[offset] === footer.charCodeAt(0))) {
            for (; offset < chunk.length; offset++, footerLength++) {
              if (hasCount && chunk[offset] !== footer.charCodeAt(footerLength)) throw new Error('JSON 档案结尾有误')
            }
            break
          }
          const lf = chunk.indexOf(10, offset)
          lineStart = lf >= 0
          if (!lineStart) break
          if (!header) {
            processed++
            if (processed % 1000 === 0) json.progress('writing', processed, total)
          }
          header = false
          offset = lf + 1
        }
        controller.enqueue(chunk)
      },
      flush() {
        // 仅校验带快照条数的响应。旧宿主只提供导出前的估算值。
        if (hasCount && (processed !== count || footerLength !== footer.length)) throw new Error('JSON 档案不完整')
        if (processed % 1000) json.progress('writing', processed, total)
      },
    }), { signal })
    return { stream, saving: () => json.progress('saving', processed, total) }
  }

  async function saveExport(actions: Context['fileActions'], url: URL, filename: string, tryPicker: boolean,
    transfer: AbortController, signal: AbortSignal, json?: JsonExport) {
    const file = tryPicker ? await chooseFile(filename, json?.progress) : undefined
    signal.throwIfAborted()
    json?.progress('preparing')
    // JSON 兼容路径也只请求一次，沿用本次快照的文件名和响应体。
    const response = file || json ? await fetch(url, { signal, credentials: 'same-origin' }) : undefined
    signal.throwIfAborted()
    if (response && (!response.ok || !response.body)) throw new Error('无法读取导出文件')
    if (file) {
      try {
        const writable = await file.createWritable()
        const body = json ? trackRecords(response, signal, json).stream : response.body
        await body.pipeTo(writable, { signal })
      } finally {
        if (!response.body.locked) await response.body.cancel().catch(() => {})
      }
      return { status: 'saved' }
    }
    const encoded = response?.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
    return actions.save({
      url: url.href,
      name: encoded ? saveName(decodeURIComponent(encoded), '.json', filename) : filename,
      async read(hostSignal) {
        hostSignal.throwIfAborted()
        signal.throwIfAborted()
        if (response) {
          hostSignal.addEventListener('abort', () => transfer.abort(), { once: true, signal })
          const tracked = trackRecords(response, signal, json)
          const blob = await new Response(tracked.stream, { headers: response.headers }).blob()
          signal.throwIfAborted()
          tracked.saving()
          return blob
        }
        const artifact = await fetch(url, { signal: AbortSignal.any([hostSignal, signal]), credentials: 'same-origin' })
        if (!artifact.ok) throw new Error('无法读取导出文件')
        return artifact.blob()
      },
    }, actions.canSaveAs ? 'saveAs' : 'download')
  }

  async function control(action: string, signal: AbortSignal): Promise<Status> {
    const response = await fetch('/stablog/' + action, {
      credentials: 'same-origin', cache: 'no-store', signal,
      ...(action === 'status' ? {} : { method: 'POST', headers: { 'x-stablog-control': '1' } }),
    })
    const body = await response.json()
    if (!response.ok) throw new Error(body.error || '稳部落暂不可用')
    return body
  }

  const loader = (window as Window & { __ModuleLoader__?: Loader }).__ModuleLoader__
  if (!loader) throw new Error('请在 DSH 中打开稳部落')
  loader.load({
    id: 'stablog-desktop',
    factory(require) {
      const { createElement: h, useEffect, useState, useRef } = require('react') as React
      return {
        inject: ['slots', 'sidebarRight', 'sidebarRightTabs', 'fileActions'],
        apply(context) {
          context.effect(() => context.sidebarRightTabs.register({
            id: tab, kind: tab, title: () => title,
            guide: [{ id: tab, order: 35, title: () => title, description: () => '备份微博，导出 PDF 或 HTML 电子书' }],
          }))
          context.slots.inject('sidebar.right.pane.tab', () => context.slots.register({
            name: 'sidebar.right.pane.tab', key: tab,
          }, Workbench))
          context.slots.inject('sidebar.footer.action', () => context.slots.register({
            name: 'sidebar.footer.action', id: tab,
          }, SidebarEntry))

          function SidebarEntry({ wide }: { wide: boolean }) {
            const [error, setError] = useState('')
            return h('div', { className: 'stablog-sidebar-entry', 'data-wide': wide ? '' : undefined },
              h('style', null, sidebarCss),
              h('button', {
                type: 'button', className: 'stablog-sidebar-button', title: error || title, 'aria-label': title,
                onClick() {
                  try { context.sidebarRight.openTab(tab); setError('') }
                  catch { setError('请先打开一个 DSH 会话') }
                },
              }, wide ? title : '稳'),
              error && wide ? h('p', { className: 'stablog-sidebar-error', role: 'status' }, error) : null,
            )
          }

          function Workbench() {
            const [status, setStatus] = useState<Status | undefined>(undefined)
            const [connectionError, setConnectionError] = useState('')
            const [actionError, setActionError] = useState('')
            const [action, setAction] = useState<ServiceAction | undefined>(undefined)
            const inFlight = useRef(false)
            const generation = useRef(0)
            const frame = useRef<HTMLIFrameElement | null>(null)
            const url = status?.state === 'running' ? localWorkbench(status.url) : undefined
            const origin = url?.origin
            useEffect(() => {
              const abort = new AbortController()
              let polling = false
              async function refresh() {
                if (polling || inFlight.current || abort.signal.aborted) return
                polling = true
                const revision = generation.current
                try {
                  const response = await control('status', AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]))
                  if (abort.signal.aborted || revision !== generation.current) return
                  setStatus(response)
                  setConnectionError('')
                } catch (reason) {
                  if (!abort.signal.aborted && revision === generation.current) {
                    setConnectionError(reason instanceof Error ? reason.message : '无法读取工作台状态')
                  }
                } finally { polling = false }
              }
              const timer = window.setInterval(refresh, 1500)
              void refresh()
              return () => { window.clearInterval(timer); abort.abort() }
            }, [])

            useEffect(() => {
              if (!origin) return
              const abort = new AbortController()
              const transfers = new Map<string, { source: Window; controller: AbortController }>()
              async function handleWorkbenchMessage(event: MessageEvent) {
                if (!event.source || event.origin !== origin || event.source !== frame.current?.contentWindow) return
                const request = event.data
                if (request?.type === 'stablog:open-plugin') {
                  if (!event.isTrusted || !navigator.userActivation?.isActive) return
                  // 插件管理器可能未启用。仅打开本插件详情，安装由用户在 DSH 中确认。
                  try {
                    const navigation = context.get?.('pluginNavigation')
                    if (navigation) {
                      navigation.openBundle('dsh-plugin-stablog')
                      return
                    }
                  } catch {
                    // 管理权限不足时保留工作台里的手动更新入口。
                  }
                  event.source.postMessage({ type: 'stablog:plugin-unavailable' }, origin)
                  return
                }
                if (request?.type === 'stablog:open-link') {
                  if (!event.isTrusted || !navigator.userActivation?.isActive ||
                      typeof request.url !== 'string' || !/^https?:\/\//i.test(request.url)) return
                  const link = URL.parse(request.url)
                  if (!link || link.username || link.password) return
                  // DSH Desktop forwards new HTTP(S) windows to the system browser.
                  window.open(link.href, '_blank', 'noopener,noreferrer')
                  return
                }
                if (typeof request?.requestId !== 'string' || !idPattern.test(request.requestId)) return
                const { requestId } = request
                const source = event.source
                const active = transfers.get(requestId)
                if (request.type === 'stablog:cancel-save') {
                  if (active?.source === source) active.controller.abort()
                  return
                }
                if (active) return
                const download = exportUrl(request)
                if (!download) return
                const json = request.type === 'stablog:save-json'
                const format = /^\d+-\d+-(pdf|md)$/.exec(request.id)?.[1]
                const extension = json ? '.json' : format ? '.' + format : '.zip'
                const filename = saveName(request.filename, extension, json ? `稳部落-${request.uid}.json` : '稳部落电子书' + extension)
                const transfer = new AbortController()
                const signal = AbortSignal.any([transfer.signal, abort.signal])
                const progress: Progress = (stage, processed, total) => {
                  if (signal.aborted || source !== frame.current?.contentWindow) return
                  source.postMessage({ type: 'stablog:save-progress', requestId, stage,
                    ...(processed === undefined ? {} : { processed }), ...(total === undefined ? {} : { total }),
                  }, origin)
                }
                if (json) transfers.set(requestId, { source, controller: transfer })
                let result
                try {
                  const picker = event.isTrusted && (json || (request.id === 'all' || format === 'pdf') && context.fileActions.canSaveAs)
                  const total = Number.isSafeInteger(request.total) && request.total >= 0 ? request.total : undefined
                  const { status } = await saveExport(context.fileActions, download, filename, picker, transfer, signal, json ? { progress, total } : undefined)
                  result = { status: signal.aborted ? 'cancelled' : status }
                } catch (error) {
                  result = signal.aborted || error?.name === 'AbortError' ? { status: 'cancelled' } : { status: 'error', message: '保存失败，可以重试' }
                } finally {
                  // 用户取消另存为时，及时释放服务端持有的临时档案。
                  if (json) transfers.delete(requestId)
                  transfer.abort()
                }
                if (!abort.signal.aborted && source === frame.current?.contentWindow) {
                  source.postMessage({ ...result, type: 'stablog:save-result', requestId }, origin)
                }
              }
              window.addEventListener('message', handleWorkbenchMessage)
              return () => { window.removeEventListener('message', handleWorkbenchMessage); abort.abort() }
            }, [origin])

            async function change(next: ServiceAction) {
              if (inFlight.current) return
              inFlight.current = true
              generation.current++
              setAction(next)
              setActionError('')
              try {
                // 启动服务最多等 60 秒，再给宿主 5 秒返回结果。
                setStatus(await control(next, AbortSignal.timeout(next === 'start' ? 65_000 : 25_000)))
                setConnectionError('')
              } catch (reason) {
                setActionError(reason instanceof Error ? reason.message : '操作失败')
              } finally {
                inFlight.current = false
                setAction(undefined)
              }
            }

            const state = action === 'start' ? 'starting' : action === 'stop' ? 'stopping' : status?.state
            const busy = state === 'starting' || state === 'stopping'
            const checked = status?.state === 'running' || status?.state === 'stopping'
            const canToggle = Boolean(status) && !busy && !connectionError
            const statusText = connectionError ? '状态暂不可读' : state ? serviceStates[state] : '正在连接'
            const error = actionError || connectionError || status?.message
            return h('div', { className: 'stablog-workbench' },
              h('style', null, workbenchCss),
              h('section', { className: 'stablog-service', 'aria-label': '本机备份服务' },
                h('div', { className: 'stablog-service-heading' },
                  h('strong', null, '本机备份服务'),
                  h('span', { className: 'stablog-service-status', role: 'status' }, statusText),
                ),
                h('button', {
                  type: 'button', role: 'switch', 'aria-label': '本机备份服务', 'aria-checked': checked,
                  className: 'stablog-service-switch', disabled: !canToggle,
                  onClick: () => { if (canToggle) void change(checked ? 'stop' : 'start') },
                }, h('span', { className: 'stablog-service-track', 'aria-hidden': 'true' })),
                error
                  ? h('p', { className: 'stablog-service-description stablog-service-error', role: 'alert' }, error)
                  : h('p', { className: 'stablog-service-description' },
                    checked ? '关闭会暂停运行中和排队中的任务。重新开启后，点击「继续」恢复指定任务。' : '开启后可查看本地档案。已暂停的任务需要手动继续。'),
              ),
              url ? h('iframe', {
                ref: frame, src: url.href, title, sandbox: 'allow-scripts allow-forms allow-same-origin',
                allow: "clipboard-write 'src'",
                referrerPolicy: 'no-referrer', style: { width: '100%', flex: '1 1 auto', border: 0 },
              }) : null,
            )
          }
        },
      }
    },
  })
})()
