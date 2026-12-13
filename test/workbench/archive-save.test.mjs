import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { apply, createRoute, WorkbenchService } from '../../dist/workbench/host.js'

test('DSH 0.3 使用宿主已认证的 Peer，双参数路由调用 admit，拒绝时不读取工作台和档案', async t => {
  const calls = []
  for (const method of ['start', 'stop', 'status', 'download']) {
    t.mock.method(WorkbenchService.prototype, method, (path, response) => {
      calls.push(method)
      if (method === 'start' || method === 'stop') return Promise.resolve()
      if (method === 'download') response.writeHead(200)
      if (method === 'status') return { state: 'running', url: 'http://127.0.0.1:1234/#secret' }
    })
  }
  let route, dispose, admission
  const connection = {
    admit(request) {
      assert.equal(this, connection)
      calls.push('admit')
      return admission
    },
  }
  apply({
    connection,
    webServer: { register(options) { route = options; return () => {} } },
    effect(setup) { dispose = setup() },
  })
  t.after(() => dispose())
  assert.equal(route.auth, 'required')
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/stablog')
  async function request(path, peer, extra = {}) {
    calls.length = 0
    let status
    await route.handler({
      method: ['start', 'stop'].includes(path) ? 'POST' : 'GET', url: '/stablog/' + path,
      socket: { remoteAddress: '::1' }, headers: { host: 'localhost:3000', 'x-stablog-control': '1', ...extra },
    }, { writeHead(code) { status = code }, end() {} }, peer)
    return [status, ...calls]
  }
  for (const [path, expected] of [
    ['status', ['status']], ['start', ['start', 'status']], ['stop', ['stop', 'status']],
    ['archives/42/export', ['download']], ['artifacts/job/all', ['download']],
  ]) {
    admission = { rejection: 401 }
    assert.deepEqual(await request(path, {}), [200, ...expected])
    assert.deepEqual(await request(path, {}, { origin: 'https://example.org' }), [403])
    assert.deepEqual(await request(path), [401, 'admit'])
    admission = { peer: {} }
    assert.deepEqual(await request(path), [200, 'admit', ...expected])
  }
  for (const rejection of [403, 503]) {
    admission = { rejection }
    assert.deepEqual(await request('status'), [rejection, 'admit'])
  }
  admission = {}
  assert.deepEqual(await request('status'), [503, 'admit'])
  assert.deepEqual(await request('start', {}, { 'x-stablog-control': undefined }), [404])
})

test('DSH 只转发授权的档案 JSON 导出路径与可选日期，以及已允许的成品下载路径', async () => {
  const requests = []
  const handler = createRoute({
    download(path, response) {
      requests.push(path)
      response.writeHead(200)
    },
  }, { admit: request => request.headers.denied ? { rejection: 401 } : { peer: {} } })
  async function request(url, method = 'GET', headers = {}) {
    let status
    await handler({
      method, url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3000', ...headers },
    }, { writeHead(code) { status = code }, end() {} })
    return status
  }

  const path = '/stablog/archives/123/export'
  const allowed = [
    path, path + '?from=&to=', path + '?from=2026-11-01', path + '?to=2026-12-12',
    path + '?to=2026-12-12&from=2026-11-01',
    '/stablog/archives/1234567890123456789012345/export', '/stablog/artifacts/job-1/file_1',
    '/stablog/artifacts/job-1/42-2-pdf', '/stablog/artifacts/job-1/42-2-md', '/stablog/artifacts/job-1/all',
  ]
  for (const url of allowed) assert.equal(await request(url), 200, url)
  assert.equal(await request(path, 'POST'), 404)
  assert.equal(await request(path, 'GET', { denied: true }), 401)
  assert.equal(await request(path, 'GET', { origin: 'https://other.example' }), 403)
  for (const url of [
    '/stablog/artifacts/job-1/42-2.md', '/stablog/artifacts/job-1/42-2-md/other',
    '/stablog/archives/123/preview', '/stablog/archives/x/export', '/stablog/archives//export',
    '/stablog/archives/12345678901234567890123456/export', '/stablog/archives/123/../42/export',
    path + '/other', path + '?format=json', path + '?from=2026-11-01&uid=42',
    path + '?to=2026-12-12&to=', path + '?from=2026-11', path + '?to=2026-12-12%26uid=42',
  ]) assert.equal(await request(url), 404, url)
  assert.deepEqual(requests, allowed)
})

test('工作台仅为活动 iframe 保存 JSON、ZIP、Markdown 和 PDF，沿用 DSH 保存模式和结果回传', async t => {
  const bundle = await readFile(new URL('../../dist/workbench/desktop/client.js', import.meta.url), 'utf8')
  const origin = 'http://127.0.0.1:6135'
  const status = { state: 'running', url: origin + '/#' + 'a'.repeat(64) }
  const host = 'http://localhost:3000'
  const jsonFilename = '档案甲-42-从2026-11-03_08-30-00到2026-12-01_10-20-00-共36条-v1.0.0-稳部落数据导出记录.json'
  const saves = [], replies = [], reads = []
  const source = { postMessage(reply, target) { replies.push([{ ...reply }, target]) } }
  let client, render, mount, listener
  const environment = {
    URL, AbortController, AbortSignal,
    navigator: { userActivation: { isActive: true } },
    async fetch(url, options) {
      reads.push([url.href, options.credentials])
      if (url.pathname === '/stablog/archives/42/export' && !url.search) {
        return new Response('file', { headers: { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(jsonFilename) } })
      }
      return new Response('file')
    },
    window: {
      location: { href: host + '/workspace' },
      __ModuleLoader__: { load(value) { client = value } },
      addEventListener(name, callback) { if (name === 'message') listener = callback },
      removeEventListener() {},
    },
  }
  runInNewContext(bundle, environment)
  const fileActions = {
    canSaveAs: true,
    async save(file, mode) {
      const blob = await file.read(new AbortController().signal)
      saves.push([file.url, file.name, mode, await blob.text()])
      return { status: mode === 'saveAs' ? 'saved' : 'requested' }
    },
  }
  let first = true
  client.factory(() => ({
    createElement(tag, props) {
      if (tag === 'iframe') props.ref.current = { contentWindow: source }
    },
    useState(value) {
      const current = first ? status : value
      first = false
      return [current, () => {}]
    },
    useRef: current => ({ current }),
    useEffect(effect, dependencies) { if (dependencies.length) mount = effect },
  })).apply({
    fileActions,
    effect: setup => setup(),
    sidebarRightTabs: { register() {} },
    slots: {
      inject: (_slot, register) => register(),
      register({ name }, component) { if (name === 'sidebar.right.pane.tab') render = component },
    },
  })
  render()
  t.after(mount())
  const send = (data, overrides = {}) => listener({ origin, source, data, ...overrides })
  const json = {
    type: 'stablog:save-json', requestId: 'json-1', uid: '42', filename: '稿件/42.json',
    from: '2026-11-01', to: '2026-12-12',
  }
  await send(json, { origin: host })
  await send(json, { source: {} })
  for (const invalid of [
    { uid: '42/export' }, { uid: '1'.repeat(26) }, { uid: 42 }, { from: '2026-01-01&uid=1' },
    { to: 42 }, { requestId: '' }, { type: 'other' },
  ]) await send({ ...json, ...invalid })
  const md = { type: 'stablog:save', requestId: 'md', jobId: 'job', id: '42-1-md', filename: '纯文本.md' }
  await send(md, { origin: host })
  await send({ ...md, id: '../42-1-md' })
  assert.equal(saves.length, 0)
  await send(json)
  await send(md)
  await send({ ...md, requestId: 'md-fallback', filename: '纯文本.zip' })
  await send({ type: 'stablog:save', requestId: 'pdf', jobId: 'job', id: '42-1-pdf', filename: '第 1 卷.pdf' })
  fileActions.canSaveAs = false
  await send({ type: 'stablog:save-json', requestId: 'json-2', uid: '42' })
  await send({ type: 'stablog:save', requestId: 'zip', jobId: 'job', id: 'book', filename: '备份.zip' })
  await send({ ...md, requestId: 'md-2', filename: '长'.repeat(216) + '.md' })
  await send({ type: 'stablog:save', requestId: 'pdf-2', jobId: 'job', id: '42-2-pdf', filename: '长'.repeat(216) + '.pdf' })
  const path = host + '/stablog/archives/42/export'
  assert.deepEqual(saves, [
    [path + '?from=2026-11-01&to=2026-12-12', '稿件_42.json', 'saveAs', 'file'],
    [host + '/stablog/artifacts/job/42-1-md', md.filename, 'saveAs', 'file'],
    [host + '/stablog/artifacts/job/42-1-md', '稳部落电子书.md', 'saveAs', 'file'],
    [host + '/stablog/artifacts/job/42-1-pdf', '第 1 卷.pdf', 'saveAs', 'file'],
    [path, jsonFilename, 'download', 'file'],
    [host + '/stablog/artifacts/job/book', '备份.zip', 'download', 'file'],
    [host + '/stablog/artifacts/job/42-1-md', '长'.repeat(197) + '.md', 'download', 'file'],
    [host + '/stablog/artifacts/job/42-2-pdf', '长'.repeat(196) + '.pdf', 'download', 'file'],
  ])
  assert.deepEqual(reads, saves.map(([url]) => [url, 'same-origin']))
  assert.deepEqual(replies, [
    [{ type: 'stablog:save-result', requestId: 'json-1', status: 'saved' }, origin],
    [{ type: 'stablog:save-result', requestId: 'md', status: 'saved' }, origin],
    [{ type: 'stablog:save-result', requestId: 'md-fallback', status: 'saved' }, origin],
    [{ type: 'stablog:save-result', requestId: 'pdf', status: 'saved' }, origin],
    [{ type: 'stablog:save-result', requestId: 'json-2', status: 'requested' }, origin],
    [{ type: 'stablog:save-result', requestId: 'zip', status: 'requested' }, origin],
    [{ type: 'stablog:save-result', requestId: 'md-2', status: 'requested' }, origin],
    [{ type: 'stablog:save-result', requestId: 'pdf-2', status: 'requested' }, origin],
  ])

  const all = { type: 'stablog:save', requestId: 'bundle', jobId: 'job', id: 'all', filename: '全部分卷.zip' }
  const bundleUrl = host + '/stablog/artifacts/job/all'
  await send(all, { isTrusted: true })
  assert.deepEqual(saves.at(-1), [bundleUrl, all.filename, 'download', 'file'])
  fileActions.canSaveAs = true
  const written = []
  environment.window.showSaveFilePicker = async ({ suggestedName }) => {
    assert.equal(suggestedName, all.filename)
    return { createWritable: () => new WritableStream({ write(bytes) { written.push(Buffer.from(bytes)) } }) }
  }
  await send(all, { isTrusted: true })
  assert.deepEqual(reads.at(-1), [bundleUrl, 'same-origin'])
  assert.equal(Buffer.concat(written).toString(), 'file')
  assert.equal(replies.at(-1)[0].status, 'saved')
  const pdf = { ...all, requestId: 'large', id: '42-1-pdf', filename: '分卷.pdf' }
  environment.window.showSaveFilePicker = async ({ suggestedName }) => {
    assert.equal(suggestedName, pdf.filename)
    return { createWritable: () => new WritableStream({ write(bytes) { written.push(Buffer.from(bytes)) } }) }
  }
  await send(pdf, { isTrusted: true })
  assert.deepEqual(reads.at(-1), [host + '/stablog/artifacts/job/42-1-pdf', 'same-origin'])
  assert.equal(Buffer.concat(written).toString(), 'filefile')
  assert.equal(replies.at(-1)[0].status, 'saved')
  const requests = reads.length
  environment.window.showSaveFilePicker = async () => { throw new DOMException('用户取消', 'AbortError') }
  await send(all, { isTrusted: true })
  assert.equal(replies.at(-1)[0].status, 'cancelled')
  assert.equal(reads.length, requests)
})
