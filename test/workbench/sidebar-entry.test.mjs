import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Script, createContext } from 'node:vm'

test('DSH can load the desktop bundle as a classic script and open the footer entry', async () => {
  const bundle = await readFile(new URL('../../dist/workbench/desktop/client.js', import.meta.url), 'utf8')
  const clients = []
  const browser = createContext({ window: { __ModuleLoader__: { load(client) { clients.push(client) } } } })
  const script = new Script(bundle)
  script.runInContext(browser)
  script.runInContext(browser)
  assert.deepEqual(clients.map(client => client.id), ['stablog-desktop', 'stablog-desktop'])

  const slots = new Map()
  const opened = []
  const plugin = clients[0].factory(name => {
    assert.equal(name, 'react')
    return {
      createElement: (tag, props, ...children) => ({ tag, props, children }),
      useState: initial => [initial, () => {}],
    }
  })
  plugin.apply({
    effect: setup => setup(),
    sidebarRightTabs: { register() {} },
    sidebarRight: { openTab(tab) { opened.push(tab) } },
    slots: {
      inject: (_slot, register) => register(),
      register({ name }, render) { slots.set(name, render) },
    },
  })

  const renderEntry = slots.get('sidebar.footer.action')
  const wide = renderEntry({ wide: true })
  const [style, button] = wide.children
  assert.equal(wide.props['data-wide'], '')
  assert.match(style.children[0], /flex:0 0 100%/)
  assert.equal(button.props['aria-label'], '稳部落')
  assert.equal(button.children[0], '稳部落')
  button.props.onClick()
  assert.deepEqual(opened, ['stablog-workbench'])

  const compact = renderEntry({ wide: false })
  assert.equal(compact.props['data-wide'], undefined)
  assert.equal(compact.children[1].children[0], '稳')
})

test('DSH only opens HTTP links from the active workbench frame with a user gesture', async () => {
  const bundle = await readFile(new URL('../../dist/workbench/desktop/client.js', import.meta.url), 'utf8')
  const origin = 'http://127.0.0.1:6135'
  const status = { state: 'running', url: origin + '/#' + 'a'.repeat(64) }
  const source = {}
  const opened = []
  let client, render, mount, listener
  const browser = createContext({
    URL, AbortController, navigator: { userActivation: { isActive: true } },
    window: {
      __ModuleLoader__: { load(value) { client = value } },
      addEventListener(name, callback) { if (name === 'message') listener = callback },
      removeEventListener(name, callback) { if (name === 'message' && listener === callback) listener = undefined },
      open(...args) { opened.push(args) },
    },
  })
  new Script(bundle).runInContext(browser)
  let first = true
  client.factory(() => ({
    createElement(tag, props) {
      if (tag !== 'iframe') return
      assert.equal(props.sandbox, 'allow-scripts allow-forms allow-same-origin')
      assert.equal(props.allow, "clipboard-write 'src'")
      props.ref.current = { contentWindow: source }
    },
    useState(value) {
      const current = first ? status : value
      first = false
      return [current, () => {}]
    },
    useRef: current => ({ current }),
    useEffect(effect, dependencies) { if (dependencies.length) mount = effect },
  })).apply({
    effect: setup => setup(),
    sidebarRightTabs: { register() {} },
    slots: {
      inject: (_slot, register) => register(),
      register({ name }, component) { if (name === 'sidebar.right.pane.tab') render = component },
    },
  })
  render()
  const cleanup = mount()
  const url = 'https://weibo.com/123/XYZ'
  const message = (href, overrides = {}) => listener({
    isTrusted: true, origin, source, data: { type: 'stablog:open-link', url: href }, ...overrides,
  })
  for (const link of ['javascript:alert(1)', 'file:///tmp', 'https://user:pass@host', '/relative', null, 'http://']) await message(link)
  await message(url, { origin: 'http://127.0.0.1:6136' })
  await message(url, { source: {} })
  await message(url, { isTrusted: false })
  browser.navigator.userActivation.isActive = false
  await message(url)
  assert.deepEqual(opened, [])
  browser.navigator.userActivation.isActive = true
  await message(url)
  assert.deepEqual(opened, [[url, '_blank', 'noopener,noreferrer']])
  cleanup()
  assert.equal(listener, undefined)
})

test('the local backup service switch stops and restarts in the same workbench tab', async t => {
  const bundle = await readFile(new URL('../../dist/workbench/desktop/client.js', import.meta.url), 'utf8')
  const actions = []
  const session = 'a'.repeat(64)
  const running = { state: 'running', url: `http://127.0.0.1:6135/#${session}` }
  const restarted = { state: 'running', url: `http://127.0.0.1:7286/#${session}` }
  let load
  let poll
  let oldStatus
  const browser = createContext({
    URL, AbortController, AbortSignal,
    async fetch(url) {
      const operation = url.split('/').at(-1)
      actions.push(operation)
      const status = operation === 'status' ? await (oldStatus ?? running)
        : operation === 'stop' ? { state: 'stopped' } : restarted
      return { ok: true, json: async () => status }
    },
    window: {
      __ModuleLoader__: { load(client) { load = client } },
      setInterval(callback) { poll = callback },
      clearInterval() {},
    },
  })
  new Script(bundle).runInContext(browser)

  let mountStatus
  let workbench
  let stateIndex = 0
  let refIndex = 0
  const state = []
  const refs = []
  const plugin = load.factory(() => ({
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState(initial) {
      const index = stateIndex++
      if (!(index in state)) state[index] = initial
      return [state[index], value => { state[index] = value }]
    },
    useRef(initial) { return refs[refIndex++] ??= { current: initial } },
    useEffect(effect, dependencies) {
      if (dependencies.length === 0) mountStatus = effect
    },
  }))
  plugin.apply({
    effect: setup => setup(),
    sidebarRightTabs: { register() {} },
    slots: {
      inject: (_slot, register) => register(),
      register({ name }, render) { if (name === 'sidebar.right.pane.tab') workbench = render },
    },
  })
  function render() {
    stateIndex = 0
    refIndex = 0
    const [, controls, frame] = workbench().children
    return { toggle: controls.children.find(child => child.props.role === 'switch'), frame }
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))

  assert.equal(render().toggle.props.disabled, true)
  t.after(mountStatus())
  await settle()
  const { toggle, frame } = render()
  assert.equal(toggle.props['aria-label'], '本机备份服务')
  assert.equal(toggle.props['aria-checked'], true)
  assert.equal(frame.props.src, running.url)

  const stale = Promise.withResolvers()
  oldStatus = stale.promise
  void poll()
  toggle.props.onClick()
  toggle.props.onClick()
  assert.equal(render().toggle.props.disabled, true)
  await settle()
  stale.resolve(running)
  await settle()
  const stopped = render()
  assert.equal(stopped.toggle.props['aria-checked'], false)
  assert.equal(stopped.toggle.props.disabled, false)
  assert.equal(stopped.frame, null)

  stopped.toggle.props.onClick()
  assert.equal(render().toggle.props.disabled, true)
  await settle()
  assert.equal(render().toggle.props['aria-checked'], true)
  assert.equal(render().frame.props.src, restarted.url)
  assert.deepEqual(actions, ['status', 'status', 'stop', 'start'])
})
