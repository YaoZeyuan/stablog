import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import test from 'node:test'
import { needsZip64, openArtifact, openTaskFolder, sendAllArtifacts, sendArtifact } from '../../dist/workbench/artifact-download.js'

test('打开已登记的本机分卷，HTML 打开包含 index.html 的目录，拒绝跨任务文件、目录联接和可执行文件', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stablog-open-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = []
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(options.shell, false)
    calls.push(args)
    const child = Object.assign(new EventEmitter(), { unref() {} })
    queueMicrotask(() => { child.emit('spawn'); child.emit('close', 0) })
    return child
  })
  const job = 'job-123'
  const outputFolder = '阿梨(42)-生成于-2026-12-15'
  const folder = join(root, outputFolder)
  const book = (id, filename) => ({ id, filename, outputFolder, archivePath: join(folder, filename) })
  await mkdir(folder)
  for (const file of [book('42-1-md', '正文.md'), book('42-1-pdf', '微博第一卷.pdf')]) {
    await writeFile(file.archivePath, 'book')
    await openArtifact(root, job, file)
    assert.deepEqual(calls.at(-1), [file.archivePath])
    await assert.rejects(openArtifact(root, 'other', { ...file, outputFolder: outputFolder + '-v1' }), { status: 404 })
  }
  const html = book('42-1', '离线 HTML')
  const reader = join(folder, '离线 HTML')
  await mkdir(reader)
  await writeFile(join(reader, 'index.html'), 'catalog')
  await openArtifact(root, job, html)
  assert.deepEqual(calls.at(-1), [reader])
  await openTaskFolder(root, job, html)
  assert.deepEqual(calls.at(-1), [folder])
  await assert.rejects(sendArtifact({}, root, job, html), { status: 409 })
  await assert.rejects(sendAllArtifacts({}, root, job, [{ ...html, accountUid: '42' }]), { status: 409 })
  const other = book('42-2', '被替换')
  await symlink(reader, join(folder, '被替换'), 'junction')
  await assert.rejects(openArtifact(root, job, other), { status: 404 })
  await assert.rejects(openArtifact(root, job, book('42-1-md', '应用程序.exe')), { status: 404 })
  assert.equal(calls.length, 4)
})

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
