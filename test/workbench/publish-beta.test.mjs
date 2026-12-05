import assert from 'node:assert/strict'
import test from 'node:test'
import { nextBetaVersion } from '../../script/publish-beta.mjs'

test('first publication and retries use the beta already committed locally', () => {
  assert.equal(nextBetaVersion('4.0.0-beta.1', []), '4.0.0-beta.1')
  assert.equal(nextBetaVersion('4.0.0-beta.3', ['4.0.0-beta.1', '4.0.0-beta.2']), '4.0.0-beta.3')
})

test('increments past every published beta for the same base version', () => {
  assert.equal(nextBetaVersion('4.0.0-beta.1', [
    '4.0.0-beta.2',
    '4.0.0-beta.10',
    '4.0.0-beta.9',
    '4.0.0',
    '4.1.0-beta.20',
    '4.0.0-alpha.30',
  ]), '4.0.0-beta.11')
})

test('the beta command refuses a stable or non-beta manifest', () => {
  assert.throws(() => nextBetaVersion('4.0.0', []), /beta/)
  assert.throws(() => nextBetaVersion('4.0.0-rc.1', []), /beta/)
})
