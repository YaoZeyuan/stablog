const platforms = [
  { id: 'win-x64', label: 'Windows x64', format: 'EXE' },
  { id: 'mac-arm64', label: 'macOS · Apple 芯片', chip: 'Apple 芯片', format: 'DMG' },
  { id: 'mac-x64', label: 'macOS · Intel', chip: 'Intel', format: 'DMG' },
]

// 仅在本机决定先显示哪个入口，不保存环境信息，也不向服务器查询。
export async function detectPlatform(browser) {
  const hints = browser?.userAgentData
  const ua = browser?.userAgent || ''
  const platform = hints?.platform || browser?.platform || ''
  const system = platform || ua
  if (hints?.mobile || /Android|iPhone|iPad|iPod|Mobile|Tablet|\biOS\b/i.test(platform + ' ' + ua)) return 'mobile'
  if (/CrOS|Chrome OS/i.test(platform + ' ' + ua)) return 'unknown'
  if (/Linux/i.test(system)) return 'linux'
  const mac = /Mac/i.test(system)
  // iPad 的桌面浏览模式可同时报告 MacIntel 和 Macintosh。
  if (mac && browser.maxTouchPoints > 1) return 'mobile'
  if (!mac && !/Win(dows|32|64)/i.test(system)) return 'unknown'

  let cpu
  try {
    cpu = await hints?.getHighEntropyValues?.(['architecture', 'bitness'])
  } catch {
    // 浏览器可能拒绝提供架构，仍保留手选入口。
  }
  const arch = cpu?.architecture?.toLowerCase()
  if (cpu?.bitness === '32') return 'unknown'
  if (mac) {
    // Apple 芯片的 Mac 也可能报告 MacIntel 和 Intel Mac OS X。
    if (['arm', 'arm64', 'aarch64'].includes(arch)) return 'mac-arm64'
    if (['x86', 'x64', 'x86_64'].includes(arch)) return 'mac-x64'
    if (!arch && /arm64|aarch64/i.test(platform + ' ' + ua)) return 'mac-arm64'
    return 'mac'
  }
  if (arch) {
    if (arch === 'x64' || arch === 'x86_64' || (arch === 'x86' && cpu.bitness === '64')) return 'win-x64'
    return 'unknown'
  }
  if (/arm|aarch64/i.test(platform + ' ' + ua)) return 'unknown'
  return /\bx64\b|\bx86_64\b|\bWOW64\b/i.test(ua) ? 'win-x64' : 'unknown'
}

export function downloadOptions(target, downloads = {}) {
  const items = platforms.map(item => ({ ...item, url: downloads[item.id]?.trim() || null }))
  const matched = items.find(item => item.id === target)
  const macs = items.filter(item => item.id.startsWith('mac-'))
  // 无法判断芯片时，即使只发布了一种 DMG，也要让用户核对两种选项。
  const chooseMac = target === 'mac' && macs.some(item => item.url)
  const primary = chooseMac ? macs : matched?.url ? [matched] : []
  const more = items.filter(item => !primary.includes(item))
  let hint = ''
  if (chooseMac) hint = '打开苹果菜单里的「关于本机」，按芯片或处理器选择。'
  else if (target === 'mobile') hint = '请在电脑上安装稳部落。'
  else if (target === 'linux') hint = 'Linux 可在 DeepSeek Harness 中使用稳部落。'
  else if (matched && !matched.url) hint = matched.label + ' 安装包暂未提供。'
  else if (target === 'mac') hint = 'macOS 安装包暂未提供。'
  else if (!primary.length) hint = items.some(item => item.url) ? '可在「更多」中按电脑系统手动选择。' : '桌面安装包暂未提供。'
  const guide = target === 'mobile' || (target === 'unknown' && items.some(item => item.url)) ? 'desktop' : 'dsh'
  return { primary, more, hint, guide }
}
