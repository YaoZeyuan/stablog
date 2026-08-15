import { Worker } from 'node:worker_threads'

interface WorkerResponse { id: number; markdown?: string; error?: string }

export default class PandocMarkdownConverter {
  private readonly worker = new Worker(new URL('./pandoc_worker.js', import.meta.url))
  private nextId = 0

  async convert(html: string): Promise<string> {
    const id = ++this.nextId
    return new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        this.worker.off('message', onMessage)
        this.worker.off('error', onError)
      }
      const onMessage = (response: WorkerResponse) => {
        if (response.id !== id) return
        cleanup()
        response.error === undefined ? resolve(response.markdown ?? '') : reject(new Error(response.error))
      }
      const onError = (error: Error) => { cleanup(); reject(error) }
      this.worker.on('message', onMessage)
      this.worker.on('error', onError)
      this.worker.postMessage({ id, html })
    })
  }

  async close(): Promise<void> { await this.worker.terminate() }
}
