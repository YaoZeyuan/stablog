import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export type CredentialOperation = 'Protect' | 'Unprotect'
export type ProtectCredential = (input: Buffer, operation: CredentialOperation) => Promise<Buffer>
export type CredentialCommand = (
  executable: string,
  args: string[],
  input?: string,
) => Promise<{ status: number | null; stdout: string; stderr: string }>

export interface CredentialKeyStore {
  load(): Promise<Buffer | undefined>
  save(key: Buffer): Promise<void>
}

export class CredentialStorageError extends Error {}

export const runCredentialCommand: CredentialCommand = (executable, args, input) => new Promise((resolve, reject) => {
  const child = spawn(executable, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 15_000,
    windowsHide: true,
  })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let size = 0

  function capture(chunks: Buffer[]) {
    return (chunk: Buffer) => {
      size += chunk.length
      if (size > 64 * 1024) {
        child.kill()
        reject(new CredentialStorageError('系统凭据存储返回异常'))
        return
      }
      chunks.push(chunk)
    }
  }

  child.stdout.on('data', capture(stdout))
  child.stderr.on('data', capture(stderr))
  child.once('error', reject)
  // A missing executable or early command failure can close stdin before the write.
  child.stdin.on('error', () => undefined)
  child.once('close', status => resolve({
    status, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
  }))
  child.stdin.end(input)
})

const format = Buffer.from([1])
const nonceLength = 12
const tagLength = 16
const headerLength = format.length + nonceLength + tagLength

export function createKeyProtector(
  keyStore: CredentialKeyStore,
  account: string,
  canCreateKey: () => Promise<boolean>,
): ProtectCredential {
  const associatedData = Buffer.from(account, 'utf8')
  let creating: Promise<Buffer> | undefined

  async function readKey() {
    const key = await keyStore.load()
    if (key && key.length !== 32) throw new CredentialStorageError('系统凭据存储里的稳部落密钥无效')
    return key
  }

  function getKeyForWrite() {
    creating ??= (async () => {
      const current = await readKey()
      if (current) return current
      if (!await canCreateKey()) throw new CredentialStorageError('找不到已保存的 Cookie 对应的密钥，请退出微博登录后再登录')
      const generated = randomBytes(32)
      try {
        await keyStore.save(generated)
        const persisted = await readKey()
        if (!persisted) throw new CredentialStorageError('系统凭据存储未能保存稳部落密钥')
        return Buffer.from(persisted)
      } finally {
        generated.fill(0)
      }
    })().finally(() => { creating = undefined })
    return creating
  }

  return async (input, operation) => {
    if (operation === 'Protect') {
      const key = await getKeyForWrite()
      const nonce = randomBytes(nonceLength)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(associatedData)
      const encrypted = Buffer.concat([cipher.update(input), cipher.final()])
      return Buffer.concat([format, nonce, cipher.getAuthTag(), encrypted])
    }
    if (input.length < headerLength || input[0] !== format[0]) {
      throw new CredentialStorageError('已保存的微博 Cookie 格式无效，请退出微博登录后再登录')
    }
    const key = await readKey()
    if (!key) throw new CredentialStorageError('找不到已保存的 Cookie 对应的密钥，请退出微博登录后再登录')
    try {
      const nonce = input.subarray(format.length, format.length + nonceLength)
      const decipher = createDecipheriv('aes-256-gcm', key, nonce)
      decipher.setAAD(associatedData)
      decipher.setAuthTag(input.subarray(format.length + nonceLength, headerLength))
      return Buffer.concat([decipher.update(input.subarray(headerLength)), decipher.final()])
    } catch {
      throw new CredentialStorageError('无法解密已保存的微博 Cookie，请退出微博登录后再登录')
    }
  }
}
