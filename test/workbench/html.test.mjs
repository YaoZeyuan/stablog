import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { renderHtml } from '../../dist/workbench/html.js'
import { reserveBookFolder } from '../../dist/workbench/book-path.js'

test('同名任务目录只在冲突时追加 -v1、-v2，保留原目录及仍有任务引用的目录名', async t => {
  const root = await mkdtemp(join(process.cwd(), 'stablog-folders-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const name = '山间(42)-生成于-2026-12-15'
  const reserve = () => reserveBookFolder(root, name, new Set())
  assert.equal(await reserve(), name)
  await writeFile(join(root, name, '留存.md'), 'test')
  assert.deepEqual((await Promise.all([reserve(), reserve()])).sort(), [name + '-v1', name + '-v2'])
  assert.equal(await reserveBookFolder(root, name, new Set([name + '-v3'])), name + '-v4')
  assert.equal(await readFile(join(root, name, '留存.md'), 'utf8'), 'test')
  await assert.rejects(reserveBookFolder(root, '../other', new Set()), /无效/)
})

test('HTML 只保留阅读目录，恢复任务时复用已发布卷并重新生成中断的卷', async () => {
  const runtimeDirectory = await mkdtemp(join(process.cwd(), 'stablog-html-'))
  try {
    const output = join(runtimeDirectory, 'outputs')
    const generationLog = join(runtimeDirectory, 'render.log')
    const interruption = join(runtimeDirectory, 'interrupt-once')
    const generatorDirectory = join(runtimeDirectory, 'command', 'generate')
    const configDirectory = join(runtimeDirectory, 'config')
    await mkdir(generatorDirectory, { recursive: true })
    await mkdir(configDirectory)
    await writeFile(interruption, '')
    await writeFile(join(configDirectory, 'path.js'), `exports.default = { htmlOutputPath: ${JSON.stringify(output)} }`)
    await writeFile(join(generatorDirectory, 'customer.js'), `
      const { createHash } = require('node:crypto')
      const { existsSync } = require('node:fs')
      const { appendFile, mkdir, rm, writeFile } = require('node:fs/promises')
      const { join } = require('node:path')
      exports.default = class {
        async execute({ config, prepareVolume, writeVolume }) {
          for (const number of [1, 2]) {
            const version = number === 2 ? config.version || 1 : 1
            const fingerprint = createHash('sha256').update(number + ':' + version).digest('hex')
            const volume = { authorUid: '123456', number, title: '微博归档-' + number, fingerprint }
            await prepareVolume(volume)
            await writeVolume(volume, async directory => {
              await mkdir(join(directory, 'html'), { recursive: true })
              await appendFile(${JSON.stringify(generationLog)}, number + '\\n')
              await writeFile(join(directory, 'index.html'), '<h1>备份 ' + number + '.' + version + '</h1>')
              if (number === 2 && existsSync(${JSON.stringify(interruption)})) {
                await rm(${JSON.stringify(interruption)})
                throw new Error('中断第二卷')
              }
            })
          }
        }
      }
    `)

    const options = { config: { exportPdf: false, exportHtml: true }, jobId: 'test-job', runtimeDirectory }
    const first = []
    await assert.rejects(
      renderHtml({ ...options, onVolumePublished: artifact => { first.push(artifact.id) } }),
      /中断第二卷/,
    )
    assert.deepEqual(first, ['123456-1'])
    const folder = join(output, 'test-job')
    assert.deepEqual((await readdir(folder)).sort(), ['.html', '微博归档-1'])
    assert.match(await readFile(join(folder, '微博归档-1', 'index.html'), 'utf8'), /备份 1.1/)

    const replayed = []
    const artifacts = await renderHtml({
      ...options,
      onVolumePublished: artifact => { replayed.push(artifact.id) },
    })
    assert.deepEqual(replayed, ['123456-1', '123456-2'])
    assert.equal(await readFile(generationLog, 'utf8'), '1\n2\n2\n')
    assert.deepEqual(artifacts.map(artifact => artifact.filename), ['微博归档-1', '微博归档-2'])
    for (const artifact of artifacts) {
      assert.equal(artifact.archivePath, join(folder, artifact.filename))
      assert.deepEqual((await readdir(artifact.archivePath)).sort(), ['html', 'index.html'])
    }

    const updated = await renderHtml({ ...options, config: { ...options.config, version: 2 } })
    assert.deepEqual(updated.map(artifact => artifact.id), artifacts.map(artifact => artifact.id))
    assert.equal(updated[0].archivePath, artifacts[0].archivePath)
    assert.notEqual(updated[1].archivePath, artifacts[1].archivePath)
    assert.equal(await readFile(generationLog, 'utf8'), '1\n2\n2\n2\n')
    assert.match(await readFile(join(updated[1].archivePath, 'index.html'), 'utf8'), /备份 2.2/)
    assert.match(await readFile(join(artifacts[1].archivePath, 'index.html'), 'utf8'), /备份 2.1/)

    // 单独删除一卷后，恢复时只重新生成缺失的这一卷。
    await rm(join(folder, '微博归档-1'), { recursive: true })
    await renderHtml({ ...options, config: { ...options.config, version: 2 } })
    assert.match(await readFile(join(folder, '微博归档-1', 'index.html'), 'utf8'), /备份 1.1/)
    assert.equal(await readFile(generationLog, 'utf8'), '1\n2\n2\n2\n1\n')
    assert.ok(!(await readdir(folder)).some(name => name.endsWith('.zip')))
    await assert.rejects(renderHtml({ ...options, resolveOutputFolder: async () => '../test-job' }), /无效的归档任务目录/)
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
})
