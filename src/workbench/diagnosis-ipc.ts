import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Diagnosis } from './diagnostics.js'

type Query = { type: 'diagnose'; requestId: string; jobId: string; prompt: string }
type Cancel = { type: 'diagnosis-cancel'; requestId: string }
type Result = { type: 'diagnosis-result'; requestId: string; text?: string; error?: string }
const unavailable = '工作台未连接 DSH 智能体服务，可复制排障提示词到 DSH 新会话'

export const requestDiagnosis: Diagnosis = (jobId, prompt, signal) => new Promise((resolve, reject) => {
  if (!process.send || !process.connected) return reject(new Error(unavailable))
  signal.throwIfAborted()
  const requestId = randomUUID()
  function finish(error?: Error, text?: string) {
    clearTimeout(timer)
    process.off('message', receive)
    process.off('disconnect', disconnected)
    signal.removeEventListener('abort', abort)
    if (error) reject(error)
    else resolve(text)
  }
  function receive(message: Result) {
    if (message?.type !== 'diagnosis-result' || message.requestId !== requestId) return
    finish(message.error ? new Error(message.error) : undefined, message.text)
  }
  function disconnected() { finish(new Error(unavailable)) }
  function abort() {
    if (process.connected) process.send({ type: 'diagnosis-cancel', requestId }, () => {})
    finish(new Error(signal.aborted ? '已取消排障' : '等待 DSH 排障超时'))
  }
  const timer = setTimeout(abort, 190_000)
  process.on('message', receive)
  process.once('disconnect', disconnected)
  signal.addEventListener('abort', abort, { once: true })
  process.send({ type: 'diagnose', jobId, requestId, prompt }, error => { if (error) finish(error) })
})

export function attachDiagnosis(child: ChildProcess, diagnose?: Diagnosis) {
  const running = new Map<string, AbortController>()
  child.on('message', async (message: Query | Cancel) => {
    if (message?.type === 'diagnosis-cancel') return running.get(message.requestId)?.abort()
    if (message?.type !== 'diagnose') return
    const { requestId, jobId, prompt } = message
    if (typeof requestId !== 'string' || typeof prompt !== 'string' ||
        typeof jobId !== 'string' || !/^(?:service|[0-9a-f-]{36})$/.test(jobId) || running.has(requestId)) return
    const controller = new AbortController()
    running.set(requestId, controller)
    const result: Result = { type: 'diagnosis-result', requestId }
    try {
      if (!diagnose) throw new Error(unavailable)
      result.text = await diagnose(jobId, prompt, controller.signal)
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error)
    } finally {
      running.delete(requestId)
    }
    if (child.connected && !controller.signal.aborted) child.send(result, () => {})
  })
  child.once('disconnect', () => {
    for (const controller of running.values()) controller.abort()
  })
}
