import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { recordPrecheck, trackedPrecheck } from '../lib/health.mjs'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'
const now = new Date('2026-12-05T12:00:00Z')
function world() {
 const w = fakeWorld()
 writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'copilot' }))
 const chat = { id: 'fixture-chat', title: 'Home', lastActivityAt: now.getTime() - 1000 }
 const orca = fakeOrca({ chats: [chat], automations: [{ id: 'dream-job', name: 'orca-goals: dream', bot: { botId: BOT_ID } }] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'Please remember the fixture decision.' }] }
 const tools = (env = {}, session = {}) => Object.fromEntries(allTools({ ...w, orca, env: { ...w.env, ...env }, session, clock: () => now }).map(t => [t.name, t.handler]))
 return { ...w, orca, tools }
}
function consume(tools, batch) {
 for (const c of batch.chunks) { tools.digest_read({ job: 'dream', batch: batch.id, chunk: c.id }); tools.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id }) }
}
for (const mode of ['missing-session', 'unsupported-history']) test(`warning context still commits consumed input (${mode})`, async () => {
 const w = world()
 const first = await runPrecheck({ ...w, job: 'dream', now })
 w.orca.automationRuns = async () => null
 const t = w.tools(mode === 'unsupported-history' ? { ORCA_AGENT_SESSION_ID: 'fixture-session' } : {})
 assert.ok((await t.run_context({ job: 'dream' })).warning)
 const batch = t.digest_read({ job: 'dream' }); assert.ok(batch.chunks.length)
 consume(t, batch)
 const result = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Processed local input with the context warning' })
 assert.equal(result.status, 'unverified')
 const state = readState(w.home, w.env)
 assert.equal(state.watermarks.dream, first.pending)
 assert.equal(state.pendingActivity.dream, undefined)
 assert.equal(state.coverage.batches[batch.id].finished, true)
 assert.ok(Object.values(state.coverage.jobs.dream.offsets).some(n => n > 0))
 assert.equal(state.health.dream.status, 'unverified')
 assert.ok(state.health.dream.finished)
 assert.equal((await runPrecheck({ ...w, job: 'dream', now: new Date(now.getTime() + 1000) })).run, false)
})
test('a superseded bound report commits its own coverage and watermark without claiming newer inputs', async () => {
 const w = world()
 const first = await runPrecheck({ ...w, job: 'dream', now })
 w.orca.automationRuns = async () => [{ id: 'scheduled-run', automationId: 'dream-job', trigger: 'scheduled', status: 'dispatched', chatSessionId: 'scheduled-session', precheckResult: { stdout: JSON.stringify({ precheck: first.precheck }) } }]
 const t = w.tools({ ORCA_AGENT_SESSION_ID: 'scheduled-session' })
 await t.run_context({ job: 'dream' })
 const batch = t.digest_read({ job: 'dream' }); consume(t, batch)
 const later = await runPrecheck({ ...w, job: 'dream', now: new Date(now.getTime() + 1000), force: true })
 updateState(w.home, s => ({ ...s, pendingActivity: { ...s.pendingActivity, dream: first.pending + 10000 } }), w.env)
 t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Completed the scheduled input' })
 const state = readState(w.home, w.env)
 assert.equal(state.coverage.batches[batch.id].finished, true)
 assert.ok(Object.values(state.coverage.jobs.dream.offsets).some(n => n > 0))
 assert.equal(state.watermarks.dream, first.pending)
 assert.equal(state.pendingActivity.dream, first.pending + 10000)
 assert.equal(state.health.dream.id, later.precheck.id)
 assert.equal(state.health.dream.status, 'awaiting_report')
})
test('direct manual context leaves a concurrent scheduled health and coverage untouched', async () => {
 const w = world()
 const first = await runPrecheck({ ...w, job: 'dream', now })
 const before = readState(w.home, w.env)
 w.orca.automationRuns = async () => [{ id: 'direct-run', automationId: 'dream-job', trigger: 'manual', status: 'dispatched', chatSessionId: 'manual-session' }]
 const context = await w.tools({ ORCA_AGENT_SESSION_ID: 'manual-session' }).run_context({ job: 'dream' })
 assert.ok(context.precheck_id)
 assert.notEqual(context.precheck_id, first.precheck.id)
 const after = readState(w.home, w.env)
 assert.deepEqual(after.health, before.health)
 for (const [key, value] of Object.entries(before.coverage)) {
  if (!['batches', 'jobs', 'receipts', 'runReceipts'].includes(key)) assert.deepEqual(after.coverage[key], value, key)
 }
 assert.deepEqual(after.coverage.jobs, before.coverage.jobs)
 assert.deepEqual(after.coverage.receipts, before.coverage.receipts)
 assert.deepEqual(after.coverage.batches[first.digest.coverage], before.coverage.batches[first.digest.coverage])
 assert.deepEqual(after.pendingActivity, before.pendingActivity)
})
test('abandoned ledger entries do not poison a later legacy report', async () => {
 const w = world()
 mkdirSync(join(w.home, 'goals'), { recursive: true })
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Old baseline\n')
 await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: true }))
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Current baseline\n')
 const latest = await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: true }))
 const result = w.tools().run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Finished the current legacy attempt' })
 assert.notEqual(result.status, 'unverified')
 assert.equal(readState(w.home, w.env).health.study.id, latest.precheck.id)
 assert.ok(readState(w.home, w.env).health.study.finished)
})
test('pruning discards missing-start entries before valid recent run records', () => {
 const w = world()
 updateState(w.home, s => ({ ...s, healthRuns: { ...Object.fromEntries(Array.from({ length: 128 }, (_, n) => [`run-${n}`, { started: n + 1 }])), partial: { automationRun: 'missing-entry' } } }), w.env)
 recordPrecheck(w.home, 'dream', null, { id: 'current', started: 1000, status: 'awaiting_report' }, w.env)
 const rows = readState(w.home, w.env).healthRuns
 assert.equal(rows.partial, undefined)
 assert.equal(Object.keys(rows).length, 128)
 assert.ok(rows.current)
})
for (const kind of ['length', 'date', 'enum']) test(`corrected argument validation clears failure (${kind})`, () => {
 const w = world()
 mkdirSync(join(w.home, 'goals/learn'), { recursive: true })
 writeFileSync(join(w.home, 'goals/learn/GOAL.md'), '---\ntitle: Fixture learning\nkind: learning\n---\n# Learn\n')
 updateState(w.home, s => ({ ...s, goals: { learn: { status: 'active', kind: 'learning', files: true, title: 'Fixture learning', item: 1 } } }), w.env)
 const session = {}; const t = w.tools({}, session)
 const valid = { slug: 'learn', revision: 0, topic: 'Fixture', band: 'learning', last_evidence: 'An observation [chat:fixture 2026-12-04]', next_review: '2026-12-06', prompts: ['First?', 'Second?'] }
 const invalid = { ...valid, ...(kind === 'length' ? { topic: 'x'.repeat(201) } : kind === 'date' ? { next_review: '2026-12-01' } : { band: 'invalid-band' }) }
 assert.throws(() => t.topic_upsert(invalid))
 assert.equal(session.toolErrors, 1)
 t.topic_upsert(valid)
 assert.equal(session.toolErrors, 0)
})


test('superseded Study keeps its own blocked-read acknowledgement and due checkpoint', async () => {
 const w = world()
 mkdirSync(join(w.home, 'goals/learn'), { recursive: true })
 writeFileSync(join(w.home, 'goals/learn/GOAL.md'), '---\ntitle: Fixture learning\nkind: learning\n---\n# Learn\n')
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Studying\n\n## Fixture learning (`goals/learn`)\n\n### Topic\n\n- Mastery: learning\n- Last evidence: Observation [chat:fixture]\n- Next review: 2026-12-01\n- Retrieval prompts:\n  1. First?\n  2. Second?\n')
 w.orca.state.reads['fixture-chat'].entries[0].text = 'Please remember this synthetic learning context. '.repeat(300)
 const first = await runPrecheck({ ...w, job: 'study', now })
 w.orca.state.automations.push({ id: 'study-job', name: 'orca-goals: study', bot: { botId: BOT_ID } })
 w.orca.automationRuns = async () => [{ id: 'scheduled-study', automationId: 'study-job', trigger: 'scheduled', status: 'dispatched', chatSessionId: 'study-session', precheckResult: { stdout: JSON.stringify({ precheck: first.precheck }) } }]
 const t = w.tools({ ORCA_AGENT_SESSION_ID: 'study-session' })
 await t.run_context({ job: 'study' })
 const batch = t.digest_read({ job: 'study' }); assert.ok(batch.chunks.length)
 for (const c of batch.chunks) t.digest_read({ job: 'study', batch: batch.id, chunk: c.id })
 const second = await runPrecheck({ ...w, job: 'study', now: new Date(now.getTime() + 1000), force: true })
 const newer = w.tools()
 const liveBatch = newer.digest_read({ job: 'study' })
 assert.notEqual(liveBatch.id, batch.id)
 assert.ok(liveBatch.chunks.length >= 2)
 for (const chunk of liveBatch.chunks) {
  newer.digest_read({ job: 'study', batch: liveBatch.id, chunk: chunk.id })
  newer.digest_consume({ job: 'study', batch: liveBatch.id, chunk: chunk.id })
 }
 const receipts = readState(w.home, w.env).coverage.receipts.study
 t.run_report({ job: 'study', status: 'blocked', coverage_batch: batch.id, summary: 'Read due evidence but need more input' })
 const state = readState(w.home, w.env)
 assert.ok(Object.values(state.coverage.jobs.study.offsets).some(n => n > 0))
 assert.equal(state.healthRuns[first.precheck.id].inputProgress.studyDueChecked.blocked, true)
 assert.equal(state.health.study.id, second.precheck.id)
 assert.equal(state.health.study.status, 'awaiting_report')
 assert.equal(state.coverage.jobs.study.pending, liveBatch.id, 'an older blocked review must preserve the live pending batch')
 assert.deepEqual(state.coverage.receipts.study, receipts, 'the newer reader keeps its receipts')
 assert.equal(state.coverage.batches[liveBatch.id].revision, state.coverage.jobs.study.revision)
 assert.equal(state.coverage.batches[batch.id], undefined)
 newer.run_report({ job: 'study', status: 'ok', no_change: true, coverage_batch: liveBatch.id, summary: 'Reviewed the newer input' })
 const completed = readState(w.home, w.env)
 assert.equal(completed.coverage.jobs.study.pending, null)
 assert.equal(completed.coverage.batches[liveBatch.id].finished, true)
 for (const [source, offset] of Object.entries(state.coverage.jobs.study.offsets)) assert.ok(completed.coverage.jobs.study.offsets[source] >= offset)

})


test('a direct manual completion becomes live health when no scheduled run is pending', async () => {
 const w = world()
 recordPrecheck(w.home, 'dream', null, { id: 'previous-completion', started: Date.now() - 1000, status: 'ok' }, w.env)
 w.orca.automationRuns = async () => [{ id: 'direct-run', automationId: 'dream-job', trigger: 'manual', status: 'dispatched', chatSessionId: 'manual-session' }]
 const t = w.tools({ ORCA_AGENT_SESSION_ID: 'manual-session' })
 const context = await t.run_context({ job: 'dream' })
 const batch = t.digest_read({ job: 'dream' }); consume(t, batch)
 t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Completed the direct manual turn' })
 assert.equal(readState(w.home, w.env).health.dream.id, context.precheck_id)
 assert.ok(readState(w.home, w.env).health.dream.finished)
})


test('warning context can resume its known older batch without borrowing the newer precheck', async () => {
 const w = world()
 const first = await runPrecheck({ ...w, job: 'dream', now })
 const second = await runPrecheck({ ...w, job: 'dream', now: new Date(now.getTime() + 1000), force: true })
 const t = w.tools()
 assert.ok((await t.run_context({ job: 'dream' })).warning)
 const batch = t.digest_read({ job: 'dream', batch: first.digest.coverage })
 consume(t, batch)
 const report = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Resumed the already selected local batch' })
 assert.equal(report.status, 'unverified')
 const state = readState(w.home, w.env)
 assert.equal(state.coverage.batches[batch.id].finished, true)
 assert.equal(state.healthRuns[first.precheck.id].finished > 0, true)
 assert.equal(state.health.dream.id, second.precheck.id)
 assert.equal(state.health.dream.status, 'awaiting_report')
})

test('invocation binding uses the same verified live states as action and source collection',async()=>{
 const w=world();const checked=await runPrecheck({...w,job:'dream',now})
 w.orca.automationRuns=async()=>[{id:'fixture-run',automationId:'dream-job',chatSessionId:'fixture-session',trigger:'scheduled',status:'running',precheckResult:{stdout:JSON.stringify({precheck:{id:checked.precheck.id}})}}]
 assert.match((await w.tools({ORCA_AGENT_SESSION_ID:'fixture-session'}).run_context({job:'dream'})).warning,/No matching live/)
})

for (const job of ['dream', 'study', 'skill-review']) test(`manual ${job} continuation preserves a scheduled pending batch and its receipts`, async () => {
 const w = world(), automation = { id: `${job}-continuation`, name: `orca-goals: ${job}`, bot: { botId: BOT_ID } }
 w.orca.state.automations = [automation]
 w.orca.state.reads['fixture-chat'].entries[0].text = 'A synthetic decision with context. '.repeat(4000)
 const scheduled = await runPrecheck({ ...w, job, now })
 const rows = [{ id: 'scheduled', automationId: automation.id, trigger: 'scheduled', status: 'dispatched', chatSessionId: 'scheduled-session', precheckResult: { stdout: JSON.stringify({ precheck: scheduled.precheck }) } }]
 w.orca.automationRuns = async () => rows
 const s = w.tools({ ORCA_AGENT_SESSION_ID: 'scheduled-session' })
 await s.run_context({ job })
 const pending = s.digest_read({ job })
 rows.unshift({ id: 'manual', automationId: automation.id, trigger: 'manual', status: 'dispatched', chatSessionId: 'manual-session' })
 const m = w.tools({ ORCA_AGENT_SESSION_ID: 'manual-session' })
 await m.run_context({ job })
 const first = m.digest_read({ job }); assert.ok(first.backlog.messages)
 for (const chunk of first.chunks) { m.digest_read({ job, batch: first.id, chunk: chunk.id }); m.digest_consume({ job, batch: first.id, chunk: chunk.id }) }
 m.run_report({ job, status: 'ok', no_change: true, coverage_batch: first.id, summary: 'Processed the first manual batch.' })
 // The scheduled reader records its work while the manual reader is between batches.
 for (const chunk of pending.chunks) { s.digest_read({ job, batch: pending.id, chunk: chunk.id }); s.digest_consume({ job, batch: pending.id, chunk: chunk.id }) }
 const before = readState(w.home, w.env).coverage
 assert.equal(before.jobs[job].pending, pending.id)
 const next = m.digest_read({ job, batch: first.id, next: true })
 assert.ok(next.chunks.length)
 const after = readState(w.home, w.env).coverage
 assert.equal(after.jobs[job].pending, pending.id, 'manual continuation must never claim the scheduled pending slot')
 assert.deepEqual(after.receipts[job], before.receipts[job], 'scheduled consumption receipts survive manual continuation')
 for (const chunk of next.chunks) { m.digest_read({ job, batch: next.id, chunk: chunk.id }); m.digest_consume({ job, batch: next.id, chunk: chunk.id }) }
 m.run_report({ job, status: 'ok', no_change: true, coverage_batch: next.id, summary: 'Processed the next manual batch.' })
 assert.equal(readState(w.home, w.env).coverage.jobs[job].pending, pending.id)
 s.run_report({ job, status: 'ok', no_change: true, coverage_batch: pending.id, summary: 'Completed the scheduled batch with its original receipts.' })
 assert.equal(readState(w.home, w.env).coverage.batches[pending.id].finished, true)
})
