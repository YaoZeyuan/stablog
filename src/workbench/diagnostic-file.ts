import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'

export const responseFilename = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.txt$/

// 工作台与 DSH 只允许读取本任务的普通诊断文件。
export async function openDiagnosticFile(directory: string, filename: string) {
  if (typeof filename !== 'string' || !(['events.jsonl', 'failures.jsonl', 'report.json'].includes(filename) || responseFilename.test(filename))) {
    throw new Error('只能读取本任务的事件、报告和响应文件')
  }
  if (!(await lstat(directory)).isDirectory()) throw new Error('任务目录无效')
  const path = join(directory, filename)
  const entry = await lstat(path)
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('日志文件必须是普通文件')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (stat.dev !== entry.dev || stat.ino !== entry.ino || !stat.isFile() || stat.nlink !== 1) throw new Error('日志文件已被替换')
    return { file, stat }
  } catch (error) {
    await file.close()
    throw error
  }
}
