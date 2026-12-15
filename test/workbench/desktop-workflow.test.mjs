import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'
import { installerName, targets } from '../../packages/electron/platform.cjs'

const file = new URL('../../.github/workflows/desktop.yml', import.meta.url)
const workflow = parse(readFileSync(file, 'utf8'))
const { build, 'sync-r2': sync } = workflow.jobs
const { steps } = build

test('只在推送 v 开头的标签时构建三种桌面安装包，删除标签不构建', () => {
  assert.deepEqual(workflow.on, { push: { tags: ['v*'] } })
  assert.equal(build.if, 'github.event.deleted == false')
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.deepEqual(Object.keys(workflow.jobs), ['build', 'sync-r2'])
  assert.equal(build.permissions, undefined)
  assert.equal(build['runs-on'], '${{ matrix.os }}')
  assert.equal(build.strategy['fail-fast'], false)
  assert.deepEqual(build.strategy.matrix, {
    include: [
      { target: 'win-x64', os: 'windows-2025' },
      { target: 'mac-arm64', os: 'macos-15' },
      { target: 'mac-x64', os: 'macos-15-intel' },
    ],
  })
})

test('先装 Node 26 再装 pnpm 11，锁定依赖，通过本机测试和目标平台校验才能上传', () => {
  const [checkout, node, pnpm] = steps
  assert.match(checkout.uses, /^actions\/checkout@/)
  assert.equal(checkout.with['persist-credentials'], false)
  assert.match(node.uses, /^actions\/setup-node@/)
  assert.equal(node.with['node-version'], 26)
  assert.match(pnpm.uses, /^pnpm\/action-setup@/)
  assert.equal(pnpm.with.version, 11)
  assert.deepEqual(steps.slice(3, -2).map(step => step.run), [
    'pnpm install --frozen-lockfile', 'pnpm build:electron', 'pnpm test:electron', 'pnpm prepare:electron',
  ])
  const prepare = steps.at(-3)
  assert.equal(prepare.id, 'prepare')
  assert.equal(prepare.env.EXPECTED_TARGET, '${{ matrix.target }}')
  assert.ok(steps.every(step => !step['continue-on-error'] && !step.if))
})

test('只上传校验过的单个安装包，在摘要中区分临时下载链接和官网地址', () => {
  const [upload, summary] = steps.slice(-2)
  assert.equal(upload.id, 'upload')
  assert.equal(upload.uses, 'actions/upload-artifact@v7')
  assert.equal(upload.with.path, '${{ steps.prepare.outputs.installer }}')
  assert.equal(upload.with.archive, false)
  assert.equal(upload.with['if-no-files-found'], 'error')
  assert.equal(summary.env.ARTIFACT_URL, '${{ steps.upload.outputs.artifact-url }}')
  assert.equal(summary.env.TARGET, '${{ matrix.target }}')
  assert.match(summary.run, /"\$TARGET" "\$ARTIFACT_URL"/)
  assert.match(summary.run, />> "\$GITHUB_STEP_SUMMARY"/)
  assert.match(summary.run, /过期.*失效/)
})

test('只有主仓库中与构建版本一致的标签在全部构建成功后才使用 R2 环境', () => {
  assert.equal(sync.needs, 'build')
  assert.equal(sync.if, "github.repository == 'YaoZeyuan/stablog' && github.ref == format('refs/tags/v{0}', needs.build.outputs.version)")
  assert.equal(sync.environment, 'r2')
  assert.deepEqual(sync.permissions, {})
  assert.equal(build.environment, undefined)
  assert.doesNotMatch(JSON.stringify(build), /secrets\./)
  assert.equal(build.outputs.version, '${{ steps.prepare.outputs.version }}')
  assert.equal(build.outputs.commit, '${{ steps.prepare.outputs.commit }}')
  const [download, upload] = sync.steps
  assert.equal(sync.steps.length, 2)
  assert.match(download.uses, /^actions\/download-artifact@[0-9a-f]{40}$/)
  assert.deepEqual(download.with, {
    pattern: 'stablog-*', path: 'installers', 'merge-multiple': true, 'skip-decompress': true, 'digest-mismatch': 'error',
  })
  assert.equal(upload.env.VERSION, '${{ needs.build.outputs.version }}')
  assert.equal(upload.env.COMMIT_SHA, '${{ needs.build.outputs.commit }}')
  assert.equal(upload.env.R2_ACCOUNT_ID, '${{ vars.R2_ACCOUNT_ID }}')
  assert.equal(upload.env.AWS_ACCESS_KEY_ID, '${{ secrets.R2_ACCESS_KEY_ID }}')
  assert.equal(upload.env.AWS_SECRET_ACCESS_KEY, '${{ secrets.R2_SECRET_ACCESS_KEY }}')
})

const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git/bin/bash.exe') : '/bin/bash'

test('R2 先检查全部文件，再上传同目录的原包，缺少文件或上传失败时不生成公开链接', {
  skip: !existsSync(bash),
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'stablog-r2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const version = '4.3.0-beta.1'
  const commit = '1234567890'.repeat(4)
  const names = targets.map(target => installerName(target, version))
  const summary = join(dir, 'summary.md')
  const execute = (env = {}) => spawnSync(bash, ['--noprofile', '--norc'], {
    cwd: dir, encoding: 'utf8',
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, VERSION: version, COMMIT_SHA: commit,
      R2_ACCOUNT_ID: 'a'.repeat(32), AWS_ACCESS_KEY_ID: 'b'.repeat(32), AWS_SECRET_ACCESS_KEY: 'c'.repeat(64),
      GITHUB_STEP_SUMMARY: 'summary.md', FAIL_ON: 'never', ...env,
    },
    // 用函数截获真实的工作流命令，既不调用 AWS，也不继承本机凭据。
    input: `
      aws() {
        [[ "$AWS_ACCESS_KEY_ID" == "${'b'.repeat(32)}" && "$AWS_SECRET_ACCESS_KEY" == "${'c'.repeat(64)}" ]] || return 1
        echo "mock $*"
        [[ "$*" != *"$FAIL_ON"* ]]
      }
      date() { [[ "$TZ" == "Asia/Shanghai" && "$*" == "+%Y-%m-%d-%s%3N" ]] && echo 2026-12-15-1797264000123; }
      ${sync.steps[1].run}
    `,
  })
  mkdirSync(join(dir, 'installers'))
  for (const name of names.slice(0, 2)) writeFileSync(join(dir, 'installers', name), name)
  const missing = execute()
  assert.notEqual(missing.status, 0)
  assert.doesNotMatch(missing.stdout, /mock /)
  writeFileSync(join(dir, 'installers', names[2]), names[2])
  writeFileSync(join(dir, 'installers', 'unrelated.txt'), 'ignore')
  assert.notEqual(execute({ AWS_SECRET_ACCESS_KEY: '' }).status, 0)
  const invalidHash = execute({ COMMIT_SHA: '../invalid' })
  assert.notEqual(invalidHash.status, 0)
  assert.doesNotMatch(invalidHash.stdout, /mock /)
  const wrongField = execute({ AWS_SECRET_ACCESS_KEY: 'fake-secret' })
  assert.notEqual(wrongField.status, 0)
  assert.match(wrongField.stdout, /API 令牌值/)
  assert.doesNotMatch(wrongField.stdout + wrongField.stderr, /fake-secret|mock /)
  const denied = execute({ FAIL_ON: 'list-objects-v2' })
  assert.notEqual(denied.status, 0)
  assert.match(denied.stdout, /只读检查失败/)
  assert.doesNotMatch(denied.stdout, /put-object/)
  const failed = execute({ FAIL_ON: names[1] })
  assert.notEqual(failed.status, 0)
  assert.equal(failed.stdout.split('mock ').length - 1, 2, failed.stderr + failed.stdout)
  assert.doesNotMatch(failed.stdout, /builds\//)
  const failedIndex = execute({ FAIL_ON: 'builds/' })
  assert.notEqual(failedIndex.status, 0)
  assert.equal(existsSync(summary), false)

  const result = execute({ AWS_ACCESS_KEY_ID: ' ' + 'b'.repeat(32), AWS_SECRET_ACCESS_KEY: 'c'.repeat(64) + '\r\n' })
  assert.equal(result.status, 0, result.stderr)
  const calls = result.stdout.split('\n').filter(line => line.startsWith('mock '))
  assert.equal(calls.length, names.length + 1)
  const links = readFileSync(summary, 'utf8')
  const folder = `${version}-2026-12-15-1797264000123`
  for (const [i, name] of names.entries()) {
    const key = `${folder}/${name}`
    assert.ok(calls[i].includes(`--bucket stablog --key ${key} --body installers/${name}`))
    assert.ok(calls[i].includes('--if-none-match *'))
    assert.ok(links.includes(`https://cdn-stablog.bookflaneur.cn/${key}`))
  }
  const index = calls.at(-1)
  assert.ok(index.includes(`--bucket stablog --key builds/${commit}.json --body build.json`))
  assert.ok(index.includes('--content-type application/json --cache-control no-store'))
  assert.doesNotMatch(index, /--if-none-match/)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8')), {
    commit, version, timestamp: 1797264000123, folder,
  })
  assert.ok(links.includes(`pnpm run sync-version --commit ${commit} --dry-run`))
  assert.doesNotMatch(links + result.stdout + result.stderr, /b{32}|c{64}|unrelated/)
})
