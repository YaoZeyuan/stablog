import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { clearLogs, logBytes, pruneLogs } from '../../dist/workbench/log-retention.js'

const day = 86400000
const now = new Date(2024, 0, 10, 12).getTime()
const entry = (at, value = '中文') => JSON.stringify({ time: new Date(at).toISOString(), value }) + '\n'

async function setup(t) {
  const dir = await fs.mkdtemp(join(process.cwd(), '.stablog-log-retention-'))
  t.after(async () => {
    assert.equal(dirname(dir), process.cwd())
    await fs.rm(dir, { recursive: true, force: true })
  })
  const root = join(dir, 'diagnostics')
  const job = join(root, randomUUID())
  const service = join(root, 'service')
  await fs.mkdir(job, { recursive: true })
  await fs.mkdir(service)
  return { dir, root, job, service, runtime: join(dir, 'runtime.log') }
}

test('only counts and clears workbench log files, preserving unrelated files and settings', async t => {
  const { dir, root, job, service, runtime } = await setup(t)
  const other = join(dir, 'other')
  await fs.mkdir(other)
  const logs = [runtime, join(service, 'events.jsonl'), join(job, 'events.jsonl'), join(job, 'failures.jsonl'),
    join(job, 'report.json'), join(job, 'analysis.txt'), join(job, randomUUID() + '.txt')]
  const keep = [join(dir, 'config.json'), join(root, 'developer-mode'), join(root, 'events.jsonl'),
    join(job, 'notes.txt'), join(job, 'events.jsonl.bak'), join(other, 'events.jsonl')]
  for (const path of [...logs, ...keep]) await fs.writeFile(path, '测试')
  assert.equal(await logBytes(dir), logs.length * Buffer.byteLength('测试'))
  await clearLogs(dir)
  await clearLogs(dir)
  assert.equal(await logBytes(dir), 0)
  for (const path of logs) await assert.rejects(fs.stat(path), { code: 'ENOENT' })
  for (const path of keep) assert.equal(await fs.readFile(path, 'utf8'), '测试')
})

test('neither cleanup follows a linked diagnostics root, task directory or hard link', async t => {
  const { dir, root, job, service } = await setup(t)
  const nested = join(dir, 'nested')
  const outside = join(dir, 'other')
  await fs.mkdir(nested)
  await fs.mkdir(outside)
  await fs.writeFile(join(nested, 'events.jsonl'), entry(now - 8 * day))
  await fs.writeFile(join(outside, 'events.jsonl'), entry(now - 8 * day))
  try {
    await fs.link(join(nested, 'events.jsonl'), join(service, 'analysis.txt'))
    await fs.symlink(outside, join(root, randomUUID()), 'junction')
    await fs.symlink(root, join(nested, 'diagnostics'), 'junction')
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('Creating links requires extra permissions')
    throw error
  }
  assert.equal(await logBytes(dir), 0)
  await pruneLogs(dir, now)
  await clearLogs(dir)
  assert.equal(await fs.readFile(join(service, 'analysis.txt'), 'utf8'), entry(now - 8 * day))
  assert.equal(await fs.readFile(join(outside, 'events.jsonl'), 'utf8'), entry(now - 8 * day))
  await fs.writeFile(join(job, 'events.jsonl'), entry(now - 8 * day))
  assert.equal(await logBytes(nested), 0)
  await pruneLogs(nested, now)
  await clearLogs(nested)
  assert.equal(await logBytes(dir), Buffer.byteLength(entry(now - 8 * day)))
})

test('mixed runtime records preserve the exact seven-day boundary, multiline messages and recent JSON', async t => {
  const { dir, runtime } = await setup(t)
  const old = '2024-01-03 11:59:59.999: old\n    first\n    second\n'
  const retained = '2024-01-03 12:00:00.000: keep\n    stack trace\n'
  await fs.writeFile(runtime, entry(now) + old + retained + entry(now - 8 * day) + entry(now - 7 * day))
  await pruneLogs(dir, now)
  assert.equal(await fs.readFile(runtime, 'utf8'), entry(now) + retained + entry(now - 7 * day))
})

test('prunes large cross-block records, stale responses and reports, while preserving recent evidence byte for byte', async t => {
  const { dir, job, service } = await setup(t)
  const events = join(service, 'events.jsonl')
  const failures = join(job, 'failures.jsonl')
  const response = join(job, randomUUID() + '.txt')
  const report = join(job, 'report.json')
  const recent = join(job, randomUUID() + '.txt')
  const large = entry(now, '正文'.repeat(120000))
  const stale = entry(now - 8 * day, 'old').trimEnd().padEnd(512 * 1024 - 13) + '\n'
  await fs.writeFile(failures, stale + large + stale + '{"legacy":true}\n')
  await fs.writeFile(events, entry(now - 7 * day - 1))
  for (const path of [response, report, recent]) {
    const date = new Date(now - (path === recent ? 7 : 8) * day)
    await fs.writeFile(path, 'body')
    await fs.utimes(path, date, date)
  }
  await pruneLogs(dir, now)
  assert.equal(await fs.readFile(failures, 'utf8'), large + '{"legacy":true}\n')
  assert.equal(await fs.readFile(recent, 'utf8'), 'body')
  for (const path of [events, response, report]) await assert.rejects(fs.stat(path), { code: 'ENOENT' })
})

for (const over of [0, 1]) {
  test(`pre-cleanup size of 10 GiB + ${over} byte(s) keeps ${over ? 'one day' : 'seven days'}`, async t => {
    const { dir, runtime, job, service } = await setup(t)
    const response = join(job, randomUUID() + '.txt')
    await fs.writeFile(response, 'response')
    await fs.writeFile(join(service, 'events.jsonl'), entry(now - 8 * day))
    const keep = entry(now - day)
    const optional = entry(now - day - 1)
    await fs.writeFile(runtime, optional + keep)
    // 只放大响应文件的统计值，避免在测试机器上占用十 GB 磁盘。
    const extra = 10 * 1024 ** 3 + over - await logBytes(dir)
    const lstat = fs.lstat
    t.mock.method(fs, 'lstat', async (...args) => {
      const stat = await lstat(...args)
      if (args[0] === response) stat.size += extra
      return stat
    })
    await pruneLogs(dir, now)
    assert.equal(await fs.readFile(runtime, 'utf8'), over ? keep : optional + keep)
  })
}

test('keeps concurrent appends while trimming the original snapshot', async t => {
  const { dir, runtime } = await setup(t)
  await fs.writeFile(runtime, entry(now - 8 * day) + entry(now))
  const open = fs.open
  t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args)
    if (args[0] === runtime) await fs.appendFile(runtime, entry(now + 1))
    return file
  })
  await pruneLogs(dir, now)
  assert.equal(await fs.readFile(runtime, 'utf8'), entry(now) + entry(now + 1))
  assert.deepEqual((await fs.readdir(dir)).sort(), ['diagnostics', 'runtime.log'])
})

test('a failed write leaves the original mixed log intact and no temporary copies behind', async t => {
  const { dir, runtime } = await setup(t)
  const text = entry(now - 8 * day) + entry(now)
  await fs.writeFile(runtime, text)
  const open = fs.open
  t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args)
    if (args[1] === 'wx') t.mock.method(file, 'writeFile', async () => { throw new Error('disk full') })
    return file
  })
  await assert.rejects(pruneLogs(dir, now), /disk full/)
  assert.equal(await fs.readFile(runtime, 'utf8'), text)
  assert.deepEqual((await fs.readdir(dir)).sort(), ['diagnostics', 'runtime.log'])
})

test('reuses a scan for unchanged data, checks appended bytes and revisits expiring records', async t => {
  const { dir, runtime } = await setup(t)
  const first = entry(now - 7 * day)
  await fs.writeFile(runtime, first)
  await pruneLogs(dir, now)
  const opens = t.mock.method(fs, 'open')
  await pruneLogs(dir, now)
  assert.equal(opens.mock.callCount(), 0)
  await fs.appendFile(runtime, entry(now))
  await pruneLogs(dir, now)
  assert.equal(await fs.readFile(runtime, 'utf8'), first + entry(now))
  await pruneLogs(dir, now + 1)
  assert.equal(await fs.readFile(runtime, 'utf8'), entry(now))
})
