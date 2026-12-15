import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Writable } from 'node:stream'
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

function archiveData(count) {
  const rows = Array.from({ length: count }, (_, id) => JSON.stringify({ id, text: '测试\n分块😀' }))
  return '{"export_data":{"42":{"record_list":[\n' + rows.join(',\n') + '\n]}}}\n'
}

test('DSH 转发 JSON 导出快照条数，保留原始内容且不泄露内部响应头', async t => {
  const service = new WorkbenchService('')
  service.current = { state: 'running', url: 'http://127.0.0.1:6135' }
  service.session = 'test'
  const text = archiveData(2)
  t.mock.method(globalThis, 'fetch', async () => new Response(text, {
    headers: { 'x-stablog-record-count': '2', 'x-internal': 'private' },
  }))
  const output = []
  const response = new Writable({ write(chunk, _, callback) { output.push(chunk); callback() } })
  response.writeHead = (code, headers) => {
    assert.equal(code, 200)
    assert.equal(headers['x-stablog-record-count'], '2')
    assert.equal(headers['x-internal'], undefined)
  }
  await service.download('/stablog/archives/42/export', response)
  assert.equal(Buffer.concat(output).toString(), text)
})

async function mountClient(t) {
  const bundle = await readFile(new URL('../../dist/workbench/desktop/client.js', import.meta.url), 'utf8')
  const origin = 'http://127.0.0.1:6135'
  const status = { state: 'running', url: origin + '/#' + 'a'.repeat(64) }
  const host = 'http://localhost:3000'
  const jsonFilename = '档案甲-42-从2026-11-03_08-30-00到2026-12-01_10-20-00-共36条-v1.0.0-稳部落数据导出记录.json'
  const saves = [], replies = [], progress = [], reads = []
  const source = { postMessage(reply, target) {
    if (reply.type === 'stablog:save-progress') {
      assert.equal(target, origin)
      progress.push({ ...reply })
    } else replies.push([{ ...reply }, target])
  } }
  let client, render, mount, listener
  const environment = {
    URL, AbortController, AbortSignal, TransformStream, Response,
    navigator: { userActivation: { isActive: true } },
    async fetch(url, options) {
      reads.push([url.href, options.credentials])
      if (url.pathname === '/stablog/archives/42/export') {
        const headers = url.search ? {} : { 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(jsonFilename) }
        return new Response(archiveData(2), { headers })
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
  return { json, jsonFilename, origin, host, environment, fileActions, saves, replies, reads, progress, send }
}

test('工作台仅为活动 iframe 保存 JSON、ZIP、Markdown 和 PDF，沿用 DSH 保存模式和结果回传', async t => {
  const { json, jsonFilename, origin, host, environment, fileActions, saves, replies, reads, progress, send } = await mountClient(t)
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
    [path + '?from=2026-11-01&to=2026-12-12', '稿件_42.json', 'saveAs', archiveData(2)],
    [host + '/stablog/artifacts/job/42-1-md', md.filename, 'saveAs', 'file'],
    [host + '/stablog/artifacts/job/42-1-md', '稳部落电子书.md', 'saveAs', 'file'],
    [host + '/stablog/artifacts/job/42-1-pdf', '第 1 卷.pdf', 'saveAs', 'file'],
    [path, jsonFilename, 'download', archiveData(2)],
    [host + '/stablog/artifacts/job/book', '备份.zip', 'download', 'file'],
    [host + '/stablog/artifacts/job/42-1-md', '长'.repeat(197) + '.md', 'download', 'file'],
    [host + '/stablog/artifacts/job/42-2-pdf', '长'.repeat(196) + '.pdf', 'download', 'file'],
  ])
  assert.deepEqual(reads, saves.map(([url]) => [url, 'same-origin']))
  assert.deepEqual(progress, ['json-1', 'json-2'].flatMap(requestId => [
    { type: 'stablog:save-progress', requestId, stage: 'preparing' },
    { type: 'stablog:save-progress', requestId, stage: 'writing', processed: 0 },
    { type: 'stablog:save-progress', requestId, stage: 'writing', processed: 2 },
    { type: 'stablog:save-progress', requestId, stage: 'saving', processed: 2 },
  ]))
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
  for (const [id, filename] of [['42-1-pdf', '分卷.pdf'], ['42-1', '电子书.zip'], ['42-1-md', '纯文本.md']]) {
    written.length = 0
    environment.window.showSaveFilePicker = async ({ suggestedName }) => {
      assert.equal(suggestedName, filename)
      return { createWritable: () => new WritableStream({ write(bytes) { written.push(Buffer.from(bytes)) } }) }
    }
    await send({ ...all, requestId: 'single-' + id, id, filename }, { isTrusted: true })
    assert.deepEqual(reads.at(-1), [host + '/stablog/artifacts/job/' + id, 'same-origin'])
    assert.equal(Buffer.concat(written).toString(), 'file')
    assert.equal(replies.at(-1)[0].status, 'saved')
  }
  const requests = reads.length
  environment.window.showSaveFilePicker = async () => { throw new DOMException('用户取消', 'AbortError') }
  await send(all, { isTrusted: true })
  assert.equal(replies.at(-1)[0].status, 'cancelled')
  assert.equal(reads.length, requests)
})

test('DSH 先选 JSON 文件再流式写入，按快照每千条报告进度，分块不影响计数和内容', async t => {
  const { json, environment, fileActions, saves, replies, progress, send } = await mountClient(t)
  fileActions.canSaveAs = false
  const calls = []
  const data = Buffer.from(archiveData(2003))
  const written = []
  environment.window.showSaveFilePicker = async ({ suggestedName }) => {
    calls.push(suggestedName)
    return { createWritable: () => new WritableStream({
      write(chunk) { written.push(chunk) },
      close() { calls.push('closed') },
    }) }
  }
  environment.fetch = async (url, options) => {
    calls.push([url.pathname, options.credentials])
    return new Response(new ReadableStream({
      start(controller) {
        // 拆开首行的 LF、UTF-8 字符、末行的 ] 和换行，主体中一块横跨多个千条节点。
        let offset = 0
        for (const end of [data.indexOf(10), data.indexOf('测') + 1, data.indexOf('😀') + 2,
          data.length - 5, data.length - 4, data.length - 1, data.length]) {
          controller.enqueue(data.subarray(offset, end))
          offset = end
        }
        controller.close()
      },
    }), { headers: { 'x-stablog-record-count': '2003' } })
  }
  await send({ ...json, total: 999 }, { isTrusted: true })
  assert.deepEqual(calls, ['稿件_42.json', ['/stablog/archives/42/export', 'same-origin'], 'closed'])
  assert.equal(saves.length, 0)
  assert.deepEqual(Buffer.concat(written), data)
  assert.deepEqual(progress.map(p => [p.stage, p.processed, p.total]), [
    ['choosing', undefined, undefined], ['preparing', undefined, undefined],
    ['writing', 0, 2003], ['writing', 1000, 2003], ['writing', 2000, 2003], ['writing', 2003, 2003],
  ])
  assert.equal(replies.at(-1)[0].status, 'saved')
})

test('DSH 兼容保存没有快照头时沿用请求条数，恰好千条不重复报告', async t => {
  const { json, environment, saves, progress, send } = await mountClient(t)
  const data = archiveData(1000)
  environment.fetch = async () => new Response(data)
  await send({ ...json, total: 1000 })
  assert.equal(saves[0][3], data)
  assert.deepEqual(progress.map(p => [p.stage, p.processed, p.total]), [
    ['preparing', undefined, undefined], ['writing', 0, 1000], ['writing', 1000, 1000], ['saving', 1000, 1000],
  ])
})

test('DSH 拒绝条数不符、缺少末行或末行截断的快照，取消写入且不交付不完整档案', async t => {
  const { json, environment, saves, replies, send } = await mountClient(t)
  let aborted = 0
  environment.window.showSaveFilePicker = async () => ({
    createWritable: () => new WritableStream({ abort() { aborted++ } }),
  })
  const full = archiveData(2)
  for (const data of [archiveData(1), full.slice(0, -5), full.slice(0, -2), full.slice(0, -2) + '\n']) {
    environment.fetch = async () => new Response(data, { headers: { 'x-stablog-record-count': '2' } })
    await send(json, { isTrusted: true })
    await send(json)
  }
  assert.equal(aborted, 4)
  assert.equal(saves.length, 0)
  assert.deepEqual(replies.map(([result]) => result.status), Array(8).fill('error'))
})

test('DSH JSON 选取取消不请求，窗口禁止选择时沿用宿主保存，仅传回状态', async t => {
  const { json, environment, fileActions, saves, replies, reads, send } = await mountClient(t)
  let choices = 0
  environment.window.showSaveFilePicker = async ({ suggestedName }) => {
    choices++
    assert.equal(suggestedName, '稳部落-42.json')
    throw new DOMException('取消', 'AbortError')
  }
  await send({ ...json, filename: '危险.exe' }, { isTrusted: true })
  assert.equal(reads.length, 0)
  assert.equal(replies.at(-1)[0].status, 'cancelled')
  await send(json, { isTrusted: false })
  environment.navigator.userActivation.isActive = false
  await send(json, { isTrusted: true })
  assert.equal(choices, 1)
  assert.equal(saves.length, 2)
  environment.navigator.userActivation.isActive = true
  environment.window.showSaveFilePicker = async () => { throw new DOMException('受限', 'SecurityError') }
  const save = fileActions.save
  fileActions.save = async (...args) => ({ ...await save(...args), path: 'private' })
  await send(json, { isTrusted: true })
  assert.equal(reads.length, 3)
  assert.equal(saves.length, 3)
  assert.deepEqual(replies.at(-1)[0], { type: 'stablog:save-result', requestId: json.requestId, status: 'saved' })
})

test('DSH JSON 等待响应时可取消，写盘失败会关闭流并且不重试下载', async t => {
  const { json, environment, saves, replies, send } = await mountClient(t)
  const requested = Promise.withResolvers()
  let requests = 0, cancelled = false
  environment.window.showSaveFilePicker = async () => ({
    createWritable() { throw new Error('无法写入本机文件') },
  })
  environment.fetch = async (_url, { signal }) => {
    requests++
    if (requests === 1) {
      requested.resolve()
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return new Response(new ReadableStream({ cancel() { cancelled = true } }))
  }
  const pending = send(json, { isTrusted: true })
  await requested.promise
  await send({ type: 'stablog:cancel-save', requestId: json.requestId })
  await pending
  await send(json, { isTrusted: true })
  assert.deepEqual(replies.map(([result]) => result.status), ['cancelled', 'error'])
  assert.equal(requests, 2)
  assert.equal(cancelled, true)
  assert.equal(saves.length, 0)
})

for (const picker of [true, false]) {
  test(`DSH JSON ${picker ? '直接写盘' : '兼容保存'}时只允许原窗口取消当前传输，并释放请求编号`, async t => {
    const { json, environment, host, saves, replies, send } = await mountClient(t)
    const started = Promise.withResolvers()
    let cancelled = false, aborted = false, requests = 0, signal
    if (picker) environment.window.showSaveFilePicker = async () => ({
      createWritable: () => new WritableStream({
        write() { started.resolve() },
        abort() { aborted = true },
      }),
    })
    const fetch = environment.fetch
    environment.fetch = async (_url, options) => {
      signal = options.signal
      requests++
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(12)) },
        pull() { if (!picker) started.resolve() },
        cancel() { cancelled = true },
      }))
    }
    const pending = send(json, { isTrusted: true })
    await started.promise
    const cancel = { type: 'stablog:cancel-save', requestId: json.requestId }
    await send(cancel, { source: {} })
    await send(cancel, { origin: host })
    await send({ ...cancel, requestId: 'other' })
    assert.equal(signal.aborted, false)
    await send(json, { isTrusted: true })
    assert.equal(requests, 1)
    await send(cancel)
    await pending
    assert.equal(signal.aborted, true)
    assert.equal(cancelled, true)
    assert.equal(aborted, picker)
    assert.equal(saves.length, 0)
    assert.deepEqual(replies.map(([result]) => result.status), ['cancelled'])
    environment.fetch = fetch
    await send(json, { isTrusted: true })
    assert.deepEqual(replies.map(([result]) => result.status), ['cancelled', 'saved'])
  })
}
