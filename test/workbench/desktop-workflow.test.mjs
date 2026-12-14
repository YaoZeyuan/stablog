import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parse } from 'yaml'

const file = new URL('../../.github/workflows/desktop.yml', import.meta.url)
const workflow = parse(readFileSync(file, 'utf8'))
const { build } = workflow.jobs
const { steps } = build

test('每次推送 master、推送 desktop-v 标签或手动运行时，独立构建三种桌面安装包', () => {
  assert.deepEqual(workflow.on, {
    workflow_dispatch: null,
    push: { branches: ['master'], tags: ['desktop-v*'] },
  })
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.deepEqual(Object.keys(workflow.jobs), ['build'])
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
  assert.match(summary.run, /website\/public\/version\.json/)
  assert.match(summary.run, /downloads\.%s/)
  assert.doesNotMatch(summary.run, /sha512|publishedAt|JSON 片段/)
})
