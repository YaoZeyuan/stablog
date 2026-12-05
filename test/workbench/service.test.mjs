import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Database from 'better-sqlite3'
import { WorkbenchService } from '../../dist/workbench/host.js'

test('Node 26 starts the bundled workbench, writes SQLite and serves an HTML archive after restart', async t => {
  const temp = resolve('tmp')
  await mkdir(temp, { recursive: true })
  const dataDir = await mkdtemp(join(temp, 'stablog-service-'))
  const service = new WorkbenchService(dataDir)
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
  assert.equal((await fetchApi('/api/state')).status, 200)

  const database = new Database(join(dataDir, 'stablog.sqlite'))
  const user = { id: '42', screen_name: '合成账号' }
  const unknownUid = '43'
  const timestamp = 1735689600
  try {
    database.transaction(() => {
      database.prepare('INSERT INTO total_user (author_uid, raw_json) VALUES (?, ?)').run(user.id, JSON.stringify(user))
      database.prepare('INSERT INTO total_mblog (id, author_uid, post_publish_at, raw_json) VALUES (?, ?, ?, ?)')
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
})
