import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const toolName = 'read_stablog_log'
const timeoutMs = 180_000

type TextBlock = { type: 'text'; text: string }
type Model = { provider: string; model: string; reasoningEffort?: string }
type EndReason = { kind: string; error?: { message?: string; code?: string } }
type SessionEvent = {
  type: string
  data: { message?: { content: Array<{ type: string; text?: string }> }; reason?: EndReason }
}
type LogRequest = { filename: string; offset?: number; limit?: number }
type AgentContext = {
  tools: {
    restrict(filter: { allow: string[] }): void
    guard(check: (execution: { name: string }) => string | undefined): void
    register(tool: {
      name: string
      description: string
      parameters: Record<string, unknown>
      output: { schema: { type: 'string' }; render(args: unknown, value: string): TextBlock[] }
      execute(args: LogRequest, execution: { signal: AbortSignal }): Promise<string>
    }): void
  }
  on(event: 'session/event', listener: (session: unknown, event: SessionEvent) => void): () => void
  on(event: 'agent/error', listener: (event: { agent: Agent; error: unknown }) => void): () => void
}
type Agent = {
  session: unknown
  ctx: AgentContext
  cancel(cause: { kind: 'parent' }): void
  followup(message: { id: string; role: 'user'; content: TextBlock[]; source: { kind: 'user' } }): void
  whenIdle(): Promise<void>
}
type AgentHandle = { agent: Agent; dispose(): Promise<void> | void }

export type DiagnosisContext = {
  agents: {
    create(options: {
      sessionId: string
      meta: { cwd: string }
      agentOptions: Model
      signal: AbortSignal
      setup(ctx: AgentContext): void
    }): Promise<AgentHandle>
  }
  agentDefaultModel: { currentSelection(): Model | null | undefined }
}

async function readLog(directory: string, { filename, offset = 0, limit = 16384 }: LogRequest, signal: AbortSignal) {
  signal.throwIfAborted()
  if (typeof filename !== 'string' || !/^(events\.jsonl|report\.json|[0-9a-f-]{36}\.txt)$/.test(filename)) {
    throw new Error('只能读取本任务的事件、报告和响应文件')
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('offset 必须是非负整数，limit 必须是正整数')
  }
  if (!(await lstat(directory)).isDirectory()) throw new Error('任务目录无效')
  const path = join(directory, filename)
  const entry = await lstat(path)
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('日志文件必须是普通文件')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (stat.dev !== entry.dev || stat.ino !== entry.ino || !stat.isFile()) throw new Error('日志文件已被替换')
    if (offset > stat.size) throw new RangeError(`日志文件共 ${stat.size} 字节，offset 超出范围`)
    // 最多额外读取三个字节，保证中文和表情符号不会在两个分块之间截断。
    const chunkSize = Math.min(limit, 65536)
    const buffer = Buffer.alloc(Math.min(stat.size - offset, chunkSize + 3))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
    signal.throwIfAborted()
    let start = 0
    let end = Math.min(chunkSize, bytesRead)
    while (start < bytesRead && (buffer[start] & 0xc0) === 0x80) start++
    while (end < bytesRead && (buffer[end] & 0xc0) === 0x80) end++
    const nextOffset = offset + end
    return JSON.stringify({ filename, offset, nextOffset, totalBytes: stat.size,
      eof: nextOffset >= stat.size || !bytesRead, text: buffer.toString('utf8', start, end) })
  } finally {
    await file.close()
  }
}

function setupTools(ctx: AgentContext, directory: string, signal: AbortSignal) {
  // restrict 过滤继承的全局工具。本次会话单独注册的只读工具仍然可用。
  ctx.tools.restrict({ allow: [] })
  ctx.tools.guard(({ name }) => name === toolName ? undefined : '排障会话仅可读取本任务日志')
  ctx.tools.register({
    name: toolName,
    description: '分块读取当前任务的诊断文件。返回 JSON 中的 text 是原文，eof 为 false 时用 nextOffset 继续读取。',
    parameters: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: 'events.jsonl、report.json 或事件中 responseFile 指定的文件名' },
        offset: { type: 'integer', description: '起始字节偏移，默认 0' },
        limit: { type: 'integer', description: '本次读取的字节数，默认 16384，最大 65536，自动对齐 UTF-8 字符' },
      },
      required: ['filename'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute(args, execution) {
      const active = execution?.signal ? AbortSignal.any([signal, execution.signal]) : signal
      return readLog(directory, args, active)
    },
  })
}

export async function diagnoseWithDsh(ctx: DiagnosisContext, prompt: string, directory: string,
  signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const selected = ctx.agentDefaultModel?.currentSelection()
  if (!selected?.provider || !selected.model) throw new Error('请先在 DSH 的「设置 → 模型」中配置默认模型')
  if (!ctx.agents?.create) throw new Error('当前 DSH 未加载智能体服务')

  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(new Error('DSH 排障超时，请重试')), timeoutMs)
  const active = AbortSignal.any([signal, timeout.signal])
  let stopAbort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    const abort = () => reject(active.reason)
    active.addEventListener('abort', abort, { once: true })
    stopAbort = () => active.removeEventListener('abort', abort)
  })
  let creation: Promise<AgentHandle> | undefined
  let handle: AgentHandle | undefined
  let stopEvents: (() => void) | undefined
  let stopErrors: (() => void) | undefined
  try {
    creation = ctx.agents.create({
      sessionId: `stablog-diagnosis-${randomUUID()}`,
      meta: { cwd: resolve(directory) },
      agentOptions: { ...selected },
      signal: active,
      setup: scope => setupTools(scope, directory, active),
    })
    handle = await Promise.race([creation, cancelled])
    active.throwIfAborted()
    const { agent } = handle
    let answer = ''
    let end: EndReason | undefined
    let failure: unknown
    stopEvents = agent.ctx.on('session/event', (session, event) => {
      if (session !== agent.session) return
      if (event.type === 'assistant/message') {
        answer = event.data.message?.content.filter(block => block.type === 'text')
          .map(block => block.text).join('').trim() ?? ''
      }
      if (event.type === 'turn/end') end = event.data.reason
    })
    stopErrors = agent.ctx.on('agent/error', event => {
      if (event.agent === agent) failure = event.error
    })
    agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })
    await Promise.race([agent.whenIdle(), cancelled])
    active.throwIfAborted()
    if (end?.kind !== 'completed') {
      if (failure) throw failure
      if (end) throw Object.assign(new Error(end.error?.message || `DSH 排障未完成（${end.kind}）`), { code: end.error?.code })
    }
    if (!answer) throw new Error('DSH 未返回排障结果')
    return answer
  } finally {
    try {
      stopEvents?.()
      stopErrors?.()
      if (handle) {
        try {
          if (active.aborted) handle.agent.cancel({ kind: 'parent' })
        } finally {
          await Promise.race([handle.dispose(), cancelled])
        }
      } else if (creation && active.aborted) {
        // 取消时 create 可能还在等待插件初始化。若它随后才交付句柄，也要释放。
        void creation.then(late => late.dispose()).catch(() => {})
      }
    } finally {
      clearTimeout(timer)
      stopAbort()
    }
  }
}
