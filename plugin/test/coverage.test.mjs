import { readState } from '../lib/state.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { archiveSources, prepareCoverage, readCoverageChunk, consumeCoverageChunk, finishCoverage, finishCoverageState } from '../lib/coverage.mjs'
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
  const expanded = batch.chunks.flatMap(c => readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env).messages)
  assert.equal(expanded.some(c => c.text.includes('Agent mail')), false)
  assert.equal(expanded.find(c => c.text.includes('Please review')).provenance, 'human-request')
  assert.equal(expanded.some(c => c.text.includes('scheduled fixture')), false)
  assert.equal(expanded.some(c => c.text.includes('Runtime context')), false)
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

test('history gaps clear after available coverage catches up', () => {
  const w = fakeWorld()
  archiveSources(w.home, [{ ...sources()[1], limited: true }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  for (const c of batch.chunks) consumeCoverageChunk(w.home, 'dream', batch.id, c.id, w.env)
  finishCoverage(w.home, 'dream', batch.id, w.env)
  const after = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  assert.equal(after.chunks.length, 0)
  assert.equal(after.gaps.length, 0)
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
  assert.throws(() => tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Processed', coverage_batch: batch.id }), /consume every selected/)
  for (const c of batch.chunks) { tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id }); tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id }) }
  tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Processed again', coverage_batch: batch.id })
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
  assert.notEqual(second.digest.coverage, first.digest.coverage)
  assert.equal(second.digest.messages, first.digest.messages)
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

test('an exact 100-entry read is not a history gap unless Orca reports truncation', async () => {
  const { collectFromOrca } = await import('../lib/digest.mjs')
  const { fakeOrca } = await import('./helpers.mjs')
  const id = 'aaaaaaaa-0000-4000-8000-000000000002'
  const orca = fakeOrca({ chats: [{ id, title: 'Home', lastActivityAt: fresh }] })
  orca.state.reads[id] = { entries: Array.from({ length: 100 }, (_, i) => ({ kind: 'message', role: 'user', text: `Available ${i}` })) }
  const sessions = await collectFromOrca(orca, 'Testbot', 0, { fullText: true })
  assert.equal(sessions[0].limited, false)
})

test('twenty-five growing windows keep archive bytes and coverage metadata bounded', async () => {
  const { readdirSync, statSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { readState } = await import('../lib/state.mjs')
  const w = fakeWorld()
  const limits = { maxSources: 8, maxBytes: 48000, maxBatches: 3, maxCollections: 8, keepMs: 14 * 86400000 }
  for (let n = 1; n <= 25; n++) {
    archiveSources(w.home, [{ id: 'growing', title: 'Growing chat', lastActivityAt: fresh + n, messages: Array.from({ length: n }, (_, i) => ({ at: old + i, role: 'user', text: `${i}: ${'x'.repeat(5000)}` })) }], w.env, 'dream', { now: fresh + n, limits })
    prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env, now: fresh + n, limits })
  }
  const dir = join(w.home, 'mind/coverage/sources')
  const bytes = readdirSync(dir).reduce((n, file) => n + statSync(join(dir, file)).size, 0)
  const coverage = readState(w.home, w.env).coverage
  assert.ok(bytes <= 48000, `archive bytes ${bytes}`)
  assert.ok(Object.keys(coverage.sources).length <= 8)
  assert.ok(Object.keys(coverage.batches).length <= 3)
  assert.ok(JSON.stringify(coverage).length < 30000)
  assert.ok(coverage.retention.evictedMessages > 0)
})

test('a new MCP session cannot commit receipts from a failed session without rereading', async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [sources()[1]], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  const make = () => Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  const first = make()
  for (const c of batch.chunks) {
    first.digest_read({ job: 'dream', batch: batch.id, chunk: c.id })
    first.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id })
  }
  assert.throws(() => make().run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Another session read nothing', coverage_batch: batch.id }), /consume|receipt/)
  first.run_report({ job: 'dream', status: 'failed', summary: 'Processing failed using the legacy argument shape' })
  const next = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  const second = make()
  assert.throws(() => second.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Read nothing', coverage_batch: next.id }), /consume|receipt/)
  for (const c of next.chunks) {
    second.digest_read({ job: 'dream', batch: next.id, chunk: c.id })
    second.digest_consume({ job: 'dream', batch: next.id, chunk: c.id })
  }
  assert.ok(second.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Read this session', coverage_batch: next.id }).report)
})

test('history gaps do not mask unread chunks, expire, and clear after a complete read', async () => {
  const { activeCoverageGaps, maintainCoverage, COVERAGE_LIMITS } = await import('../lib/coverage.mjs')
  const { readState, updateState } = await import('../lib/state.mjs')
  const { jobHealth } = await import('../lib/health.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [{ ...sources()[1], limited: true }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  updateState(w.home, s => ({ ...s, health: { dream: { status: 'ok', metrics: { coverageBatch: batch.id, historyGaps: 1 } } } }), w.env)
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'unread_backlog')
  const gap = Object.values(readState(w.home, w.env).coverage.gaps)[0]
  assert.equal(activeCoverageGaps(readState(w.home, w.env), 'dream', gap.observedAt + COVERAGE_LIMITS.keepMs + 1).length, 0)
  archiveSources(w.home, [{ ...sources()[1], limited: false }], w.env)
  assert.equal(Object.keys(readState(w.home, w.env).coverage.gaps).length, 0)
  for (const c of batch.chunks) consumeCoverageChunk(w.home, 'dream', batch.id, c.id, w.env)
  finishCoverage(w.home, 'dream', batch.id, w.env)
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'ok')
  maintainCoverage(w.home, w.env, { now: Date.now() + COVERAGE_LIMITS.keepMs + 1 })
  assert.equal(Object.keys(readState(w.home, w.env).coverage.sources).length, 0)
})

test('new activity does not replay already consumed untimed short messages', () => {
  const w = fakeWorld()
  archiveSources(w.home, [{ id: 'chat', title: 'Home', lastActivityAt: fresh, messages: [{ at: null, role: 'user', text: 'yes' }] }], w.env)
  const first = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  for (const c of first.chunks) consumeCoverageChunk(w.home, 'dream', first.id, c.id, w.env)
  finishCoverage(w.home, 'dream', first.id, w.env)
  archiveSources(w.home, [{ id: 'chat', title: 'Home', lastActivityAt: fresh + 1, messages: [{ at: null, role: 'user', text: 'yes' }] }], w.env)
  const next = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  assert.equal(next.chunks.length, 0)
})

for (const damage of ['missing', 'corrupt']) test(`${damage} archived text is recollected without wedging later prechecks`, async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const { fakeOrca, BOT_ID } = await import('./helpers.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { readState } = await import('../lib/state.mjs')
  const { writeInHome, removeInHome } = await import('../lib/files.mjs')
  const { runPrecheck } = await import('../lib/precheck.mjs')
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'copilot' }))
  const id = 'aaaaaaaa-0000-4000-8000-000000000003'
  const orca = fakeOrca({ chats: [{ id, title: 'Home', lastActivityAt: fresh }] })
  orca.state.reads[id] = { entries: [{ kind: 'message', role: 'user', text: 'Recover this text.' }] }
  await runPrecheck({ ...w, orca, job: 'dream', now: new Date(fresh + 1000) })
  const tools = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Legacy marker advanced' })
  const source = Object.values(readState(w.home, w.env).coverage.sources)[0]
  const path = `mind/coverage/sources/${source.archive}.json`
  if (damage === 'missing') removeInHome(w.home, path, w.env)
  else writeInHome(w.home, path, '{"text":"corrupted"}', w.env)
  assert.equal((await runPrecheck({ ...w, orca, job: 'dream', now: new Date(fresh + 2000) })).run, true)
  await runPrecheck({ ...w, orca, job: 'dream', now: new Date(fresh + 3000) })
  const batch = tools.digest_read({ job: 'dream' })
  assert.ok(batch.chunks.length)
  assert.equal(tools.digest_read({ job: 'dream', batch: batch.id, chunk: batch.chunks[0].id }).text, 'Recover this text.')
})

test('unreferenced old snapshots are pruned without removing live message blobs', async () => {
  const { existsSync, utimesSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { writeInHome } = await import('../lib/files.mjs')
  const { maintainCoverage } = await import('../lib/coverage.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [sources()[1]], w.env)
  const orphan = `mind/coverage/sources/${'0'.repeat(64)}.json`
  writeInHome(w.home, orphan, '{"messages":[{"text":"old unreferenced snapshot"}]}', w.env)
  maintainCoverage(w.home, w.env)
  assert.equal(existsSync(join(w.home, orphan)), true, 'a just-published blob may await another job state commit')
  utimesSync(join(w.home, orphan), new Date(0), new Date(0))
  maintainCoverage(w.home, w.env)
  assert.equal(existsSync(join(w.home, orphan)), false)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  assert.equal(readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env).text, sources()[1].messages[0].text)
})

test('a report that loses its coverage commit is labeled failed instead of processed', async () => {
  const { readState } = await import('../lib/state.mjs')
  const { allTools } = await import('../lib/tools/index.mjs')
  const { fsOps } = await import('../lib/platform.mjs')
  const { readFileSync, readdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const w = fakeWorld()
  archiveSources(w.home, [sources()[1]], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  const tools = Object.fromEntries(allTools({ ...w, clock: () => new Date('2026-12-04T12:00:00') }).map(t => [t.name, t.handler]))
  for (const c of batch.chunks) { tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id }); tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id }) }
  const rename = fsOps.rename
  let once = true
  fsOps.rename = (from, to) => {
    const result = rename(from, to)
    if (once && String(to).replaceAll('\\', '/').includes('/mind/reports/')) {
      once = false
      assert.ok(readState(w.home, w.env).deliveryReservation?.token, 'the report reserved delivery before losing its commit')
      prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
    }
    return result
  }
  try { assert.throws(() => tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Lost commit', message: { kind: 'repair', subject: 'Fixture suggestion', body: 'Review this fixture.' }, coverage_batch: batch.id }), /superseded/) }
  finally { fsOps.rename = rename }
  assert.equal(readState(w.home, w.env).deliveryReservation, null)
  const reports = readdirSync(join(w.home, 'mind/reports'))
  const text = readFileSync(join(w.home, 'mind/reports', reports[0]), 'utf8')
  assert.match(text, /status: failed/)
  assert.match(text, /Uncommitted source coverage/)
  assert.doesNotMatch(text, /## Processed source coverage/)
})

test('message deduplication preserves distinct UTF-16 strings with unpaired surrogate code units', async () => {
  const { readState } = await import('../lib/state.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [{ id: 'unicode', title: 'Unicode', lastActivityAt: fresh, messages: [{ at: old, role: 'user', text: '\ud800' }, { at: old + 1, role: 'user', text: '\udc00' }] }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  assert.equal(new Set(Object.values(readState(w.home, w.env).coverage.sources).map(s => s.archive)).size, 2)
  assert.deepEqual(new Set(batch.chunks.flatMap(c => readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env).messages.map(m => m.text))), new Set(['\ud800', '\udc00']))
})


test('a busy day of short messages and long text drains in one run with budgeted continuation', async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const { readState } = await import('../lib/state.mjs')
  const w = fakeWorld()
  const messages = [...Array.from({ length: 200 }, (_, i) => ({ at: null, role: i % 2 ? 'assistant' : 'user', text: `Turn ${i}: useful daily activity.` })), ...Array.from({ length: 3 }, (_, i) => ({ at: null, role: 'user', text: `${i}:` + 'L'.repeat(30000) }))]
  archiveSources(w.home, [{ id: 'busy', lastActivityAt: fresh, messages }], w.env)
  let batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const tools = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  const { updateState } = await import('../lib/state.mjs')
  updateState(w.home, s => ({ ...s, health: { dream: { status: 'ok', metrics: { coverageBatch: batch.id, omittedFrom: batch.backlog.oldest } } } }), w.env)
  const seen = new Map()
  let batches = 0
  while (batch.chunks.length) {
    batches++
    assert.ok(batches <= 2)
    tools.digest_read({ job: 'dream', batch: batch.id })
    assert.throws(() => tools.digest_read({ job: 'dream', batch: batch.id, next: true }), /report/)
    for (const c of batch.chunks) {
      const expanded = tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id })
      assert.ok(expanded.text.length <= 4000)
      for (const m of expanded.messages) seen.set(m.source, (seen.get(m.source) || '') + m.text)
      tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id })
    }
    tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Processed packed messages', coverage_batch: batch.id })
    if (!batch.backlog.messages) break
    batch = tools.digest_read({ job: 'dream', batch: batch.id, next: true })
  }
  const { jobHealth } = await import('../lib/health.mjs')
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'no_change')
  assert.equal(seen.size, 203)
  assert.deepEqual([...seen.values()].sort(), messages.map(m => m.text).sort())
  assert.equal(readState(w.home, w.env).coverage.retention, undefined)
  archiveSources(w.home, [{ id: 'busy', lastActivityAt: fresh + 1, messages: [...messages, { at: null, role: 'user', text: 'Only new text' }] }], w.env)
  const next = prepareCoverage(w.home, 'dream', { env: w.env })
  assert.equal(next.available.messages, 1)
  assert.equal(readCoverageChunk(w.home, 'dream', next.id, next.chunks[0].id, w.env).text, 'Only new text')
})

test('continuation cannot exceed the MCP session total text budget', async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [{ id: 'large', lastActivityAt: fresh, messages: [{ role: 'user', text: 'x'.repeat(400000) }] }], w.env)
  let batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const tools = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  for (let i = 0; i < 4; i++) {
    tools.digest_read({ job: 'dream', batch: batch.id })
    for (const c of batch.chunks) {
      tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id })
      tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id })
    }
    tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Processed text budget', coverage_batch: batch.id })
    if (i < 3) batch = tools.digest_read({ job: 'dream', batch: batch.id, next: true })
  }
  assert.throws(() => tools.digest_read({ job: 'dream', batch: batch.id, next: true }), /budget exhausted/)
  assert.ok(prepareCoverage(w.home, 'dream', { env: w.env }).backlog.characters > 0)
})


test('pruned batch health still detects unread source offsets', async () => {
  const { updateState } = await import('../lib/state.mjs')
  const { jobHealth } = await import('../lib/health.mjs')
  const w = fakeWorld()
  archiveSources(w.home, [sources()[1]], w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, batches: {} }, health: { dream: { status: 'ok', metrics: { coverageBatch: batch.id } } } }), w.env)
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'unread_backlog')
})

test('digest timestamps and limited collection metadata preserve the supplied clock and scope', async () => {
  const { writeCoverageDigest } = await import('../lib/coverage.mjs')
  const { readState } = await import('../lib/state.mjs')
  const w = fakeWorld()
  const sessions = [{ ...sources()[1], reference: 'fixture:chat', onlyJob: 'dream', limited: true }]
  sessions.collected = [{ chat: sessions[0].id, activity: fresh, limited: true }]
  writeCoverageDigest(w.home, 'dream', 0, { sessions, now: new Date(fresh), env: w.env })
  const coverage = readState(w.home, w.env).coverage
  assert.equal(Object.values(coverage.batches)[0].createdAt, fresh)
  assert.equal(Object.values(coverage.sources)[0].retainedAt, fresh)
  assert.equal(coverage.gaps[sessions[0].id].reference, 'fixture:chat')
  assert.equal(coverage.gaps[sessions[0].id].onlyJob, 'dream')
})

test('consumed live-window identities survive text expiry and two later rereads', async () => {
  const { maintainCoverage } = await import('../lib/coverage.mjs')
  const { readState } = await import('../lib/state.mjs')
  const w = fakeWorld()
  const day15 = fresh + 15 * 86400000
  const messages = ['first', 'second'].map(text => ({ at: null, role: 'user', text }))
  archiveSources(w.home, [{ id: 'live', lastActivityAt: fresh, messages }], w.env, 'dream', { now: fresh })
  const first = prepareCoverage(w.home, 'dream', { env: w.env, now: fresh })
  for (const c of first.chunks) consumeCoverageChunk(w.home, 'dream', first.id, c.id, w.env)
  finishCoverage(w.home, 'dream', first.id, w.env)
  maintainCoverage(w.home, w.env, { now: day15 })
  assert.equal(Object.keys(readState(w.home, w.env).coverage.sources).length, 0)
  for (let n = 0; n < 2; n++) {
    const text = `new ${n}`
    messages.push({ at: null, role: 'user', text })
    archiveSources(w.home, [{ id: 'live', lastActivityAt: day15 + n, messages }], w.env, 'dream', { now: day15 + n })
    const batch = prepareCoverage(w.home, 'dream', { env: w.env, now: day15 + n })
    assert.equal(batch.available.messages, 1)
    assert.equal(readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env).text, text)
    for (const c of batch.chunks) consumeCoverageChunk(w.home, 'dream', batch.id, c.id, w.env)
    finishCoverage(w.home, 'dream', batch.id, w.env)
  }
  assert.equal(readState(w.home, w.env).coverage.retention?.evictedMessages || 0, 0)
  const { COVERAGE_LIMITS } = await import('../lib/coverage.mjs')
  maintainCoverage(w.home, w.env, { now: day15 + 15 * 86400000, limits: { ...COVERAGE_LIMITS, maxConsumed: 2 } })
  assert.equal(Object.keys(readState(w.home, w.env).coverage.jobs.dream.consumed).length, 2)
  maintainCoverage(w.home, w.env, { now: day15 + 91 * 86400000 })
  assert.deepEqual(readState(w.home, w.env).coverage.jobs.dream.offsets, {})
})

test('history gaps affect only digest jobs and retention respects affected jobs', async () => {
  const { updateState } = await import('../lib/state.mjs')
  const { jobHealth } = await import('../lib/health.mjs')
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: { retention: { at: fresh, jobs: ['study'], evictedMessages: 1 }, recovery: { missing: { at: fresh, observedAt: fresh, chat: 'missing' } } }, health: Object.fromEntries(['dream', 'study', 'goal-checkin fixture', 'inbox-delivery'].map(key => [key, { status: 'ok' }])) }), w.env)
  for (const key of ['goal-checkin fixture', 'inbox-delivery']) assert.equal(jobHealth(w.home, key, null, w.env, fresh).status, 'ok')
  assert.equal(jobHealth(w.home, 'study', null, w.env, fresh).status, 'history_gap')
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, recovery: {} } }), w.env)
  assert.equal(jobHealth(w.home, 'dream', null, w.env, fresh).status, 'ok')
})

test('deleted chat and missing legacy file recovery entries cannot force empty precheck runs', async () => {
  const { updateState, readState } = await import('../lib/state.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { runPrecheck } = await import('../lib/precheck.mjs')
  const { fakeOrca } = await import('./helpers.mjs')
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Testbot', agent: 'copilot' }))
  updateState(w.home, s => ({ ...s, watermarks: { dream: fresh }, coverage: { sources: {}, jobs: { dream: { since: 0, offsets: {} } }, recovery: { gone: { chat: 'gone', at: fresh, observedAt: fresh }, legacy: { reference: 'digest:backfill-dream', onlyJob: 'dream', at: fresh, observedAt: fresh } } } }), w.env)
  for (let n = 0; n < 2; n++) {
    const result = await runPrecheck({ ...w, orca: fakeOrca(), job: 'dream', now: new Date(fresh + n) })
    assert.equal(result.run, false)
    assert.equal(result.reason, 'no new activity')
    assert.deepEqual(readState(w.home, w.env).coverage.recovery, {})
  }
})


test('continuation reports emit each message and memory-removal identity only once per run', async () => {
  const { saveFixtureSettings } = await import('./helpers.mjs')
  const { allTools } = await import('../lib/tools/index.mjs')
  const { readState, updateState } = await import('../lib/state.mjs')
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const w = fakeWorld()
  saveFixtureSettings(w)
  updateState(w.home, s => ({ ...s, dreamForgetCommands: true }), w.env)
  archiveSources(w.home, [{ id: 'continuation', lastActivityAt: fresh, messages: [{ role: 'user', text: 'x'.repeat(90000) }] }], w.env)
  let batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const tools = Object.fromEntries(allTools({ ...w, clock: () => new Date('2026-12-04T12:00:00') }).map(t => [t.name, t.handler]))
  const args = { job: 'dream', status: 'ok', no_change: true, summary: 'Processed this batch', forget: ['Fixture fact'], message: { kind: 'repair', subject: 'Fixture follow-up', body: 'Review this fixture suggestion.' } }
  function process() {
    tools.digest_read({ job: 'dream', batch: batch.id })
    for (const c of batch.chunks) {
      tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id })
      tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id })
    }
    return tools.run_report({ ...args, coverage_batch: batch.id })
  }
  const first = process()
  assert.equal(first.forget.length, 1)
  assert.ok(first.deliveryToken)
  const ids = Object.keys(readState(w.home, w.env).inbox).sort()
  updateState(w.home, s => ({ ...s, deliveryReservation: null }), w.env)
  batch = tools.digest_read({ job: 'dream', batch: batch.id, next: true })
  const second = process()
  assert.deepEqual(second.forget, [])
  assert.equal(second.deliveryToken, undefined)
  assert.equal(second.command, undefined)
  assert.equal(readState(w.home, w.env).deliveryReservation, null)
  assert.deepEqual(Object.keys(readState(w.home, w.env).inbox).sort(), ids)
  assert.equal(second.report, first.report)
  assert.equal((readFileSync(join(w.home, second.report), 'utf8').match(/Suggested MEMORY.md removals/g) || []).length, 1)
})


for (const status of ['failed', 'blocked']) test(`${status} reports never label batch coverage as processed`, async () => {
  const { allTools } = await import('../lib/tools/index.mjs')
  const { readState } = await import('../lib/state.mjs')
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const w = fakeWorld()
  archiveSources(w.home, [sources()[1]], w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const tools = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  for (const chunk of batch.chunks) {
    tools.digest_read({ job: 'dream', batch: batch.id, chunk: chunk.id })
    tools.digest_consume({ job: 'dream', batch: batch.id, chunk: chunk.id })
  }
  const report = tools.run_report({ job: 'dream', status, summary: 'No completed processing', coverage_batch: batch.id })
  const text = readFileSync(join(w.home, report.report), 'utf8')
  assert.ok(text.includes(`## Not processed: report ${status}`))
  assert.doesNotMatch(text, /## Processed source coverage/)
  assert.deepEqual(readState(w.home, w.env).coverage.jobs.dream.offsets, {})
  assert.equal(readState(w.home, w.env).coverage.batches[batch.id].finished, undefined)
})

test('null-job collection does not invent a collection marker and candidate scope stays isolated', async () => {
 const { cachedSession }=await import('../lib/coverage.mjs')
 const w=fakeWorld(); const sessions=[{id:'scoped',lastActivityAt:fresh,onlyJob:'relationships',messages:[{at:fresh,role:'context',text:'Selected evidence.'}]}]
 sessions.collected=[{chat:'scoped',activity:fresh}]
 archiveSources(w.home,sessions,w.env,null,{now:fresh})
 assert.deepEqual(readState(w.home,w.env).coverage.collections,{})
 assert.equal(cachedSession(w.home,'scoped',`orca:${fresh}`,0,w.env,'dream').messages.length,0)
 assert.equal(cachedSession(w.home,'scoped',`orca:${fresh}`,0,w.env,'relationships').messages.length,1)
})

test('candidate-side onlyJob filtering excludes foreign evidence even when retention keeps it',()=>{
 const w=fakeWorld()
 archiveSources(w.home,[{id:'foreign',onlyJob:'relationships',archiveTime:fresh,messages:[{at:fresh,role:'context',text:'Relationship-only evidence.'}]}],w.env)
 const batch=prepareCoverage(w.home,'dream',{sinceMs:0,env:w.env,now:fresh})
 assert.equal(batch.chunks.length,0)
 assert.ok(Object.values(readState(w.home,w.env).coverage.sources).some(s=>s.onlyJob==='relationships'))
})

for (const liveReceiptsFirst of [false, true]) test(`a superseded owned finish preserves an unowned live finish (live receipts first: ${liveReceiptsFirst})`, async () => {
 const { readState, updateState } = await import('../lib/state.mjs')
 const w = fakeWorld()
 archiveSources(w.home, [sources()[0]], w.env)
 const older = prepareCoverage(w.home, 'dream', { env: w.env, maxChunks: 1 })
 const live = prepareCoverage(w.home, 'dream', { env: w.env, maxChunks: 2 })
 const receiptLive = () => { for (const c of live.chunks) consumeCoverageChunk(w.home, 'dream', live.id, c.id, w.env) }
 if (liveReceiptsFirst) receiptLive()
 for (const c of older.chunks) consumeCoverageChunk(w.home, 'dream', older.id, c.id, w.env, 'bound-owner', true)
 updateState(w.home, s => finishCoverageState(s, 'dream', older.id, 'bound-owner', true).state, w.env)
 const afterOlder = readState(w.home, w.env).coverage.jobs.dream
 assert.equal(afterOlder.pending, live.id)
 if (!liveReceiptsFirst) receiptLive()
 assert.equal(finishCoverage(w.home, 'dream', live.id, w.env).complete, true)
 const final = readState(w.home, w.env).coverage.jobs.dream
 assert.equal(final.pending, null)
 for (const chunk of live.chunks) assert.ok(final.offsets[chunk.source] >= chunk.to, 'the live batch advances every fully receipted range')
 for (const [id, offset] of Object.entries(afterOlder.offsets)) assert.ok(final.offsets[id] >= offset)
 assert.equal(finishCoverage(w.home, 'dream', live.id, w.env).complete, true)
})
