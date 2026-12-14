import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { githubDownloadUrl } from '../../script/github-release.mjs'

const version = '4.0.1-beta.2'
const name = 'dsh-plugin-stablog-' + version + '.tgz'
const url = 'https://github.com/YaoZeyuan/stablog/releases/download/v' + version + '/' + name
const endpoint = 'https://api.github.com/repos/YaoZeyuan/stablog/releases/tags/v' + version
const release = { tag_name: 'v' + version, assets: [{ name, state: 'uploaded', browser_download_url: url }] }
const bytes = Buffer.from('same archive as npm')
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')

test('按版本定位已公开的 GitHub 附件，下载结果需与 npm SHA-512 相符', async () => {
  const requests = []
  const download = await githubDownloadUrl(version, integrity, async input => {
    requests.push(input)
    return input === endpoint ? Response.json(release) : new Response(bytes)
  })
  assert.deepEqual(requests, [endpoint, url])
  assert.equal(download, url)
})

test('未发布、无附件、草稿、版本不对或外站链接均不请求附件', async () => {
  for (const entry of [
    null, { ...release, assets: [] }, { ...release, draft: true }, { ...release, tag_name: 'v4.0.0' },
    { ...release, assets: [{ ...release.assets[0], browser_download_url: 'https://example.org/' + name }] },
  ]) {
    const calls = []
    const download = await githubDownloadUrl(version, integrity, async input => {
      calls.push(input)
      return entry ? Response.json(entry) : new Response('', { status: 404 })
    })
    assert.equal(download, undefined)
    assert.deepEqual(calls, [endpoint])
  }
})

test('附件内容不符或 GitHub 暂不可用时不生成下载链接', async t => {
  const warning = t.mock.method(console, 'warn', () => {})
  for (const fetcher of [
    async () => { throw new Error('offline') },
    async () => new Response('', { status: 403 }),
    async input => input === endpoint ? Response.json(release) : new Response('wrong file'),
  ]) {
    assert.equal(await githubDownloadUrl(version, integrity, fetcher), undefined)
  }
  assert.equal(warning.mock.callCount(), 3)
})
