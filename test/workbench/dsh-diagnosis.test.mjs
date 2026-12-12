import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { diagnoseWithDsh } from '../../dist/workbench/dsh-diagnosis.js'

function fakeDsh(run) {
  const listeners = new Map()
  const state = { disposed: 0, cancelled: 0, listeners }
  const scope = {
    tools: {
      restrict(filter) { state.filter = filter },
      guard(guard) { state.guard = guard },
      register(tool) { state.tool = tool },
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
  }
  const agent = {
    ctx: scope,
    session: {},
    followup(message) { state.input = message },
    async whenIdle() { await run(state) },
    cancel() { state.cancelled++ },
  }
  state.emit = (type, data, session = agent.session) => listeners.get('session/event')(session, { type, data })
  state.agent = agent
  state.context = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'local', model: 'example', reasoningEffort: 'high' }) },
    agents: {
      async create(options) {
        state.options = options
        options.setup(scope)
        return { agent, async dispose() { state.disposed++ } }
      },
    },
  }
  return state
}

test('DSH diagnosis uses the selected route and only reads the current report and log chunks', async t => {
  const directory = await mkdtemp(join(process.cwd(), '.stablog-diagnosis-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const response = randomUUID() + '.txt'
  const original = '按日期抓取🌅 1234\n记录完整'
  await writeFile(join(directory, response), original)
  await writeFile(join(directory, 'report.json'), '{"id":"abc"}')
  await writeFile(join(directory, 'events.jsonl'), JSON.stringify({ responseFile: response }) + '\n')
  const mock = fakeDsh(async ({ tool, emit, guard, filter }) => {
    assert.deepEqual(filter, { allow: [] })
    assert.equal(tool.name, 'read_stablog_log')
    assert.equal(guard({ name: tool.name }), undefined)
    assert.ok(guard({ name: 'shell' }))
    const read = async options => JSON.parse(await tool.execute(options, { signal: new AbortController().signal }))
    assert.equal((await read({ filename: 'report.json' })).text, '{"id":"abc"}')
    const events = await read({ filename: 'events.jsonl' })
    assert.equal(JSON.parse(events.text).responseFile, response)
    let offset = 0
    let content = ''
    while (offset < Buffer.byteLength(original)) {
      const chunk = await read({ filename: response, offset, limit: 2 })
      assert.ok(chunk.nextOffset > offset)
      assert.equal(chunk.totalBytes, Buffer.byteLength(original))
      assert.equal(chunk.eof, chunk.nextOffset === chunk.totalBytes)
      offset = chunk.nextOffset
      content += chunk.text
    }
    assert.equal(content, original)
    assert.deepEqual(tool.output.render({}, content), [{ type: 'text', text: original }])
    for (const filename of ['../events.jsonl', '..\\report.json', '/report.json', 'analysis.txt', '123.txt']) {
      await assert.rejects(read({ filename }), /只能读取/)
    }
    await assert.rejects(read({ filename: response, offset: -1 }), /offset/)
    await assert.rejects(read({ filename: response, offset: 999 }), /超出范围/)
    await assert.rejects(read({ filename: response, limit: 0 }), /limit/)
    const alias = randomUUID() + '.txt'
    try {
      await link(join(directory, 'report.json'), join(directory, alias))
      await assert.rejects(read({ filename: alias }), /普通文件/)
    } catch (error) {
      if (!['EPERM', 'ENOTSUP'].includes(error.code)) throw error
      t.diagnostic('当前文件系统禁止创建硬链接，跳过硬链接检查')
    }
    const invalid = randomUUID() + '.txt'
    await mkdir(join(directory, invalid))
    await assert.rejects(read({ filename: invalid }), /普通文件/)
    emit('assistant/message', { message: { content: [{ type: 'text', text: '正在分析' }] } })
    emit('assistant/message', { message: { content: [
      { type: 'reasoning', text: '内部思考' }, { type: 'text', text: '已定位' }, { type: 'text', text: '原因' },
    ] } })
    emit('assistant/message', { message: { content: [{ type: 'text', text: '其他会话' }] } }, {})
    emit('turn/end', { reason: { kind: 'completed' } })
  })
  const result = await diagnoseWithDsh(mock.context, '诊断备份失败', directory, new AbortController().signal)
  assert.equal(result, '已定位原因')
  assert.equal(mock.options.meta.cwd, directory)
  assert.deepEqual(mock.options.agentOptions, mock.context.agentDefaultModel.currentSelection())
  assert.deepEqual(mock.input.content, [{ type: 'text', text: '诊断备份失败' }])
  assert.equal(mock.input.role, 'user')
  assert.equal(mock.listeners.size, 0)
  assert.equal(mock.cancelled, 0)
  assert.equal(mock.disposed, 1)
})

test('model errors and empty answers always release the session', async () => {
  for (const [kind, expected] of [['error', /模型不可用/], ['completed', /未返回/]]) {
    const mock = fakeDsh(({ emit }) => emit('turn/end', { reason: { kind, error: { message: '模型不可用' } } }))
    await assert.rejects(diagnoseWithDsh(mock.context, '诊断', '.', new AbortController().signal), expected)
    assert.equal(mock.listeners.size, 0)
    assert.equal(mock.disposed, 1)
  }
  const missing = fakeDsh()
  missing.context.agentDefaultModel.currentSelection = () => undefined
  await assert.rejects(diagnoseWithDsh(missing.context, '诊断', '.', new AbortController().signal), /默认模型/)
  assert.equal(missing.options, undefined)
})

test('abort and the 180-second timeout stop an agent even when whenIdle stays pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const timedOut of [false, true]) {
    const controller = new AbortController()
    const mock = fakeDsh(() => {
      if (timedOut) t.mock.timers.tick(180000)
      else controller.abort(new Error('手动取消'))
      return new Promise(() => {})
    })
    await assert.rejects(diagnoseWithDsh(mock.context, '诊断', '.', controller.signal), timedOut ? /超时/ : /手动取消/)
    assert.equal(mock.cancelled, 1)
    assert.equal(mock.disposed, 1)
    assert.equal(mock.listeners.size, 0)
  }
})

test('a handle delivered after cancellation is also released', async () => {
  const controller = new AbortController()
  const mock = fakeDsh()
  const create = mock.context.agents.create
  let release
  mock.context.agents.create = options => new Promise(resolve => {
    release = () => resolve(create(options))
  })
  const running = diagnoseWithDsh(mock.context, '诊断', '.', controller.signal)
  controller.abort()
  await assert.rejects(running, { name: 'AbortError' })
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(mock.disposed, 1)
  assert.equal(mock.input, undefined)
})
