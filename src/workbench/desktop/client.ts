type Status = { state: string; url?: string; message?: string }
type React = {
  createElement(element: string, attributes: Record<string, unknown>, ...children: unknown[]): unknown
  useState<T>(initial: T): [T, (value: T) => void]
  useRef<T>(initial: T): { current: T }
  useEffect(effect: () => (() => void) | void, dependencies: readonly unknown[]): void
}
type Context = {
  effect(setup: () => () => void): void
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
            guide: [{ id: tab, order: 35, title: () => title, description: () => '备份微博并生成 HTML 电子书' }],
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
            const [status, setStatus] = useState<Status>({ state: 'starting' })
            const [error, setError] = useState('')
            const [pending, setPending] = useState(false)
            const frame = useRef<HTMLIFrameElement | null>(null)
            const url = localWorkbench(status.url)
            const origin = url?.origin
            useEffect(() => {
              const abort = new AbortController()
              let polling = false
              async function refresh() {
                if (polling) return
                polling = true
                try {
                  const response = await control('status', AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]))
                  if (!abort.signal.aborted) { setStatus(response); setError('') }
                } catch (reason) {
                  if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : '无法读取工作台状态')
                } finally { polling = false }
              }
              const timer = window.setInterval(refresh, 1500)
              void refresh()
              return () => { window.clearInterval(timer); abort.abort() }
            }, [])

            useEffect(() => {
              if (!origin) return
              const abort = new AbortController()
              async function save(event: MessageEvent) {
                if (event.origin !== origin || event.source !== frame.current?.contentWindow) return
                const request = event.data
                if (request?.type !== 'stablog:save' || typeof request.id !== 'string' || !idPattern.test(request.id)
                    || typeof request.requestId !== 'string' || !idPattern.test(request.requestId)) return
                const jobId = request.jobId
                if (typeof jobId !== 'string' || !idPattern.test(jobId)) return
                const path = '/stablog/artifacts/' + jobId + '/' + request.id
                const download = new URL(path, window.location.href)
                let filename = typeof request.filename === 'string' ? request.filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 200) : ''
                if (!filename) filename = '稳部落电子书.zip'
                let result
                try {
                  result = await context.fileActions.save({
                    url: download.href,
                    name: filename,
                    async read(signal) {
                      const response = await fetch(download, { signal: AbortSignal.any([signal, abort.signal]), credentials: 'same-origin' })
                      if (!response.ok) throw new Error('无法读取导出文件')
                      return response.blob()
                    },
                  }, context.fileActions.canSaveAs ? 'saveAs' : 'download')
                } catch {
                  result = { status: 'error', message: '保存失败，可以重试' }
                }
                if (!abort.signal.aborted) {
                  frame.current?.contentWindow?.postMessage({ ...result, type: 'stablog:save-result', requestId: request.requestId }, origin)
                }
              }
              window.addEventListener('message', save)
              return () => { window.removeEventListener('message', save); abort.abort() }
            }, [origin])

            async function change(action: 'start' | 'stop') {
              if (pending) return
              setPending(true)
              try { setStatus(await control(action, AbortSignal.timeout(25000))); setError('') }
              catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败') }
              finally { setPending(false) }
            }

            if (!url || status.state !== 'running') {
              const busy = pending || ['starting', 'stopping'].includes(status.state)
              return h('section', { style: { padding: '1rem' } },
                h('h2', null, title),
                h('p', { role: 'status' }, error || status.message || (busy ? '正在连接本机服务…' : '本机服务已停止')),
                h('button', { type: 'button', disabled: busy, onClick: () => void change('start') }, '启动稳部落'),
              )
            }
            return h('div', { style: { display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: '24rem' } },
              h('button', { type: 'button', disabled: pending, style: { alignSelf: 'flex-end' }, onClick: () => void change('stop') }, '停止服务'),
              h('iframe', {
                ref: frame, src: url.href, title, sandbox: 'allow-scripts allow-forms allow-same-origin',
                referrerPolicy: 'no-referrer', style: { width: '100%', flex: '1 1 auto', border: 0 },
              }),
            )
          }
        },
      }
    },
  })
})()
