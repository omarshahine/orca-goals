import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, readdirSync, statSync, renameSync, existsSync } from 'node:fs'
import { createHmac } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { archiveSources, prepareCoverage, readCoverageChunk, scrubCoverage, maintainCoverage, writeCoverageDigest } from '../lib/coverage.mjs'
import { scrubHash } from '../lib/privacy.mjs'
import { readState, updateState } from '../lib/state.mjs'

const SCRUB_KEY_PATH = 'mind/privacy/scrub.key'
const sessions = text => [{ id: 'fixture-chat', messages: [{ role: 'user', at: Date.now(), text }] }]

test('round 2: owner removals match embedded values throughout recollected text and digests', () => {
  const w = fakeWorld()
  const value = 'fixture-embedded-value'
  scrubCoverage(w.home, [value], w.env)
  const text = `key=${value}; https://example.invalid/a/${value} prefix${value}suffix ${value}${value}`
  const written = writeCoverageDigest(w.home, 'dream', 0, { sessions: sessions(text), env: w.env })
  assert.ok(!readFileSync(written.path, 'utf8').includes(value))
  const batch = prepareCoverage(w.home, 'study', { env: w.env })
  const masked = batch.chunks.map(c => readCoverageChunk(w.home, 'study', batch.id, c.id, w.env).text).join('')
  assert.equal(masked.length, text.length)
  assert.ok(!masked.includes(value))
  assert.ok(masked.includes(`key=${'*'.repeat(value.length)}`))
  for (const file of readdirSync(join(w.home, 'mind/coverage/sources'))) assert.ok(!readFileSync(join(w.home, 'mind/coverage/sources', file), 'utf8').includes(value))
})

test('round 2: command regressions also run with the plugin directory as cwd', () => {
  const plugin = fileURLToPath(new URL('../', import.meta.url))
  const file = fileURLToPath(new URL('./rollout-review-r1.test.mjs', import.meta.url))
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--test', '--test-name-pattern=P1: normal|P2e:', file], { cwd: plugin, env, encoding: 'utf8', timeout: 60000 })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /P1: normal conversation/)
  assert.match(result.stdout, /P2e:/)
})

test('round 2: short-value fingerprints use distinct local HMAC keys with private file permissions', () => {
  const value = 'teal'
  const a = fakeWorld(), b = fakeWorld()
  scrubCoverage(a.home, [value], a.env)
  scrubCoverage(b.home, [value], b.env)
  const rule = readState(a.home, a.env).coverage.scrubHashes[0]
  assert.equal(rule.algorithm, 'hmac-sha256')
  assert.equal(rule.input, 'text')
  assert.ok(rule.hash !== scrubHash(value))
  assert.ok(rule.hash !== readState(b.home, b.env).coverage.scrubHashes[0].hash)
  const keyPath = join(a.home, SCRUB_KEY_PATH)
  if (process.platform !== 'win32') assert.equal(statSync(keyPath).mode & 0o777, 0o600)
  const expected = createHmac('sha256', readFileSync(keyPath)).update('orca-goals-scrub-v1\0text\0').update(value).digest('hex')
  assert.ok(rule.hash === expected)
  assert.ok(!JSON.stringify(readState(a.home, a.env).coverage.scrubHashes).includes(value))
})

for (const withLength of [true, false]) test(`round 2: legacy SHA rules migrate without plaintext and keep ${withLength ? 'embedded' : 'whole-token'} matches (${withLength ? 'length' : 'hash-only'})`, () => {
  const w = fakeWorld()
  const value = 'leaf'
  const legacy = scrubHash(value)
  updateState(w.home, s => ({ ...s, coverage: { scrubHashes: [withLength ? { hash: legacy, length: value.length } : legacy] } }), w.env)
  maintainCoverage(w.home, w.env)
  const rules = readState(w.home, w.env).coverage.scrubHashes
  assert.equal(rules[0].algorithm, 'hmac-sha256')
  assert.equal(rules[0].input, 'sha256')
  assert.ok(!JSON.stringify(rules).includes(legacy))
  assert.ok(!JSON.stringify(rules).includes(value))
  archiveSources(w.home, sessions(withLength ? `x=${value}suffix` : `x=${value} suffix`), w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  assert.equal(readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env).text, withLength ? 'x=****suffix' : 'x=**** suffix')
})

test('round 2: losing the private key fails closed instead of silently rotating it', () => {
  const w = fakeWorld()
  scrubCoverage(w.home, ['fixture-secret-value'], w.env)
  const keyPath = join(w.home, SCRUB_KEY_PATH)
  assert.equal(existsSync(keyPath), true)
  renameSync(keyPath, `${keyPath}.saved`)
  assert.throws(() => archiveSources(w.home, sessions('key=fixture-secret-value'), w.env), /scrub key is missing/)
  assert.equal(existsSync(keyPath), false)
})
