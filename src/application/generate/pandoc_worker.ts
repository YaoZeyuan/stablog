import { parentPort } from 'node:worker_threads'

if (parentPort === null) throw new Error('Pandoc Worker 必须在工作线程中启动')

parentPort.on('message', async (message: { id: number; html: string }) => {
  try {
    const { convert } = await import('pandoc-wasm')
    const result = await convert({ from: 'html', to: 'gfm', wrap: 'none' }, message.html, {})
    parentPort?.postMessage({ id: message.id, markdown: result.stdout })
  } catch (error) {
    parentPort?.postMessage({ id: message.id, error: error instanceof Error ? error.message : String(error) })
  }
})
