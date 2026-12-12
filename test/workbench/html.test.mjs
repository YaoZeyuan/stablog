import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { renderHtml } from '../../dist/workbench/html.js'

test('HTML ZIP resume reuses a published volume and rebuilds an interrupted volume', async () => {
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
    assert.match((await readdir(join(output, 'test-job'))).join(' '), /^123456-1-[a-f0-9]{64}\.zip$/)

    const replayed = []
    const artifacts = await renderHtml({
      ...options,
      onVolumePublished: artifact => { replayed.push(artifact.id) },
    })
    assert.deepEqual(replayed, ['123456-1', '123456-2'])
    assert.equal(await readFile(generationLog, 'utf8'), '1\n2\n2\n')
    assert.deepEqual(artifacts.map(artifact => artifact.filename), ['微博归档-1.zip', '微博归档-2.zip'])
    for (const artifact of artifacts) {
      const zip = await readFile(artifact.archivePath)
      assert.equal(zip.readUInt32LE(0), 0x04034b50)
      assert.ok(zip.includes(Buffer.from('index.html')))
    }

    const updated = await renderHtml({ ...options, config: { ...options.config, version: 2 } })
    assert.deepEqual(updated.map(artifact => artifact.id), artifacts.map(artifact => artifact.id))
    assert.equal(updated[0].archivePath, artifacts[0].archivePath)
    assert.notEqual(updated[1].archivePath, artifacts[1].archivePath)
    assert.equal(await readFile(generationLog, 'utf8'), '1\n2\n2\n2\n')
  } finally {
    await rm(runtimeDirectory, { recursive: true, force: true })
  }
})
