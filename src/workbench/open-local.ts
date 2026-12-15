import childProcess from 'node:child_process'
import { once } from 'node:events'
import { isAbsolute, join } from 'node:path'

// 调用方负责校验路径归属。这里只把绝对路径作为单个参数交给系统的默认应用。
export async function openLocalPath(path: string) {
  if (!isAbsolute(path)) throw new Error('请使用本机绝对路径')
  const command = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
    : process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open'
  // 用户主动打开文件或目录。windowsHide 会让 Explorer 创建不可见的窗口。
  const child = childProcess.spawn(command, [path], { stdio: 'ignore', shell: false })
  if (process.platform === 'win32') {
    // 资源管理器可能复用窗口，退出码不能代表打开结果。
    await once(child, 'spawn')
    child.unref()
  } else {
    const [code] = await once(child, 'close')
    if (code !== 0) throw new Error('系统无法打开文件或目录')
  }
}
