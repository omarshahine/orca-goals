import assert from 'node:assert/strict'
import { test } from 'node:test'
import { performance } from 'node:perf_hooks'
import { readdirSync, utimesSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { scrubContext, scrubHash, redactHashes } from '../lib/privacy.mjs'
import { collectCoverageParts, readState, readVersioned, updateState } from '../lib/state.mjs'

// A linear-time guard that holds under load: a quadratic scan grows about
// 100x from 30k to 300k characters, a linear one about 10x. Each size takes
// the fastest of five runs, and the absolute bound is generous.
test('round 4: 300k punctuation and mixed runs scan in linear time', t => {
  const w = fakeWorld()
  const context = scrubContext(w.home, [scrubHash('fixture-unmatched')], w.env)
  const samples = [
    ['dashes', n => '-'.repeat(n)],
    ['dots', n => '.'.repeat(n)],
    ['pluses', n => '+'.repeat(n)],
    ['mixed punctuation', n => '-.+'.repeat(n / 3)],
    ['mixed words', n => 'a+'.repeat(n / 2)],
  ]
  redactHashes('warmup -.+ a+a+', context.rules, true, context.fingerprint)
  // The fastest of five runs ignores GC pauses and load from parallel tests;
  // a quadratic scan stays slow on every run.
  const fastest = text => {
    const runs = []
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      const result = redactHashes(text, context.rules, true, context.fingerprint)
      runs.push(performance.now() - start)
      assert.equal(result, text)
    }
    return Math.min(...runs)
  }
  for (const [label, make] of samples) {
    const small = fastest(make(30000))
    const large = fastest(make(300000))
    const ratio = large / Math.max(small, 0.5)
    t.diagnostic(`${label}: ${small.toFixed(2)} ms for 30k, ${large.toFixed(2)} ms for 300k (x${ratio.toFixed(1)})`)
    assert.ok(ratio < 40, `${label}: 300k took x${ratio.toFixed(1)} the 30k time`)
    assert.ok(large < 2000, `${label}: ${large.toFixed(2)} ms`)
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
  updateState(w.home, s => ({ ...s, coverage: { sources: { fixture: { length: 10 } }, transport: {} } }), w.env)
  const initial = readVersioned(w.home, w.env)
  const shared = initial.coverageParts.sources
  const orphan = initial.coverageParts.transport
  assert.ok(shared && orphan)
  const dir = join(w.home, 'mind/coverage/state')
  const stale = new Date(Date.now() - 2 * 3600000)
  for (let i = 0; i < 70; i++) {
    for (const file of readdirSync(dir)) utimesSync(join(dir, file), stale, stale)
    updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, transport: { revision: i } } }), w.env)
  }
  collectCoverageParts(w.home, w.env, { force: true })
  assert.equal(existsSync(join(dir, `${shared}.json`)), true)
  assert.equal(existsSync(join(dir, `${orphan}.json`)), false)
  assert.equal(readVersioned(w.home, w.env).coverageParts.sources, shared)
  assert.equal(readState(w.home, w.env).coverage.transport.revision, 69)
})
