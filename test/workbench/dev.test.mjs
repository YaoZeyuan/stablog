import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Database from 'better-sqlite3'

test('开发入口从源码启动，无需 dist，刷新可读到修改后的脚本和样式', async t => {
  const tmp = resolve('tmp')
  await mkdir(tmp, { recursive: true })
  const root = await mkdtemp(join(tmp, 'stablog-dev-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const file of ['src', 'package.json', 'tsconfig.json', 'script/dev.mjs', 'script/build-ui.cjs']) {
    await cp(file, join(root, file), { recursive: true })
  }
  const child = spawn(process.execPath, ['script/dev.mjs', '--child'], {
    cwd: root, windowsHide: true, timeout: 45000,
  })
  const closed = once(child, 'close')
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', text => { errors += text })
  try {
    let address
    const lines = []
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('http://127.0.0.1:')) {
        address = new URL(line)
        break
      }
      lines.push(line)
    }
    assert.ok(address, errors || '工作台未打印地址')
    const data = join(root, 'tmp/workbench-dev')
    const log = await readFile(join(data, 'diagnostics/service/events.jsonl'), 'utf8')
    const timing = log.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(e => e.event === 'dev_ready')
    assert.equal(timing.durationMs, timing.loadMs + timing.initMs)
    t.diagnostic(`源码加载 ${timing.loadMs} ms，初始化 ${timing.initMs} ms，总耗时 ${timing.durationMs} ms`)
    assert.ok(lines.includes(`工作台初始化 ${timing.initMs} ms，启动总耗时 ${timing.durationMs} ms`))
    const session = address.hash.slice(1)
    assert.ok(!log.includes(session))
    const get = path => fetch(new URL(path, address), { headers: { 'x-stablog-session': session } })
    const state = await get('/api/state')
    assert.equal(state.status, 200)
    assert.equal((await state.json()).pageviews, undefined)
    assert.ok(!(await get('/')).headers.get('content-security-policy').includes('dsh-analytics'))
    assert.match(await (await get('/')).text(), /app\.js/)
    for (const path of ['/app.js', '/log-events.js', '/image-viewer.js', '/archive-pager.js']) {
      const response = await get(path)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type'), /javascript/)
      assert.ok((await response.text()).length > 0)
    }
    assert.match(await (await get('/archive-pager.css')).text(), /\.arco-pagination/)
    assert.match(await (await get('/css/image-viewer.css')).text(), /#image-viewer/)
    assert.equal((await get('/app.ts')).status, 404)
    await appendFile(join(root, 'src/workbench/web/app.ts'), '\nexport const devMarker: number = 42\n')
    await appendFile(join(root, 'src/workbench/web/style.css'), '\n.devMarker { color: red }\n')
    assert.match(await (await get('/app.js')).text(), /devMarker = 42/)
    assert.match(await (await get('/style.css')).text(), /\.devMarker/)

    // 走一次真实预览，覆盖后端动态加载的 TSX 视图。
    const db = new Database(join(data, 'stablog.sqlite'))
    const user = { id: '42', screen_name: '合成账号' }
    const post = { id: '4200', mid: '4200', user, text: '源码预览', created_timestamp_at: 1735689600 }
    try {
      db.prepare('INSERT INTO total_user (account_uid, raw_json) VALUES (?, ?)').run(user.id, JSON.stringify(user))
      db.prepare('INSERT INTO total_mblog (id, account_uid, post_publish_at, raw_json) VALUES (?, ?, ?, ?)')
        .run(post.id, user.id, post.created_timestamp_at, JSON.stringify(post))
    } finally { db.close() }
    const preview = await (await get('/api/archives/42/preview')).json()
    assert.match(preview.html, /源码预览/)

    // 导出器使用绝对路径动态加载，同样不能依赖已构建的 JS 文件。
    const created = await fetch(new URL('/api/jobs', address), {
      method: 'POST', headers: { 'x-stablog-session': session, 'content-type': 'application/json' },
      body: JSON.stringify({ configList: [{ uid: user.id }], isSkipFetch: true, imageQuilty: 'auto',
        exportPdf: false, exportHtml: true, exportMarkdown: true }),
    })
    assert.equal(created.status, 201)
    const { id } = await created.json()
    let job
    for (let n = 0; n < 100; n++) {
      job = (await (await get('/api/state')).json()).jobs.find(item => item.id === id)
      if (['complete', 'failed'].includes(job.status)) break
      await delay(100)
    }
    assert.equal(job.status, 'complete', job.error)
    assert.equal(job.artifacts.length, 2)
    assert.ok(!existsSync(join(root, 'dist')))
  } finally {
    child.stdin.end()
    await closed
  }
  assert.equal(child.exitCode, 0, errors)
})
