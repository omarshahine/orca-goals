import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { archiveSources, prepareCoverage, readCoverageChunk, consumeCoverageChunk, finishCoverage, maintainCoverage, activeCoverageGaps, scrubCoverage, provenance, pendingCoverageState } from '../lib/coverage.mjs'
import { readState, readVersioned, updateState } from '../lib/state.mjs'
import { writeInHome } from '../lib/files.mjs'
import { redact, scrubDigests, scrubHash } from '../lib/privacy.mjs'
import { dreamTools } from '../lib/tools/dream.mjs'

const at = Date.now()
const sessions = text => [{ id: 'fixture-chat', title: 'Fixture', messages: [{ role: 'user', at, text }] }]

test('privacy: secrets are redacted before archives, chunks and digests are published', () => {
  const w = fakeWorld()
  const secrets = ['https://example.invalid/hooks/' + 'fixture-private-value', 'sk-' + 'fixture'.repeat(5), ['ABCD', '1234', 'EFGH', '5678'].join('-'), 'https://example.invalid/?token=' + 'fixture-private-value']
  const text = secrets.join('\n') + '\napi_key: fixture-private-value'
  archiveSources(w.home, sessions(text), w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const expanded = batch.chunks.map(c => readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env).text).join('')
  const stored = readdirSync(join(w.home, 'mind/coverage/sources')).map(f => readFileSync(join(w.home, 'mind/coverage/sources', f), 'utf8')).join('')
  for (const value of [...secrets, 'fixture-private-value']) { assert.ok(!stored.includes(value)); assert.ok(!expanded.includes(value)) }
  assert.equal(redact('https://example.invalid/docs'), 'https://example.invalid/docs')
})

test('privacy: explicit owner scrubs remove old cached text and digests and survive recollection', () => {
  const w = fakeWorld()
  const secret = 'fixture-private-token'
  archiveSources(w.home, sessions(`Keep ${secret} out of summaries.`), w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  writeInHome(w.home, 'mind/digest/2026-12-01.md', `# Chat digest 2026-12-01\n${secret}`, w.env)
  scrubCoverage(w.home, [secret], w.env)
  assert.ok(!readFileSync(join(w.home, 'mind/digest/2026-12-01.md'), 'utf8').includes(secret))
  assert.ok(!readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env).text.includes(secret))
  for (const f of readdirSync(join(w.home, 'mind/coverage/sources'))) assert.ok(!readFileSync(join(w.home, 'mind/coverage/sources', f), 'utf8').includes(secret))
  archiveSources(w.home, sessions(`Keep ${secret} out of summaries.`), w.env)
  const next = prepareCoverage(w.home, 'study', { env: w.env })
  assert.ok(next.chunks.every(c => !readCoverageChunk(w.home, 'study', next.id, c.id, w.env).text.includes(secret)))
  archiveSources(w.home, sessions('Please scrub "another-fixture-token" from the digest.'), w.env)
  assert.equal(readState(w.home, w.env).coverage.scrubHashes.length, 1)
  scrubCoverage(w.home, ['a private fixture phrase'], w.env)
  archiveSources(w.home, sessions('Keep "a private fixture phrase" out of summaries.'), w.env)
  const phrase = prepareCoverage(w.home, 'ideas', { env: w.env })
  assert.ok(phrase.chunks.every(c => !readCoverageChunk(w.home, 'ideas', phrase.id, c.id, w.env).text.includes('a private fixture phrase')))
})

test('automation chatter never consumes the owner input batch', () => {
  const w = fakeWorld()
  const messages = ['Look-around: check the workspace', 'Tidy-up: clean the context', 'NO_REPLY', 'Repeated MEMORY.md contents: fixture context', '──── From: fixture (status) ────'].map((text, i) => ({ role: 'user', at, text, provenance: i === 4 ? 'agent-mail' : 'automation-prompt' }))
  for (const m of messages) assert.notEqual(provenance(m, {}), 'human-request')
  assert.equal(provenance({ role: 'user', text: 'Please update MEMORY.md contents with this preference.' }, {}), 'human-request')
  assert.equal(provenance({ role: 'user', text: 'Look around the code and explain it.' }, {}), 'human-request')
  archiveSources(w.home, [{ id: 'fixture-chat', messages }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  assert.equal(batch.chunks.length, 0)
  assert.equal(pendingCoverageState(readState(w.home, w.env), 'dream'), false)
})

test('routine scrubbing preserves owner-edited digests and explicit requests remove only the requested text', () => {
  const w = fakeWorld()
  const rel = 'mind/digest/2026-12-01.md'
  const original = '# Chat digest 2026-12-01\nhttps://example.invalid/?token=fixture-value'
  writeInHome(w.home, rel, original, w.env)
  const edited = original + '\nOwner note'
  writeFileSync(join(w.home, rel), edited)
  assert.equal(scrubDigests(w.home, w.env, [], [], { [rel]: scrubHash(original) }), 0)
  assert.equal(readFileSync(join(w.home, rel), 'utf8'), edited)
  scrubCoverage(w.home, ['fixture-value'], w.env)
  assert.ok(readFileSync(join(w.home, rel), 'utf8').endsWith('Owner note'))
  assert.ok(!readFileSync(join(w.home, rel), 'utf8').includes('fixture-value'))
})

test('inline coverage migrates safely and unchanged metadata is shared outside state snapshots', () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind/state'), { recursive: true })
  const coverage = { sources: { fixture: { length: 4, text: 'x'.repeat(100000) } }, jobs: {} }
  writeFileSync(join(w.home, 'mind/state/000000000001.json'), JSON.stringify({ id: 'legacy', state: { version: 1, coverage, paused: true } }))
  assert.deepEqual(readState(w.home, w.env).coverage, coverage)
  for (let i = 0; i < 12; i++) updateState(w.home, s => ({ ...s, counter: i }), w.env)
  assert.deepEqual(readState(w.home, w.env).coverage, coverage)
  assert.equal(readState(w.home, w.env).paused, true)
  const live = readdirSync(join(w.home, 'mind/state')).map(f => readFileSync(join(w.home, 'mind/state', f), 'utf8')).filter(Boolean)
  assert.ok(live.length <= 3)
  assert.ok(live.every(text => text.length < 1000 && !text.includes('sources')))
  // The shared sources part and one manifest: the empty jobs map has no
  // entries, and an unchanged manifest has the same address.
  assert.equal(readdirSync(join(w.home, 'mind/coverage/state')).length, 2)
  const newest = JSON.parse(live.at(-1))
  assert.equal(newest.state.version, 3)
  writeFileSync(join(w.home, `mind/coverage/state/${newest.state.coverageRef}.json`), '{}')
  assert.throws(() => readState(w.home, w.env), /coverage snapshot missing or corrupt/)
})

test('expired unprocessed records are reported once per job without claiming consumption', () => {
  const w = fakeWorld()
  archiveSources(w.home, sessions('Owner context'), w.env, null, { now: at })
  prepareCoverage(w.home, 'dream', { env: w.env, now: at })
  maintainCoverage(w.home, w.env, { now: at + 15 * 86400000 })
  const batch = prepareCoverage(w.home, 'dream', { env: w.env, now: at + 15 * 86400000 })
  assert.ok(batch.gaps.some(g => g.reference === 'coverage:retention'))
  for (const c of batch.chunks) consumeCoverageChunk(w.home, 'dream', batch.id, c.id, w.env)
  assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, true)
  assert.equal(activeCoverageGaps(readState(w.home, w.env), 'dream', at + 15 * 86400000).length, 0)
  assert.ok(activeCoverageGaps(readState(w.home, w.env), 'study', at + 15 * 86400000).length > 0)
})

test('restoring old coverage content publishes fresh parts rather than resurrecting a GC candidate', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: { sources: { fixture: 'first' } } }), w.env)
  const first = readVersioned(w.home, w.env).coverageParts.sources
  updateState(w.home, s => ({ ...s, coverage: { sources: { fixture: 'second' } } }), w.env)
  updateState(w.home, s => ({ ...s, coverage: { sources: { fixture: 'first' } } }), w.env)
  const restored = readVersioned(w.home, w.env).coverageParts.sources
  assert.notEqual(restored, first)
  updateState(w.home, s => ({ ...s, paused: true }), w.env)
  assert.equal(readVersioned(w.home, w.env).coverageParts.sources, restored)
})

test('multiple report checkpoints share one run file and preserve owner edits', () => {
  const w = fakeWorld()
  const tools = Object.fromEntries(dreamTools({ ...w, session: {} }).map(t => [t.name, t.handler]))
  const first = tools.run_report({ job: 'dream', status: 'failed', summary: 'First checkpoint' })
  const second = tools.run_report({ job: 'dream', status: 'failed', summary: 'Second checkpoint' })
  assert.equal(second.report, first.report)
  const text = readFileSync(join(w.home, first.report), 'utf8')
  assert.ok(text.includes('First checkpoint') && text.includes('Second checkpoint'))
  writeFileSync(join(w.home, first.report), text + '\nOwner note')
  const third = tools.run_report({ job: 'dream', status: 'failed', summary: 'Third checkpoint' })
  assert.notEqual(third.report, first.report)
  assert.ok(readFileSync(join(w.home, first.report), 'utf8').endsWith('Owner note'))
})
