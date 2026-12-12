import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'
import { needsZip64, sendAllArtifacts } from '../../dist/workbench/artifact-download.js'

test('整包按条目数、总大小及文件名开销启用 ZIP64', () => {
  const entry = { name: '42/第一卷.zip', size: 1024 }
  assert.equal(needsZip64([entry]), false)
  assert.equal(needsZip64(new Array(0xffff).fill(entry)), true)
  assert.equal(needsZip64([{ ...entry, size: 0xffffffff - 20 }]), true)
  assert.equal(needsZip64([entry, { ...entry, size: 0xffffffff - entry.size }]), true)
})

test('打包前检查每个分卷，仅允许同任务下的导出文件，同名跨账号文件可共存', async t => {
  const root = await mkdtemp(join(tmpdir(), 'stablog-bundle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const job = 'test'
  await mkdir(join(root, job))
  const first = { id: '42-1', accountUid: '42', filename: '同名.zip', archivePath: join(root, job, 'a.zip') }
  const second = { id: '43-1', accountUid: '43', filename: '同名.zip', archivePath: join(root, job, 'b.zip') }
  const outside = join(root, 'outside.zip')
  await writeFile(outside, 'other')
  await writeFile(first.archivePath, 'one')
  const chunks = []
  const response = new Writable({ write(chunk, encoding, next) { chunks.push(chunk); next() } })
  let status
  response.writeHead = code => { status = code }
  await assert.rejects(sendAllArtifacts(response, root, job, [first, second]), { code: 'ENOENT' })
  await writeFile(second.archivePath, 'two')
  for (const invalid of [{ archivePath: outside }, { accountUid: '../' }, { filename: '../escape.zip' }]) {
    await assert.rejects(sendAllArtifacts(response, root, job, [first, { ...second, ...invalid }]), { status: 404 })
  }
  assert.equal(status, undefined)
  await sendAllArtifacts(response, root, job, [first, second])
  assert.equal(status, 200)
  const zip = Buffer.concat(chunks)
  assert.ok(zip.includes(Buffer.from('42/同名.zip')))
  assert.ok(zip.includes(Buffer.from('43/同名.zip')))
  assert.ok(!zip.includes(Buffer.from('outside.zip')))

  const interrupted = new Writable({ write(chunk, encoding, next) { next(new Error('下载已中断')) } })
  interrupted.writeHead = () => {}
  await assert.rejects(sendAllArtifacts(interrupted, root, job, [first, second]), /下载已中断/)
})
