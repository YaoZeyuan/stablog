import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dataDir = join(root, 'tmp', 'workbench-dev')

// 只转译服务端白名单内的浏览器脚本。每次刷新都读取新源码，不写发布目录。
let ui
async function readWebAsset(file) {
  if (file === 'archive-pager.js' || file === 'archive-pager.css') {
    const { default: build } = await import('./build-ui.cjs')
    const { mtimeMs } = await stat(join(root, 'src/workbench/web/archive-pager.tsx'))
    if (ui?.mtimeMs !== mtimeMs) ui = { mtimeMs, files: build() }
    return ui.files[file]
  }
  const sourcefile = file.replace(/\.js$/, '.ts')
  const source = await readFile(new URL('../src/workbench/web/' + sourcefile, import.meta.url), 'utf8')
  const { transform } = await import('esbuild')
  const { code } = await transform(source, { sourcefile, loader: 'ts', target: 'es2022', format: 'esm' })
  return code
}

async function serve() {
  const startedAt = performance.now()
  process.env.STABLOG_DSH_DATA_DIR = dataDir
  console.log('正在加载工作台 TS/TSX 源码…')
  await import('tsx')
  const { startWorkbench } = await import('../src/workbench/server.ts')
  const loadMs = Math.round(performance.now() - startedAt)
  console.log(`源码加载 ${loadMs} ms，正在初始化工作台…`)
  const session = randomBytes(32).toString('hex')
  const service = await startWorkbench(dataDir, session, undefined, undefined, {
    readWebAsset,
    ready() {
      const durationMs = Math.round(performance.now() - startedAt)
      const initMs = durationMs - loadMs
      console.log(`工作台初始化 ${initMs} ms，启动总耗时 ${durationMs} ms`)
      return { loadMs, initMs, durationMs }
    },
  })
  const stop = () => { void service.close() }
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
