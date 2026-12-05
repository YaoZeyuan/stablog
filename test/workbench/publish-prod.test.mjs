import assert from 'node:assert/strict'
import test from 'node:test'
import { planProdRelease } from '../../script/publish-prod.mjs'

const published = {
  versions: { '3.9.2': {}, '4.0.0-beta.1': {}, '4.0.0-beta.7': {} },
  tags: { beta: '4.0.0-beta.7', latest: '3.9.2' },
}

test('promotes the local beta to its corresponding stable version', () => {
  assert.deepEqual(planProdRelease('4.0.0-beta.7', published), { version: '4.0.0', alreadyPublished: false })
  assert.deepEqual(planProdRelease('4.0.0-beta.1', {
    ...published, tags: { ...published.tags, latest: '4.0.0-beta.7' },
  }), { version: '4.0.0', alreadyPublished: false })
})

test('retries the same stable version and detects a completed publication', () => {
  assert.deepEqual(planProdRelease('4.0.0', published), { version: '4.0.0', alreadyPublished: false })
  assert.deepEqual(planProdRelease('4.0.0', {
    versions: { ...published.versions, '4.0.0': {} },
    tags: { ...published.tags, latest: '4.0.0' },
  }), { version: '4.0.0', alreadyPublished: true })
})

test('refuses to move latest backwards or silently retag a published stable version', () => {
  const newer = { ...published, tags: { ...published.tags, latest: '4.10.0' } }
  assert.throws(() => planProdRelease('4.9.0-beta.7', newer), /更高的版本/)
  assert.throws(() => planProdRelease('4.0.0-beta.1', {
    ...published, versions: { ...published.versions, '4.0.0': {} },
  }), /已存在正式版/)
})

test('refuses unsupported prerelease labels and invalid numeric components', () => {
  for (const version of ['4.0.0-rc.1', '4.0.0-beta.0', '4.00.0', '4.0']) {
    assert.throws(() => planProdRelease(version, published), /版本必须/)
  }
})
