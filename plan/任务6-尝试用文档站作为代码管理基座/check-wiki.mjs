// 任务 6 只读原型。定位待复核范围，不修改文件、不调用模型、不自动推进核验基线。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../../', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('./核验清单.json', import.meta.url), 'utf8'))
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
const commit = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim()
const matches = (paths, file) => paths.some(p => p.endsWith('/') ? file.startsWith(p) : file === p)
const list = (...args) => git(...args, '--', ...manifest.scope).split('\0').filter(Boolean)
const diff = (...refs) => list('diff', '--no-renames', '--name-only', '-z', ...refs)

function check() {
  const args = process.argv.slice(2)
  const strict = args.includes('--strict')
  const [mode = '--worktree', ...refs] = args.filter(a => a !== '--strict')
  const replay = mode === '--replay'
  if (!['--worktree', '--staged', '--head', '--replay'].includes(mode) || refs.length !== (replay ? 2 : 0)) {
    throw new Error('可用参数为 --worktree、--staged、--head 或 --replay 起点 终点，均可追加 --strict')
  }
  const target = commit(replay ? refs[1] : 'HEAD')
  const start = replay ? commit(refs[0]) : null
  console.log(replay ? '历史回放（使用当前主题映射）' : '核验范围 ' + mode, target)
  const pending = []
  if (mode === '--worktree' || mode === '--staged') pending.push(['已暂存', diff('--cached', target)])
  if (mode === '--worktree') {
    pending.push(['未暂存', diff()], ['未跟踪', list('ls-files', '--others', '--exclude-standard', '-z')])
  }
  const history = new Map()
  let count = 0
  function report(title, base, accepts, pages) {
    if (!history.has(base)) {
      // 浅克隆、变基或分支不一致应显式报告，不能退回到最近一次提交。
      const id = commit(base)
      git('merge-base', '--is-ancestor', id, target)
      history.set(base, diff(id, target))
    }
    const groups = [['已提交', history.get(base)], ...pending]
      .map(([label, paths]) => [label, paths.filter(accepts)]).filter(([, paths]) => paths.length)
    if (!groups.length) return
    count++
    console.log('\n' + title + '（比较起点 ' + base.slice(0, 12) + '）')
    for (const [label, paths] of groups) console.log('  ' + label + ' ' + paths.length + ' 项\n    ' + paths.join('\n    '))
    if (pages) console.log('  需核对 ' + pages.join('、'))
  }
  for (const topic of manifest.topics) {
    report(topic.title, start ?? topic.verifiedCommit, file => matches(topic.inputs, file), topic.review)
  }
  report('待归类的路径', start ?? manifest.coverageCommit, file => !manifest.topics.some(t => matches(t.inputs, file)))
  console.log(count ? '\n发现待复核分组 ' + count + ' 个。改过文档也需核对事实。' : '试点范围内未发现基线之后的文件差异。')
  if (strict && count) process.exitCode = 1
}

try { check() } catch (error) {
  console.error('无法完成核验，请检查 Git 历史、基线和参数。', error.message)
  process.exitCode = 2
}
