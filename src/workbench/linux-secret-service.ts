import { CredentialStorageError, runCredentialCommand, type CredentialCommand, type CredentialKeyStore } from './credential-protection.js'

const tool = 'secret-tool'
const label = '稳部落微博凭据保护密钥'
const installHelp = '无法运行 secret-tool，请安装 libsecret 的命令行工具，并确认桌面会话的密钥环可用'
const unlockHelp = '无法访问 Linux Secret Service，请解锁桌面密钥环后重试'

export function createLinuxKeyStore(account: string, run: CredentialCommand = runCredentialCommand): CredentialKeyStore {
  if (!/^[a-f0-9]{64}$/.test(account)) throw new Error('无效的 Linux 凭据标识')
  const attributes = ['application', 'stablog', 'purpose', 'weibo-cookie-key', 'profile', account]

  async function execute(args: string[], secret?: string) {
    try {
      return await run(tool, args, secret)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new CredentialStorageError(installHelp)
      }
      throw new CredentialStorageError(unlockHelp)
    }
  }

  async function load() {
    const result = await execute(['lookup', ...attributes])
    if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) return undefined
    if (result.status !== 0) throw new CredentialStorageError(unlockHelp)

    const encoded = result.stdout.trim()
    const key = Buffer.from(encoded, 'base64')
    if (key.length !== 32 || key.toString('base64') !== encoded) {
      throw new CredentialStorageError('Linux 密钥环中的稳部落凭据无效')
    }
    return key
  }

  return {
    load,
    async save(key: Buffer) {
      if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('无效的微博凭据保护密钥')
      if (await load()) return
      const result = await execute(['store', '--label=' + label, ...attributes], key.toString('base64'))
      if (result.status !== 0) throw new CredentialStorageError(unlockHelp)
    },
  }
}
