import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Database from 'better-sqlite3'
import { WorkbenchService } from '../../dist/workbench/host.js'
import manifest from '../../package.json' with { type: 'json' }

test('Node 26 starts the bundled workbench, writes SQLite and serves an HTML archive after restart', async t => {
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
  assert.match(await (await fetch(address)).text(), /稳部落/)
  assert.equal((await fetch(new URL('/api/state', address))).status, 403)
  const firstState = await fetchApi('/api/state')
  assert.equal(firstState.status, 200)
  assert.equal((await firstState.json()).version, manifest.version)
  assert.equal((await fetch(new URL('/api/version', address))).status, 403)
  assert.equal((await fetch(new URL('/api/version/dismiss', address), { method: 'POST' })).status, 403)

  const database = new Database(join(dataDir, 'stablog.sqlite'))
  const user = { id: '42', screen_name: '合成账号' }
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
      imageQuilty: 'none', isSkipFetch: true,
    }),
  })
  assert.equal(created.status, 201)
  const { id, targets } = await created.json()
  assert.deepEqual(targets.map(({ uid, screenName }) => [uid, screenName]), [
    [user.id, user.screen_name], [unknownUid, undefined],
  ])
  let job
  for (let attempt = 0; attempt < 60; attempt++) {
    const { jobs } = await (await fetchApi('/api/state')).json()
    job = jobs.find(candidate => candidate.id === id)
    if (job?.status === 'complete' || job?.status === 'failed') break
    await delay(100)
  }
  assert.equal(job?.status, 'complete', job?.error)
  assert.deepEqual(job.targets.map(({ uid, screenName }) => [uid, screenName]), [
    [user.id, user.screen_name], [unknownUid, undefined],
  ])
  assert.equal(job.artifacts.length, 1)
  const artifact = job.artifacts[0]
  const download = await fetchApi(`/api/artifacts/${job.id}/${artifact.id}`)
  assert.equal(download.status, 200)
  const content = Buffer.from(await download.arrayBuffer())
  assert.equal(content.readUInt32LE(0), 0x04034b50)
  assert.ok(content.includes(Buffer.from('index.html')))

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
  await service.start()
  const restarted = new URL(service.status().url)
  const state = await (await fetch(new URL('/api/state', restarted), {
    headers: { 'x-stablog-session': restarted.hash.slice(1) },
  })).json()
  const restored = state.jobs.find(candidate => candidate.id === id)
  assert.equal(restored?.status, 'complete')
  assert.equal(restored.targets[0].screenName, user.screen_name)
  const previous = await (await fetch(new URL('/api/log?jobId=' + id, restarted), {
    headers: { 'x-stablog-session': restarted.hash.slice(1) },
  })).json()
  assert.equal(previous.developer, true)
  assert.equal(previous.analysis, '诊断结果：本地导出成功')
  assert.equal(previous.writeFailure, '')
})
