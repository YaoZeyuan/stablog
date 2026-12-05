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
