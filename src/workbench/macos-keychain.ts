import { timingSafeEqual } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { CredentialStorageError, runCredentialCommand, type CredentialCommand, type CredentialKeyStore } from './credential-protection.js'

const security = '/usr/bin/security'
const service = 'stablog.weibo-cookie-key'
// security returns the low byte of each Keychain OSStatus.
const itemNotFound = 44
const duplicateItem = 45

function quotePath(path: string): string {
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Error('无效的 macOS 钥匙串路径')
  return '"' + path.replace(/[\\"]/g, '\\$&') + '"'
}

export function createMacKeyStore(account: string, { keychain, run = runCredentialCommand }: {
  keychain?: string
  run?: CredentialCommand
} = {}): CredentialKeyStore {
  if (!/^[a-f0-9]{64}$/.test(account)) throw new Error('无效的稳部落凭据标识')
  const keychainSuffix = keychain === undefined ? '' : ' ' + quotePath(keychain)
  const match = ['-a', account, '-s', service]

  async function accessKeychain(args: string[], input?: string) {
    try {
      return await run(security, args, input)
    } catch (error) {
      if (error instanceof CredentialStorageError) throw error
      throw new CredentialStorageError('无法启动 macOS 钥匙串指令')
    }
  }

  async function load(): Promise<Buffer | undefined> {
    const args = ['find-generic-password', ...match, '-w']
    if (keychain !== undefined) args.push(keychain)
    const { status, stdout } = await accessKeychain(args)
    if (status === itemNotFound) return undefined
    if (status !== 0) throw new CredentialStorageError('无法读取 macOS 钥匙串，请解锁后重试')
    const encoded = stdout.trim()
    const key = Buffer.from(encoded, 'base64')
    if (key.length !== 32 || key.toString('base64') !== encoded) {
      throw new CredentialStorageError('macOS 钥匙串中的稳部落密钥无效')
    }
    return key
  }

  return {
    load,
    async save(key: Buffer): Promise<void> {
      if (key.length !== 32) throw new Error('无效的稳部落凭据密钥')
      // Interactive mode accepts this single command through stdin. The key
      // stays out of process arguments, and omitting -U preserves existing keys.
      const command = 'add-generic-password ' + match.join(' ') + ' -w ' + key.toString('base64') + keychainSuffix + '\n'
      if (Buffer.byteLength(command) >= 4096) throw new Error('macOS 钥匙串路径过长')
      const { status } = await accessKeychain(['-q', '-i'], command)
      if (status !== 0 && status !== duplicateItem) throw new CredentialStorageError('无法写入 macOS 钥匙串，请解锁后重试')
      const stored = await load()
      if (!stored || !timingSafeEqual(stored, key)) throw new CredentialStorageError('无法保留 macOS 钥匙串中的稳部落密钥')
    },
  }
}
