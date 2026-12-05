import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createCredentialStore, createWeiboAuth } from '../../dist/workbench/auth.js'
import { createKeyProtector, CredentialStorageError } from '../../dist/workbench/credential-protection.js'

function memoryKeyStore() {
  let key
  let writes = 0
  return {
    async load() { return key && Buffer.from(key) },
    async save(value) { key = Buffer.from(value); writes++ },
    clear() { key = undefined },
    writes() { return writes },
  }
}

test('shares one new key across credential writes and recovers after reopening', async () => {
  const keyStore = memoryKeyStore()
  const protect = createKeyProtector(keyStore, 'weibo-profile', async () => true)
  const first = Buffer.from('test cookie one')
  const second = Buffer.from('test cookie two')
  const [firstEncrypted, secondEncrypted] = await Promise.all([
    protect(first, 'Protect'), protect(second, 'Protect'),
  ])
  assert.equal(keyStore.writes(), 1)
  assert.equal(firstEncrypted.includes(first), false)
  const reopened = createKeyProtector(keyStore, 'weibo-profile', async () => false)
  assert.deepEqual(await reopened(firstEncrypted, 'Unprotect'), first)
  assert.deepEqual(await reopened(secondEncrypted, 'Unprotect'), second)
  assert.notDeepEqual(await protect(first, 'Protect'), firstEncrypted)
  const differentProfile = createKeyProtector(keyStore, 'different-profile', async () => false)
  await assert.rejects(differentProfile(firstEncrypted, 'Unprotect'), CredentialStorageError)
  firstEncrypted[firstEncrypted.length - 1] ^= 1
  await assert.rejects(reopened(firstEncrypted, 'Unprotect'), CredentialStorageError)
})

test('keeps the encrypted Cookie file when the system no longer returns its key', async t => {
  const directory = await mkdtemp(join(process.cwd(), '.stablog-credential-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const keyStore = memoryKeyStore()
  const protect = createKeyProtector(keyStore, 'weibo-profile', async () => (await readdir(directory)).length === 0)
  const store = createCredentialStore(directory, protect)
  const record = { uid: '456', cookies: [] }
  await store.save(record)
  assert.deepEqual(await createCredentialStore(directory, protect).load(), record)
  const [file] = await readdir(directory)
  const encrypted = await readFile(join(directory, file))

  keyStore.clear()
  await assert.rejects(store.load(), /找不到已保存的 Cookie/)
  await assert.rejects(store.save(record), /找不到已保存的 Cookie/)
  assert.equal(keyStore.writes(), 1)
  assert.deepEqual(await readFile(join(directory, file)), encrypted)

  const auth = createWeiboAuth({ dataDir: directory, store })
  assert.match((await auth.check()).message, /找不到已保存的 Cookie/)
  await auth.logout()
  await store.save(record)
  assert.deepEqual(await store.load(), record)
  assert.equal(keyStore.writes(), 2)
})
