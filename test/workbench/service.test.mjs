import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Database from 'better-sqlite3'
import { WorkbenchService } from '../../dist/workbench/host.js'
import manifest from '../../package.json' with { type: 'json' }

test('DSH gives a slow service 60 seconds to report ready', async t => {
  const temp = resolve('tmp')
  await mkdir(temp, { recursive: true })
  const dataDir = await mkdtemp(join(temp, 'stablog-startup-'))
  const entry = join(dataDir, 'pending.mjs')
  await writeFile(entry, "process.on('message', () => process.exit(0))")
  const service = new WorkbenchService(dataDir, entry)
  t.after(async () => {
    t.mock.timers.reset()
    await service.dispose()
    await rm(dataDir, { recursive: true, force: true })
  })

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failed = assert.rejects(service.start(), /稳部落服务启动超时/)
  t.mock.timers.tick(59_999)
  assert.equal(service.status().state, 'starting')
  t.mock.timers.tick(1)
  await failed
  assert.equal(service.status().state, 'failed')
})

test('Node 26 starts the bundled workbench, restores local HTML books and serves Markdown and PDF after restart', async t => {
  const temp = resolve('tmp')
  await mkdir(temp, { recursive: true })
  const dataDir = await mkdtemp(join(temp, 'stablog-service-'))
  const diagnoses = []
  const service = new WorkbenchService(dataDir, undefined, async (jobId, prompt, signal) => {
    signal.throwIfAborted()
    diagnoses.push({ jobId, prompt })
    return '诊断结果：本地导出成功'
  })
  t.after(async () => {
    await service.dispose()
    await rm(dataDir, { recursive: true, force: true })
  })

  await service.start()
  const address = new URL(service.status().url)
  const fetchApi = (path, init = {}) => fetch(new URL(path, address), {
    ...init,
    headers: { 'x-stablog-session': address.hash.slice(1), ...init.headers },
  })
  assert.match(address.hash, /^#[a-f0-9]{64}$/)
  const home = await fetch(address)
  const html = await home.text()
  assert.match(html, /稳部落/)
  assert.doesNotMatch(html, /id="pageviews"|id="pageview-preference"/)
  assert.equal(home.headers.get('referrer-policy'), 'no-referrer')
  const csp = home.headers.get('content-security-policy')
  assert.ok(csp.includes("script-src 'self';"))
  assert.ok(csp.includes("frame-src 'self' https://stablog.yaozeyuan.online/dsh-analytics.html;"))
  assert.equal((await fetch(new URL('/api/state', address))).status, 403)
  const firstState = await fetchApi('/api/state')
  assert.equal(firstState.status, 200)
  const initial = await firstState.json()
  assert.equal(initial.version, manifest.version)
  assert.equal(initial.pageviews, true)
  assert.equal((await fetchApi('/api/pageviews', { method: 'POST', body: '{"enabled":false}' })).status, 404)
  const empty = await (await fetchApi('/api/state?jobPage=2&jobFilter=all')).json()
  assert.equal(empty.pageviews, true)
  assert.deepEqual(empty.jobPage, { page: 1, total: 0, matched: 0, ids: [] })
  assert.deepEqual(empty.jobs, [])
  assert.equal((await fetchApi('/api/state?jobPage=1.5')).status, 400)
  assert.equal((await fetchApi('/api/state?jobFilter=invalid')).status, 400)
  assert.equal((await fetch(new URL('/api/version', address))).status, 403)
  assert.equal((await fetch(new URL('/api/pdf/browser', address))).status, 403)
  const pdfBrowser = await fetchApi('/api/pdf/browser')
  assert.equal(pdfBrowser.status, 200)
  assert.equal(typeof (await pdfBrowser.json()).available, 'boolean')
  assert.equal((await fetch(new URL('/api/version/dismiss', address), { method: 'POST' })).status, 403)

  const database = new Database(join(dataDir, 'stablog.sqlite'))
  const user = {
    id: '42', screen_name: '合成账号', avatar_hd: 'https://invalid.test/blocked.png',
    avatar_large: '//wx1.sinaimg.cn/large/avatar.png',
  }
  const hash = createHash('md5').update('https:' + user.avatar_large).digest('hex')
  await writeFile(join(dataDir, '缓存文件', 'imgPool', hash + '.png'), 'cached-avatar')
  const unknownUid = '43'
  const timestamp = 1735689600
  try {
    database.transaction(() => {
      database.prepare('INSERT INTO total_user (account_uid, raw_json) VALUES (?, ?)').run(user.id, JSON.stringify(user))
      database.prepare('INSERT INTO total_mblog (id, account_uid, post_publish_at, raw_json) VALUES (?, ?, ?, ?)')
        .run('4200', user.id, timestamp, JSON.stringify({
          id: '4200', mid: '4200', user, text: '合成微博', created_timestamp_at: timestamp,
        }))
    })()
  } finally { database.close() }

  const created = await fetchApi('/api/jobs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      configList: [{ uid: `https://m.weibo.cn/profile/${user.id}?source=fixture` }, { uid: user.id }, { uid: unknownUid }],
      imageQuilty: 'none', isSkipFetch: true, exportPdf: false, exportMarkdown: true, exportHtml: true,
    }),
  })
  assert.equal(created.status, 201)
  const { id, targets } = await created.json()
  assert.deepEqual(targets.map(({ uid, screenName }) => [uid, screenName]), [
    [user.id, user.screen_name], [unknownUid, undefined],
  ])
  assert.match(targets[0].avatarUrl, /^\/archive-images\/[a-f0-9]{64}$/)
  assert.equal(targets[1].avatarUrl, undefined)
  const avatar = await fetch(new URL(targets[0].avatarUrl, address))
  assert.equal(avatar.headers.get('content-type'), 'image/png')
  assert.match(avatar.headers.get('cache-control'), /private, max-age=/)
  assert.equal(await avatar.text(), 'cached-avatar')
  let job
  for (let attempt = 0; attempt < 60; attempt++) {
    const { jobs } = await (await fetchApi('/api/state')).json()
    job = jobs.find(candidate => candidate.id === id)
    if (job?.status === 'complete' || job?.status === 'failed') break
    await delay(100)
  }
  assert.equal(job?.status, 'complete', job?.error)
  assert.equal(job.config.exportPdf, false)
  assert.equal(job.config.exportMarkdown, true)
  assert.equal(job.config.exportHtml, true)
  assert.equal(job.targets[0].avatarUrl, targets[0].avatarUrl)
  assert.deepEqual(job.targets.map(({ uid, screenName }) => [uid, screenName]), [
    [user.id, user.screen_name], [unknownUid, undefined],
  ])
  assert.equal(job.artifacts.length, 2)
  const focused = await (await fetchApi('/api/state?jobFilter=paused&focusJob=' + id)).json()
  assert.deepEqual(focused.jobPage, { page: 1, total: 1, matched: 0, ids: [] })
  assert.deepEqual(focused.jobs.map(task => task.id), [id])
  const [artifact, markdown] = job.artifacts
  const date = new Date(job.createdAt + 8 * 3600_000).toISOString().slice(0, 10)
  const output = join(dataDir, '稳部落输出的电子书')
  const folder = join(output, `合成账号(42) 等 2 个账号-生成于-${date}`)
  assert.match(artifact.filename, /-微博整理-HTML-第001卷.*\(2025-01-01~2025-01-01\)$/)
  const book = join(folder, artifact.filename)
  const catalog = await readFile(join(book, 'index.html'), 'utf8')
  assert.match(catalog, /合成账号/)
  const page = await readFile(join(book, 'html', '2025-01-01.html'), 'utf8')
  assert.match(page, /合成微博/)
  const bookPath = `/api/artifacts/${job.id}/${artifact.id}`
  assert.equal((await fetch(new URL(bookPath, address))).status, 403)
  const download = await fetchApi(bookPath)
  assert.equal(download.status, 409)
  assert.equal(download.headers.get('content-disposition'), null)
  assert.match((await download.json()).error, /HTML.*目录/)
  assert.equal((await fetchApi(`/api/artifacts/${job.id}/all`)).status, 409)
  assert.ok(!(await readdir(folder)).some(name => name.endsWith('.zip')))
  const openUrl = bookPath + '/open'
  assert.equal((await fetch(new URL(openUrl, address), { method: 'POST' })).status, 403)
  assert.equal((await fetchApi(openUrl)).status, 404)
  assert.equal((await fetchApi(openUrl + '?path=other', { method: 'POST' })).status, 400)
  assert.equal((await fetchApi(openUrl, { method: 'POST', body: '{"path":"other"}' })).status, 400)
  assert.equal((await fetchApi(`/api/artifacts/${job.id}/missing/open`, { method: 'POST' })).status, 404)
  assert.equal(markdown.id, '42-1-md')
  assert.match(markdown.filename, /-微博整理-纯文本-第001卷.*\.md$/)
  const mdPath = `/api/artifacts/${job.id}/${markdown.id}`
  assert.equal((await fetch(new URL(mdPath, address))).status, 403)
  const mdFile = await fetchApi(mdPath)
  assert.equal(mdFile.status, 200)
  assert.equal(mdFile.headers.get('content-type'), 'text/markdown; charset=utf-8')
  assert.equal(mdFile.headers.get('x-content-type-options'), 'nosniff')
  assert.ok(decodeURIComponent(mdFile.headers.get('content-disposition')).endsWith(markdown.filename))
  const contentMd = await mdFile.text()
  assert.equal(await readFile(join(folder, markdown.filename), 'utf8'), contentMd)
  assert.match(contentMd, /^# 合成账号（42）/)
  assert.match(contentMd, /## 2025-01-01 08:00.*\n\n合成微博/)

  const diagnostic = `/api/diagnostics/${id}`
  const post = { method: 'POST' }
  assert.equal((await fetchApi(diagnostic + '/analyze', post)).status, 403)
  assert.equal(diagnoses.length, 0)
  assert.equal((await fetchApi('/api/developer', { ...post, body: '{"enabled":"false"}' })).status, 400)
  const enabled = await fetchApi('/api/developer', { ...post, body: '{"enabled":true}' })
  assert.deepEqual(await enabled.json(), { enabled: true })
  assert.equal((await fetchApi('/api/log?jobId=../', {})).status, 400)
  const log = await (await fetchApi('/api/log?jobId=' + id)).json()
  assert.equal(log.folder, join(dataDir, 'diagnostics', id))
  assert.match(log.text, /html_log/)
  assert.match(log.text, /volume_saved/)
  const result = await fetchApi(diagnostic + '/analyze', post)
  assert.deepEqual(await result.json(), { text: '诊断结果：本地导出成功' })
  assert.equal(diagnoses.length, 1)
  assert.equal(diagnoses[0].jobId, id)
  assert.ok(diagnoses[0].prompt.includes(user.screen_name))
  assert.ok(diagnoses[0].prompt.includes(artifact.filename))

  await service.stop()
  await assert.rejects(fetch(address))
  // 下载接口只读取已登记的本地文件，不需要真实浏览器或微博账号。
  const pdf = { id: artifact.id + '-pdf', filename: '合成账号(42)-微博整理-第001卷(共001卷)-1条-(2025-01-01~2025-01-01)_推荐使用多看阅读打开.pdf' }
  // 同一个任务也可能保留旧版以 UUID 为目录名的已登记文件。
  await mkdir(join(output, id))
  const pdfPath = join(output, id, 'fixture.pdf')
  const contentPdf = '%PDF-1.7\n%%EOF'
  await writeFile(pdfPath, contentPdf)
  // 不含 HTML 目录的任务仍可一次保存全部分卷。
  const filesId = randomUUID()
  const filesFolder = join(output, filesId)
  await mkdir(filesFolder)
  await writeFile(join(filesFolder, pdf.filename), contentPdf)
  await writeFile(join(filesFolder, markdown.filename), contentMd)
  const db = new Database(join(dataDir, 'stablog.sqlite'), { fileMustExist: true })
  try {
    const insert = db.prepare('INSERT INTO backup_artifact (account_uid, job_id, id, filename, archive_path) VALUES (?, ?, ?, ?, ?)')
    insert.run(user.id, id, pdf.id, '合成账号-微博整理-第001卷-1条-(2025-01-01~2025-01-01).pdf', pdfPath)
    const config = { ...job.config, configList: [{ uid: user.id }], exportHtml: false, exportPdf: true }
    db.prepare(`INSERT INTO backup_job (id, status, phase, config, account_uid, created_at, updated_at)
      VALUES (?, 'complete', 'html', ?, ?, 1, 1)`).run(filesId, JSON.stringify(config), user.id)
    db.prepare(`INSERT INTO backup_target (job_id, account_uid, sequence, stage) VALUES (?, ?, 0, 'complete')`).run(filesId, user.id)
    for (const file of [markdown, pdf]) insert.run(user.id, filesId, file.id, file.filename, join(filesFolder, file.filename))
  } finally { db.close() }
  const legacyPreference = join(dataDir, 'pageviews.txt')
  await writeFile(legacyPreference, 'disabled')
  await service.start()
  const restarted = new URL(service.status().url)
  const state = await (await fetch(new URL('/api/state', restarted), {
    headers: { 'x-stablog-session': restarted.hash.slice(1) },
  })).json()
  const restored = state.jobs.find(candidate => candidate.id === id)
  assert.equal(state.pageviews, true)
  assert.equal(await readFile(legacyPreference, 'utf8'), 'disabled', '不改写旧设置文件')
  assert.equal(restored?.status, 'complete')
  assert.deepEqual(restored.artifacts, [artifact, markdown, pdf])
  const pdfUrl = new URL(`/api/artifacts/${id}/${pdf.id}`, restarted)
  assert.equal((await fetch(pdfUrl)).status, 403)
  const pdfFile = await fetch(pdfUrl, { headers: { 'x-stablog-session': restarted.hash.slice(1) } })
  assert.equal(pdfFile.status, 200)
  assert.equal(pdfFile.headers.get('content-type'), 'application/pdf')
  assert.ok(decodeURIComponent(pdfFile.headers.get('content-disposition')).endsWith(pdf.filename))
  assert.equal(await pdfFile.text(), contentPdf)
  assert.equal(restored.targets[0].screenName, user.screen_name)
  const previous = await (await fetch(new URL('/api/log?jobId=' + id, restarted), {
    headers: { 'x-stablog-session': restarted.hash.slice(1) },
  })).json()
  assert.equal(previous.developer, true)
  assert.equal(previous.analysis, '诊断结果：本地导出成功')
  assert.equal(previous.writeFailure, '')

  const headers = { 'x-stablog-session': restarted.hash.slice(1) }
  const all = new URL(`/api/artifacts/${id}/all`, restarted)
  assert.equal((await fetch(all)).status, 403)
  assert.equal((await fetch(new URL(bookPath, restarted), { headers })).status, 409)
  const mixed = await fetch(all, { headers })
  assert.equal(mixed.status, 409)
  assert.equal(mixed.headers.get('content-disposition'), null)
  assert.match((await mixed.json()).error, /HTML.*目录/)
  assert.ok(!(await readdir(folder)).some(name => name.endsWith('.zip')))
  const filesUrl = new URL(`/api/artifacts/${filesId}/all`, restarted)
  assert.equal((await fetch(filesUrl)).status, 403)
  const bundle = await fetch(filesUrl, { headers })
  assert.equal(bundle.status, 200)
  assert.equal(bundle.headers.get('content-type'), 'application/zip')
  assert.match(bundle.headers.get('content-disposition'), /attachment; .*\.zip$/)
  const bytes = Buffer.from(await bundle.arrayBuffer())
  assert.equal(bytes.readUInt32LE(0), 0x04034b50)
  assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50)
  assert.equal(bytes.readUInt16LE(bytes.length - 12), 2)
  assert.ok(bytes.includes(Buffer.from(`${user.id}/${markdown.filename}`)))
  assert.ok(bytes.includes(Buffer.from(`${user.id}/${pdf.filename}`)))
  assert.ok(bytes.includes(Buffer.from(contentMd)))
  assert.ok(bytes.includes(Buffer.from(contentPdf)))
  assert.equal((await fetch(new URL(`/api/jobs/${filesId}/delete`, restarted), { ...post, headers })).status, 200)
  const remove = new URL(`/api/jobs/${id}/delete`, restarted)
  assert.equal((await fetch(remove, post)).status, 403)
  assert.deepEqual(await (await fetch(remove, { ...post, headers })).json(), { deleted: true })
  assert.deepEqual((await (await fetch(new URL('/api/state', restarted), { headers })).json()).jobs, [])
  assert.equal((await fetch(new URL(`/api/jobs/${id}/resume`, restarted), { ...post, headers })).status, 404)
  assert.equal((await fetch(all, { headers })).status, 404)
  const archive = await fetch(new URL(`/api/archives/${user.id}`, restarted), { headers })
  assert.equal((await archive.json()).total, 1)
  assert.equal(await readFile(join(book, 'index.html'), 'utf8'), catalog)
  assert.equal(await readFile(join(book, 'html', '2025-01-01.html'), 'utf8'), page)
  assert.equal(await readFile(join(folder, markdown.filename), 'utf8'), contentMd)
  assert.equal(await readFile(pdfPath, 'utf8'), contentPdf)
  assert.equal(await (await fetch(new URL(mdPath, restarted), { headers })).text(), contentMd)
  assert.equal(await (await fetch(pdfUrl, { headers })).text(), contentPdf)
})
