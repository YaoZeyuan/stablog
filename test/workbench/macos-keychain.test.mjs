import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import test from 'node:test'
import { CredentialStorageError, runCredentialCommand } from '../../dist/workbench/credential-protection.js'
import { createMacKeyStore } from '../../dist/workbench/macos-keychain.js'

const account = 'a'.repeat(64)
const fixtureKey = Buffer.alloc(32, 42)
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
const failed = status => ({ status, stdout: '', stderr: '' })

test('passes the macOS Keychain key through stdin and scopes lookup to the selected profile', async () => {
  const calls = []
  const keychain = resolve('keychains', 'isolated space"sample.keychain-db')
  let present = false
  const run = async (...args) => {
    calls.push(args)
    if (args[1].includes('-i')) {
      present = true
      return ok()
    }
    return present ? ok(fixtureKey.toString('base64') + '\n') : failed(44)
  }

  const store = createMacKeyStore(account, { keychain, run })
  assert.equal(await store.load(), undefined)
  await store.save(fixtureKey)
  assert.deepEqual(await createMacKeyStore(account, { keychain, run }).load(), fixtureKey)
  assert.deepEqual(calls[0], [
    '/usr/bin/security',
    ['find-generic-password', '-a', account, '-s', 'stablog.weibo-cookie-key', '-w', keychain],
    undefined,
  ])
  assert.deepEqual(calls[1], [
    '/usr/bin/security', ['-q', '-i'],
    'add-generic-password -a ' + account + ' -s stablog.weibo-cookie-key -w ' +
      fixtureKey.toString('base64') + ' "' + keychain.replace(/[\\"]/g, '\\$&') + '"\n',
  ])
})

test('distinguishes unavailability, unexpected key data, and a competing macOS Keychain item', async () => {
  const unreadable = createMacKeyStore(account, { run: async () => failed(36) })
  await assert.rejects(unreadable.load(), { message: /无法读取 macOS 钥匙串/, constructor: CredentialStorageError })
  const malformed = createMacKeyStore(account, { run: async () => ok('not-a-32-byte-key') })
  await assert.rejects(malformed.load(), /密钥无效/)

  const existing = Buffer.alloc(32, 1)
  const store = createMacKeyStore(account, {
    run: async (_executable, args) => args.includes('-i') ? failed(45) : ok(existing.toString('base64')),
  })
  await store.save(existing)
  await assert.rejects(store.save(fixtureKey), /无法保留/)
  assert.deepEqual(await store.load(), existing)
  const unavailable = createMacKeyStore(account, { run: async () => { throw new Error('child process details') } })
  await assert.rejects(unavailable.load(), { message: /无法启动 macOS 钥匙串指令/, constructor: CredentialStorageError })
  assert.throws(() => createMacKeyStore(account, { keychain: resolve('path\nbreak') }), /无效的 macOS 钥匙串路径/)
})

test('uses a real isolated macOS Keychain to reload an application key', {
  skip: process.platform !== 'darwin',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stablog-keychain-'))
  const keychain = join(directory, 'test password.keychain-db')
  const password = randomBytes(16).toString('hex')
  const command = args => runCredentialCommand('/usr/bin/security', args)
  let created = false
  t.after(async () => {
    try {
      if (created) await command(['delete-keychain', keychain])
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })
  created = (await command(['create-keychain', '-p', password, keychain])).status === 0
  assert.equal(created, true, 'could not create an isolated Keychain')
  assert.equal((await command(['unlock-keychain', '-p', password, keychain])).status, 0, 'could not unlock the test Keychain')

  const store = createMacKeyStore(account, { keychain })
  assert.equal(await store.load(), undefined)
  await store.save(fixtureKey)
  const restarted = createMacKeyStore(account, { keychain })
  assert.deepEqual(await restarted.load(), fixtureKey)
  await assert.rejects(restarted.save(Buffer.alloc(32, 1)), /无法保留/)
  assert.deepEqual(await restarted.load(), fixtureKey)
})
