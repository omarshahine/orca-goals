import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { archiveSources, prepareCoverage, readCoverageChunk, consumeCoverageChunk, finishCoverage, maintainCoverage, scrubCoverage, writeCoverageDigest } from '../lib/coverage.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { writeInHome } from '../lib/files.mjs'
import { redact, scrubHash } from '../lib/privacy.mjs'

const now = new Date()
const sessions = text => [{ id: 'fixture-chat', title: 'Fixture', messages: [{ role: 'user', at: now.getTime(), text }] }]
const source = w => Object.values(readState(w.home, w.env).coverage.sources)[0]
const command = (w, input) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/scrub-digests.mjs', import.meta.url))], { input: JSON.stringify({ home: w.home, ...input }), encoding: 'utf8', env: { ...process.env, ...w.env } })

test('P1: normal conversation never authorizes a scrub; the explicit command previews and binds apply', () => {
  const w = fakeWorld()
  const ordinary = ["Don't forget to call the vet, she's expecting it", 'Please forget the "weekly review" idea', 'Please scrub "fixture phrase" from the digest', 'Can you explain how to redact "fixture phrase"?']
  const digestRel = 'mind/digest/2026-12-01.md'
  const original = '# Chat digest 2026-12-01\nweekly review and fixture phrase\nOwner annotation'
  writeInHome(w.home, digestRel, original, w.env)
  for (const text of ordinary) archiveSources(w.home, sessions(text), w.env)
  assert.equal(readFileSync(join(w.home, digestRel), 'utf8'), original)
  assert.equal(readState(w.home, w.env).coverage.scrubHashes, undefined)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const read = batch.chunks.map(c => readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env).text).join('')
  for (const text of ordinary) assert.ok(read.includes(text))
  archiveSources(w.home, sessions('Another owner note').map(s => ({ ...s, title: 'A fixture phrase title' })), w.env)

  const preview = command(w, { values: ['fixture phrase'] })
  assert.equal(preview.status, 0, preview.stderr)
  const plan = JSON.parse(preview.stdout)
  assert.ok(plan.changes.some(c => c.rel === digestRel && c.ranges.length))
  assert.ok(plan.changes.some(c => c.rel === 'mind/coverage/state' && c.field.endsWith('.title')))
  assert.ok(!preview.stdout.includes('fixture phrase'))
  assert.equal(readFileSync(join(w.home, digestRel), 'utf8'), original)
  assert.equal(readState(w.home, w.env).coverage.scrubHashes.length, 0)
  writeFileSync(join(w.home, digestRel), original + '\nAnother owner annotation')
  assert.equal(command(w, { values: ['fixture phrase'], apply: plan.preview }).status, 1)
  assert.ok(readFileSync(join(w.home, digestRel), 'utf8').includes('fixture phrase'))
  const fresh = JSON.parse(command(w, { hashes: plan.hashes }).stdout)
  assert.equal(command(w, { hashes: plan.hashes, apply: fresh.preview }).status, 0)
  const after = readFileSync(join(w.home, digestRel), 'utf8')
  assert.ok(!after.includes('fixture phrase'))
  assert.ok(after.includes('weekly review') && after.includes('Another owner annotation'))
  assert.ok(Object.values(readState(w.home, w.env).coverage.sources).some(s => s.title === 'A ************** title'))
  assert.ok(!JSON.stringify(readState(w.home, w.env).coverage.scrubHashes).includes('fixture phrase'))
})

test('P2a: collection and legacy masking preserve identical offsets across recollection', () => {
  const w = fakeWorld()
  const text = 'x'.repeat(300) + ' api_key: fixture-private-value ' + 'y'.repeat(300)
  archiveSources(w.home, sessions(text), w.env)
  const metadata = source(w)
  assert.equal(metadata.length, text.length)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env, maxChunks: 1, chunkSize: 256 })
  const first = batch.chunks[0]
  consumeCoverageChunk(w.home, 'dream', batch.id, first.id, w.env)
  finishCoverage(w.home, 'dream', batch.id, w.env)
  archiveSources(w.home, sessions(text), w.env)
  assert.equal(source(w).length, text.length)
  assert.equal(source(w).id, metadata.id)
  const next = prepareCoverage(w.home, 'dream', { env: w.env })
  assert.equal(next.chunks.map(c => readCoverageChunk(w.home, 'dream', next.id, c.id, w.env).text).join(''), redact(text, [], true).slice(first.to))
})

test('P2b: reclassification preserves live pending ranges and receipts until their report commits', () => {
  const w = fakeWorld()
  archiveSources(w.home, sessions('Owner fixture note'), w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const metadata = source(w)
  const text = '[Orca: fixture.]'.padEnd(metadata.length, ' ')
  writeFileSync(join(w.home, `mind/coverage/sources/${metadata.archive}.json`), JSON.stringify({ text }))
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: { ...s.coverage.sources, [metadata.id]: { ...metadata, classifierVersion: 0, hash: scrubHash(JSON.stringify(text)) } } } }), w.env)
  consumeCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env)
  const receipts = readState(w.home, w.env).coverage.runReceipts
  maintainCoverage(w.home, w.env)
  let coverage = readState(w.home, w.env).coverage
  assert.equal(coverage.jobs.dream.pending, batch.id)
  assert.deepEqual(coverage.runReceipts, receipts)
  assert.equal(coverage.sources[metadata.id].provenance, 'system-context')
  assert.equal(readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env).text, text)
  assert.equal(prepareCoverage(w.home, 'study', { env: w.env }).chunks.length, 0)
  assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, true)
  maintainCoverage(w.home, w.env)
  coverage = readState(w.home, w.env).coverage
  assert.equal(coverage.sources[metadata.id], undefined)
})

test('P2c: a corrupt blob remains untrusted after scrub maintenance', () => {
  const w = fakeWorld()
  archiveSources(w.home, sessions('Original source'), w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const metadata = source(w)
  const corrupt = JSON.stringify({ text: 'api_key: fixture-tampered-value' })
  const path = join(w.home, `mind/coverage/sources/${metadata.archive}.json`)
  writeFileSync(path, corrupt)
  scrubCoverage(w.home, ['fixture-tampered-value'], w.env)
  assert.equal(source(w).hash, metadata.hash)
  assert.equal(source(w).archive, metadata.archive)
  assert.equal(readFileSync(path, 'utf8'), corrupt)
  assert.throws(() => readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env), /missing or changed/)
})

test('P2d: maintained digest hashes stay current and consumed digests can still compact', () => {
  const w = fakeWorld()
  const written = writeCoverageDigest(w.home, 'dream', 0, { sessions: sessions('Owner source'), now, env: w.env })
  const legacy = '# Chat digest\napi_key: fixture-private-value\n' + 'Context '.repeat(1000)
  writeInHome(w.home, written.rel, legacy, w.env)
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, batches: { ...s.coverage.batches, [written.coverage]: { ...s.coverage.batches[written.coverage], digest: { rel: written.rel, hash: scrubHash(legacy) } } } } }), w.env)
  maintainCoverage(w.home, w.env)
  const batch = readState(w.home, w.env).coverage.batches[written.coverage]
  const after = readFileSync(join(w.home, written.rel), 'utf8')
  assert.ok(!after.includes('fixture-private-value'))
  assert.equal(batch.digest.hash, scrubHash(after))
  for (const c of batch.chunks) consumeCoverageChunk(w.home, 'dream', batch.id, c.id, w.env)
  assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, true)
  assert.match(readFileSync(join(w.home, written.rel), 'utf8'), /^# Consumed chat digest/)
})

test('P2e: explicit scrub preview includes retained backfill digests', () => {
  const w = fakeWorld()
  const rel = 'mind/digest/backfill-study.md'
  writeInHome(w.home, rel, '# Chat digest\nfixture-backfill-secret\nOwner annotation', w.env)
  const plan = JSON.parse(command(w, { values: ['fixture-backfill-secret'] }).stdout)
  assert.ok(plan.changes.some(c => c.rel === rel))
  assert.equal(command(w, { values: ['fixture-backfill-secret'], apply: plan.preview }).status, 0)
  const after = readFileSync(join(w.home, rel), 'utf8')
  assert.ok(!after.includes('fixture-backfill-secret'))
  assert.ok(after.endsWith('Owner annotation'))
})
