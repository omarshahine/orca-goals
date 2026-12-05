import assert from 'node:assert/strict'
import { test } from 'node:test'
import { archiveSources, prepareCoverage, readCoverageChunk, consumeCoverageChunk, finishCoverage } from '../lib/coverage.mjs'
import { fakeWorld } from './helpers.mjs'
const old = Date.parse('2026-12-01T09:00:00Z')
const fresh = Date.parse('2026-12-04T09:00:00Z')
const sources = () => [{ id: 'old-chat', title: 'Old backlog', lastActivityAt: old, messages: [{ at: old, role: 'user', text: 'O'.repeat(120000) }] }, { id: 'new-chat', title: 'Recent request', lastActivityAt: fresh, messages: [{ at: fresh, role: 'user', text: 'A recent request must be seen now.' }] }]

test('old backlog cannot starve recent text and full available clipped text is expandable', () => {
  const w = fakeWorld()
  archiveSources(w.home, sources(), w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env, maxChunks: 4, chunkSize: 4000 })
  const texts = batch.chunks.map(c => readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env).text)
  assert.ok(texts.some(t => t.includes('A recent request')))
  assert.ok(texts.some(t => t.startsWith('OOOO')))
  assert.ok(batch.backlog.characters > 100000)
  assert.equal(batch.chunks.reduce((n, c) => n + c.to - c.from, 0), texts.join('').length)
})

test('only consumed chunks advance coverage; other jobs have independent receipts', () => {
  const w = fakeWorld()
  archiveSources(w.home, sources(), w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env, maxChunks: 4 })
  assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, false)
  for (const chunk of batch.chunks) consumeCoverageChunk(w.home, 'dream', batch.id, chunk.id, w.env)
  assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, true)
  assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, true)
  const study = prepareCoverage(w.home, 'study', { sinceMs: 0, env: w.env, maxChunks: 4 })
  assert.ok(study.chunks.some(c => c.source === batch.chunks[0].source && c.from === 0))
})

test('agent mail and automation prompts are never labeled owner speech', () => {
  const w = fakeWorld()
  archiveSources(w.home, [{ id: 'home', title: 'Home', automationPrompt: 'Run a scheduled fixture.', lastActivityAt: fresh, messages: [{ at: fresh, role: 'user', text: '──── From: RUN:EXAMPLE (status) ────\nAgent mail, not an owner request.' }, { at: fresh, role: 'user', text: 'Please review the next issue.' }, { at: fresh, role: 'user', text: 'Run a scheduled fixture.' }, { at: fresh, role: 'user', text: '<system-reminder>Runtime context</system-reminder>' }] }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  const expanded = batch.chunks.map(c => readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env))
  assert.equal(expanded.find(c => c.text.includes('Agent mail')).provenance, 'agent-mail')
  assert.equal(expanded.find(c => c.text.includes('Please review')).provenance, 'human-request')
  assert.equal(expanded.find(c => c.text.includes('scheduled fixture')).provenance, 'automation-prompt')
  assert.equal(expanded.find(c => c.text.includes('Runtime context')).provenance, 'system-context')
})

test('partial consumption and failed reports retain exact pending ranges; all ranges eventually drain', () => {
  const w = fakeWorld()
  archiveSources(w.home, [sources()[0]], w.env)
  let observed = ''
  for (let pass = 0; pass < 40; pass++) {
    const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env, maxChunks: 2 })
    if (!batch.chunks.length) break
    const first = batch.chunks[0]
    consumeCoverageChunk(w.home, 'dream', batch.id, first.id, w.env)
    assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, batch.chunks.length === 1)
    for (const chunk of batch.chunks) {
      observed += readCoverageChunk(w.home, 'dream', batch.id, chunk.id, w.env).text
      consumeCoverageChunk(w.home, 'dream', batch.id, chunk.id, w.env)
    }
    assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, true)
  }
  assert.equal(observed, sources()[0].messages[0].text)
})

test('a superseded batch cannot move coverage for a later batch', () => {
  const w = fakeWorld()
  archiveSources(w.home, [sources()[0]], w.env)
  const oldBatch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env, maxChunks: 2 })
  for (const c of oldBatch.chunks) consumeCoverageChunk(w.home, 'dream', oldBatch.id, c.id, w.env)
  archiveSources(w.home, [sources()[1]], w.env)
  const next = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env, maxChunks: 2 })
  assert.notEqual(next.id, oldBatch.id)
  assert.throws(() => finishCoverage(w.home, 'dream', oldBatch.id, w.env), /superseded/)
})

test('source windows marked limited remain visible as history gaps after available chunks finish', () => {
  const w = fakeWorld()
  archiveSources(w.home, [{ ...sources()[1], limited: true }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  for (const c of batch.chunks) consumeCoverageChunk(w.home, 'dream', batch.id, c.id, w.env)
  finishCoverage(w.home, 'dream', batch.id, w.env)
  const after = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  assert.equal(after.chunks.length, 0)
  assert.equal(after.gaps.length, 1)
})

test('digest tools require complete chunk reads before receipts and bind them to each job', async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const w = fakeWorld()
  archiveSources(w.home, sources(), w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  const tools = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  const args = { job: 'dream', batch: batch.id, chunk: batch.chunks[0].id }
  assert.throws(() => tools.digest_consume(args), /read this complete chunk/)
  assert.ok(tools.digest_read(args).text)
  assert.equal(tools.digest_consume(args).consumed, true)
  assert.throws(() => tools.digest_consume({ ...args, job: 'study' }), /read this complete chunk/)
})

test('Unicode message ranges retain every code unit without splitting surrogate pairs', () => {
  const w = fakeWorld()
  const text = '  ' + '😀'.repeat(800) + '\nend\n'
  archiveSources(w.home, [{ ...sources()[0], messages: [{ at: old, role: 'user', text }] }], w.env)
  let all = ''
  for (let n = 0; n < 10; n++) {
    const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env, chunkSize: 257, maxChunks: 2 })
    if (!batch.chunks.length) break
    for (const c of batch.chunks) {
      const part = readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env).text
      assert.doesNotMatch(part, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
      all += part
      consumeCoverageChunk(w.home, 'dream', batch.id, c.id, w.env)
    }
    finishCoverage(w.home, 'dream', batch.id, w.env)
  }
  assert.equal(all, text)
})

test('failed and incomplete reports cannot commit coverage or reserve a notification slot', async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const { readState } = await import('../lib/state.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [sources()[1]], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  const tools = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  assert.throws(() => tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Incomplete', coverage_batch: batch.id, message: { kind: 'repair', subject: 'Example', body: 'Example review.' } }), /consume every selected/)
  assert.equal(readState(w.home, w.env).deliveryReservation, undefined)
  for (const c of batch.chunks) {
    tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id })
    tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id })
  }
  tools.run_report({ job: 'dream', status: 'failed', summary: 'No verified result', coverage_batch: batch.id })
  assert.equal(readState(w.home, w.env).coverage.jobs.dream.offsets[batch.chunks[0].source], undefined)
  tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Processed', coverage_batch: batch.id })
  assert.equal(readState(w.home, w.env).coverage.jobs.dream.offsets[batch.chunks[0].source], batch.chunks[0].to)
})

test('replaying a finished batch cannot consume a newer pending collection marker', async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const { updateState, readState } = await import('../lib/state.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [sources()[1]], w.env)
  const oldBatch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  for (const c of oldBatch.chunks) consumeCoverageChunk(w.home, 'dream', oldBatch.id, c.id, w.env)
  finishCoverage(w.home, 'dream', oldBatch.id, w.env)
  updateState(w.home, s => ({ ...s, watermarks: { dream: 42 }, pendingActivity: { dream: 84 } }), w.env)
  const tools = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Repeated report', coverage_batch: oldBatch.id })
  assert.equal(readState(w.home, w.env).watermarks.dream, 42)
  assert.equal(readState(w.home, w.env).pendingActivity.dream, 84)
})

test('legacy reporting stays compatible while missing consumption receipts remain visible and runnable', async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const { fakeOrca, fakeSession } = await import('./helpers.mjs')
  const { runPrecheck } = await import('../lib/precheck.mjs')
  const { jobHealth } = await import('../lib/health.mjs')
  const { readState } = await import('../lib/state.mjs')
  const w = fakeWorld()
  fakeSession(w).add({ type: 'user', timestamp: new Date(fresh).toISOString(), message: { content: 'Consider a new owner request.' } })
  const orca = fakeOrca({ chats: [{ id: 'home', title: 'Home', lastActivityAt: fresh }] })
  const first = await runPrecheck({ ...w, orca, job: 'dream', now: new Date(fresh + 1000) })
  const tools = Object.fromEntries(allTools({ ...w, clock: () => new Date(fresh + 2000) }).map(t => [t.name, t.handler]))
  tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Legacy report' })
  assert.equal(readState(w.home, w.env).watermarks.dream, fresh)
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'unread_backlog')
  const second = await runPrecheck({ ...w, orca, job: 'dream', now: new Date(fresh + 3000) })
  assert.equal(second.run, true)
  assert.equal(second.reason, 'unconsumed coverage')
  assert.equal(second.digest.coverage, first.digest.coverage)
  const batch = tools.digest_read({ job: 'dream' })
  for (const c of batch.chunks) {
    tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id })
    tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id })
  }
  tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Processed', coverage_batch: batch.id })
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'no_change')
  assert.equal((await runPrecheck({ ...w, orca, job: 'dream', now: new Date(fresh + 4000) })).run, false)
})

test('agent-neutral collection keeps full available message text and flags bounded history', async () => {
  const { collectFromOrca } = await import('../lib/digest.mjs')
  const { fakeOrca } = await import('./helpers.mjs')
  const id = 'dddddddd-0000-4000-8000-000000000001'
  const orca = fakeOrca({ chats: [{ id, title: 'Home', lastActivityAt: fresh }] })
  const text = '  ' + 'available text '.repeat(1000) + '\n'
  orca.state.reads[id] = { limited: true, entries: [{ kind: 'message', role: 'user', text }] }
  const sessions = await collectFromOrca(orca, 'Testbot', 0, { fullText: true, fair: true })
  assert.equal(sessions[0].messages[0].text, text)
  const w = fakeWorld()
  archiveSources(w.home, sessions, w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  assert.equal(batch.gaps.length, 1)
  assert.equal(batch.available.characters, text.length)
  const expanded = readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env)
  assert.equal(expanded.eventAt, null)
  assert.equal(expanded.activityAt, fresh)
  assert.equal(expanded.timeBasis, 'chat-activity')
})

test('a legacy pending backfill migrates as job-bound unverified context without losing its text', async () => {
  const { fakeOrca, BOT_ID } = await import('./helpers.mjs')
  const { writeInHome } = await import('../lib/files.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { updateState } = await import('../lib/state.mjs')
  const { runPrecheck } = await import('../lib/precheck.mjs')
  const { selectedChunks } = await import('./coverage-helpers.mjs')
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'copilot' }))
  const text = '# Legacy backfill\n\n- the owner: Previously prepared available text.\n'
  writeInHome(w.home, 'mind/digest/backfill-dream.md', text, w.env)
  updateState(w.home, s => ({ ...s, backfill: { dream: { pending: fresh - 1000, at: fresh, holdFrom: null } } }), w.env)
  const orca = fakeOrca({ chats: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'Home', lastActivityAt: fresh - 1000 }] })
  await runPrecheck({ ...w, orca, job: 'dream', now: new Date(fresh + 1000) })
  const chunk = selectedChunks(w)[0]
  assert.equal(chunk.text, text)
  assert.equal(chunk.provenance, 'legacy-context')
  assert.equal(chunk.reference, 'digest:backfill-dream')
  assert.equal(chunk.eventAt, null)
  assert.equal(chunk.timeBasis, 'archive-time')
  const study = prepareCoverage(w.home, 'study', { sinceMs: 0, env: w.env })
  assert.equal(study.chunks.length, 0)
  assert.equal(study.gaps.length, 0)
})

test('a failed report write cannot advance consumed ranges', async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const { readState } = await import('../lib/state.mjs')
  const { fsOps } = await import('../lib/platform.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [sources()[1]], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  const tools = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  for (const c of batch.chunks) {
    tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id })
    tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id })
  }
  const rename = fsOps.rename
  fsOps.rename = (from, to) => {
    if (String(to).replaceAll('\\', '/').includes('/mind/reports/')) throw new Error('report write interrupted')
    return rename(from, to)
  }
  try { assert.throws(() => tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Processed', coverage_batch: batch.id }), /report write interrupted/) }
  finally { fsOps.rename = rename }
  assert.equal(readState(w.home, w.env).coverage.jobs.dream.offsets[batch.chunks[0].source], undefined)
  assert.equal(readState(w.home, w.env).coverage.batches[batch.id].finished, undefined)
})

test('explicit backfill extends a job baseline while preserving already completed ranges', () => {
  const w = fakeWorld()
  archiveSources(w.home, sources(), w.env)
  const first = prepareCoverage(w.home, 'dream', { sinceMs: fresh - 1000, env: w.env })
  assert.equal(first.chunks.length, 1)
  for (const c of first.chunks) consumeCoverageChunk(w.home, 'dream', first.id, c.id, w.env)
  finishCoverage(w.home, 'dream', first.id, w.env)
  const backfill = prepareCoverage(w.home, 'dream', { sinceMs: 0, extendHistory: true, env: w.env })
  assert.ok(backfill.chunks.length > 0)
  assert.ok(backfill.chunks.every(c => c.chat === 'old-chat'))
})
