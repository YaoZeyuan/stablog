import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../', import.meta.url))
const dataDir = join(root, 'tmp', 'workbench-dev')

function watchWeb() {
  const input = join(root, 'src', 'workbench', 'web')
  const output = join(root, 'dist', 'workbench', 'web')
  return watch(input, { persistent: false }, (_, name) => {
    if (!['index.html', 'style.css', 'app.ts', 'log-events.ts', 'image-viewer.ts'].includes(name)) return
    try {
      const source = readFileSync(join(input, name), 'utf8')
      if (name.endsWith('.ts')) {
        const code = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext })
        writeFileSync(join(output, name.replace(/\.ts$/, '.js')), code)
      } else {
        writeFileSync(join(output, name), source)
      }
    } catch (error) {
      console.error(`无法更新 ${name}`, error.message)
    }
  })
}

async function serve() {
  await import('./build.cjs')
  process.env.STABLOG_DSH_DATA_DIR = dataDir
  const { startWorkbench } = await import('../dist/workbench/server.js')
  const session = randomBytes(32).toString('hex')
  const service = await startWorkbench(dataDir, session)
  const watcher = watchWeb()
  const stop = () => {
    watcher.close()
    void service.close()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  if (process.argv[2] === '--child') process.stdin.once('end', stop).resume()

  console.log(`稳部落开发工作台（Node ${process.version}）\nhttp://127.0.0.1:${service.port}/#${session}`)
  console.log(`调试数据目录  ${dataDir}`)
  console.log('修改工作台网页后刷新浏览器，后端改动需重启。按 Ctrl+C 停止。')
  console.log('DSH 自动分析需要在 DSH 中加载插件后使用。')
}

const runtime = process.env.STABLOG_DEV_NODE
if (runtime && runtime !== process.execPath && process.argv[2] !== '--child') {
  const child = spawn(runtime, [fileURLToPath(import.meta.url), '--child'], { stdio: ['pipe', 'inherit', 'inherit'] })
  // Closing stdin also stops the child on Windows, where kill() terminates it immediately.
  process.once('SIGINT', () => child.stdin.end())
  process.once('SIGTERM', () => child.stdin.end())
  child.once('error', error => console.error('无法启动 STABLOG_DEV_NODE 指定的 Node.js', error.message))
  child.once('close', code => { process.exitCode = code ?? 1 })
} else {
  await serve().catch(error => {
    console.error(error.message)
    if (/better[_-]sqlite3|NODE_MODULE_VERSION/.test(error.message)) {
      console.error('可用 STABLOG_DEV_NODE 指定与 better-sqlite3 兼容的 Node.js 可执行文件。')
    }
    process.exitCode = 1
  })
}
