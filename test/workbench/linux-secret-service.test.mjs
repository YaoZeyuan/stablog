import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { CredentialStorageError, runCredentialCommand } from '../../dist/workbench/credential-protection.js'
import { createLinuxKeyStore } from '../../dist/workbench/linux-secret-service.js'

const account = '7'.repeat(64)
const key = Buffer.alloc(32, 23)
const result = (status, stdout = '', stderr = '') => ({ status, stdout, stderr })

test('Linux Secret Service saves the profile key via stdin and leaves an existing key in place', async () => {
  let saved
  const calls = []
  const run = async (tool, args, input) => {
    calls.push({ tool, args, input })
    if (args[0] === 'lookup') return saved === undefined ? result(1) : result(0, saved + '\n')
    saved = input
    return result(0)
  }

  const store = createLinuxKeyStore(account, run)
  assert.equal(await store.load(), undefined)
  await store.save(key)
  const reloaded = createLinuxKeyStore(account, run)
  assert.deepEqual(await reloaded.load(), key)
  await reloaded.save(Buffer.alloc(32, 24))
  assert.deepEqual(await reloaded.load(), key)

  const writes = calls.filter(call => call.args[0] === 'store')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].tool, 'secret-tool')
  assert.deepEqual(writes[0].args.slice(2), ['application', 'stablog', 'purpose', 'weibo-cookie-key', 'profile', account])
  assert.equal(writes[0].input, key.toString('base64'))
  assert.ok(calls.every(({ args }) => !args.includes(key.toString('base64'))))
})

test('Linux Secret Service distinguishes unavailable and invalid credentials without echoing command output', async () => {
  const unavailable = createLinuxKeyStore(account, async () => result(1, '', 'private runtime output'))
  await assert.rejects(unavailable.load(), error =>
    error instanceof CredentialStorageError && /解锁桌面密钥环/.test(error.message)
    && !error.message.includes('private runtime output'))

  const absentTool = createLinuxKeyStore(account, async () => {
    throw Object.assign(new Error('internal spawn details'), { code: 'ENOENT' })
  })
  await assert.rejects(absentTool.load(), /安装 libsecret/)

  const invalid = createLinuxKeyStore(account, async () => result(0, Buffer.alloc(31).toString('base64')))
  await assert.rejects(invalid.load(), /凭据无效/)
  await assert.rejects(invalid.save(Buffer.alloc(31)), /密钥/)
})

test('Linux Secret Service round-trips a synthetic key using an isolated, unlocked keyring', {
  skip: process.platform !== 'linux' || process.env.STABLOG_TEST_LINUX_SECRET_SERVICE !== '1',
}, async () => {
  const profile = randomBytes(32).toString('hex')
  const attributes = ['application', 'stablog', 'purpose', 'weibo-cookie-key', 'profile', profile]
  const store = createLinuxKeyStore(profile)
  assert.equal(await store.load(), undefined)
  try {
    await store.save(key)
    assert.deepEqual(await createLinuxKeyStore(profile).load(), key)
  } finally {
    await runCredentialCommand('secret-tool', ['clear', ...attributes])
  }
})
