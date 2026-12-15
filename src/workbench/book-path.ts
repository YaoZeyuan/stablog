import { lstat, mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

export function entry(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

export function isBookName(name: string) {
  return typeof name === 'string' && !!name && !/[\\/:*?"<>|\u0000-\u001f]|[. ]$/.test(name)
}

// 旧版以任务 ID 命名。新版的完整目录名由任务表记录，不能由打开文件的请求指定。
export function isJobFolder(name: string, jobId: string) {
  return isBookName(name) && (name === jobId || /-生成于-\d{4}-\d{2}-\d{2}(?:-v[1-9]\d*)?$/.test(name))
}

// 目录即使已被用户移走，也不能让原任务的下载入口指向另一项任务。
export async function reserveBookFolder(root: string, base: string, reserved: Set<string>) {
  if (!isBookName(base)) throw new Error('无效的电子书目录')
  for (let i = 0; ; i++) {
    const name = i ? `${base}-v${i}` : base
    if (reserved.has(name)) continue
    try {
      await mkdir(join(root, name))
      return name
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
}

export async function bookDirectory(parent: string, name: string) {
  if (!isBookName(name)) throw new Error('无效的电子书目录')
  const path = join(parent, name)
  await mkdir(path, { recursive: true })
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('归档目录超出输出范围')
  return path
}
