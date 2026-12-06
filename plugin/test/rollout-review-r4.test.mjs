import assert from 'node:assert/strict'
import { test } from 'node:test'
import { performance } from 'node:perf_hooks'
import { readdirSync, utimesSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { scrubContext, scrubHash, redactHashes } from '../lib/privacy.mjs'
import { readState, readVersioned, updateState } from '../lib/state.mjs'

test('round 4: 300k punctuation and mixed runs finish below 100 ms', t => {
  const w = fakeWorld()
  const context = scrubContext(w.home, [scrubHash('fixture-unmatched')], w.env)
  const samples = [
    ['dashes', '-'.repeat(300000)],
    ['dots', '.'.repeat(300000)],
    ['pluses', '+'.repeat(300000)],
    ['mixed punctuation', '-.+'.repeat(100000)],
    ['mixed words', 'a+'.repeat(150000)],
  ]
  redactHashes('warmup -.+ a+a+', context.rules, true, context.fingerprint)
  for (const [label, text] of samples) {
    const start = performance.now()
    const result = redactHashes(text, context.rules, true, context.fingerprint)
    const elapsed = performance.now() - start
    assert.equal(result, text)
    assert.ok(elapsed < 100, `${label}: ${elapsed.toFixed(2)} ms`)
    t.diagnostic(`${label}: ${elapsed.toFixed(2)} ms for ${text.length} characters`)
  }
})

test('round 4: scanner preserves the existing short-input token shapes', () => {
  // This reference is used only on short fixtures, never on adversarial runs.
  const reference = /https?:\/\/[^\s<>"'`(),;]+|[\p{L}\p{N}_+.-]+@[\p{L}\p{N}.-]+|[\p{L}\p{N}_]+(?:[-.][\p{L}\p{N}_]+)*/gu
  const fixtures = [
    'word fixture-id-123 a.b a..b a--b a+b a_1',
    'fixture+tag@example.com +.-@--. a@b_c@d a@b+c@d',
    'https://example.invalid/a?q=x&y=z abc+https://example.invalid/a -https://example.invalid/b',
    'abc.https://example.invalid/a HTTP://example.invalid/a http://fixture@example.com',
    'http:// https://, http:/// https://<a> -http://;',
    'éclair 東京 𐐀-𐐁 😀 α+β@γ.δ e\u0301 a@_b',
    '--..++ -a- .a. a.b--c...d _+_ a@.b a@b..',
  ]
  let seed = 17
  const alphabet = 'ab09_+.-@:/?=(),; '
  for (let sample = 0; sample < 200; sample++) {
    let text = ''
    for (let i = 0; i < 80; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; text += alphabet[seed % alphabet.length] }
    fixtures.push(text)
  }
  for (const text of fixtures) {
    const expected = [...new Set([...text.matchAll(reference)].map(m => m[0]))]
    const actual = []
    redactHashes(text, [{ algorithm: 'hmac-sha256', input: 'text', hash: 'f'.repeat(64) }], true, value => { actual.push(value); return '0'.repeat(64) })
    assert.deepEqual(actual, expected, text)
  }
})

test('round 4: coverage-part GC preserves shared parts and removes aged orphans', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: { sources: { fixture: { length: 10 } }, jobs: {} } }), w.env)
  const initial = readVersioned(w.home, w.env)
  const shared = initial.coverageParts.sources
  const orphan = initial.coverageParts.jobs
  const dir = join(w.home, 'mind/coverage/state')
  const stale = new Date(Date.now() - 2 * 3600000)
  for (let i = 0; i < 70; i++) {
    for (const file of readdirSync(dir)) utimesSync(join(dir, file), stale, stale)
    updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, jobs: { revision: i } } }), w.env)
  }
  assert.equal(existsSync(join(dir, `${shared}.json`)), true)
  assert.equal(existsSync(join(dir, `${orphan}.json`)), false)
  assert.equal(readVersioned(w.home, w.env).coverageParts.sources, shared)
  assert.equal(readState(w.home, w.env).coverage.jobs.revision, 69)
})
