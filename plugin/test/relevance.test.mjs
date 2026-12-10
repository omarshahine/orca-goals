import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, fakeWorld, fakeOrca } from './helpers.mjs'
const now = new Date('2026-12-04T12:00:00Z')
const at = now.getTime() - 1000
const chat = { id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'Home', lastActivityAt: at }
function world() {
 const w = fakeWorld()
 writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'copilot' }))
 return w
}
function signalGoal(w) {
 mkdirSync(join(w.home, 'goals/context-fixture'), { recursive: true })
 writeFileSync(join(w.home, 'goals/context-fixture/GOAL.md'), '---\ntitle: Legacy project\nkind: project\n---\nRead relevant input.\n')
}
function learning(w) {
 mkdirSync(join(w.home, 'goals/fixture'), { recursive: true })
 writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '---\ntitle: Fixture learning\nkind: learning\nquiz: off\n---\n## Outcome\nUnderstand fixtures.\n')
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Studying\n\n## Fixture learning (`goals/fixture`)\n\n### Topic\n\n- Mastery: learning\n- Last evidence: A fixture [chat:fixture]\n- Next review: 2026-12-03\n- Retrieval prompts:\n  1. First?\n  2. Second?\n')
}
test('quiet due learning still runs without moving its overdue review or rewriting GOAL.md', async () => {
 const w = world(); learning(w)
 const r = await runPrecheck({ ...w, job: 'study', orca: fakeOrca(), now })
 assert.equal(r.run, true)
 assert.match(r.reason, /due learning/)
 assert.match(readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8'), /Next review: 2026-12-03/)
 assert.match(readFileSync(join(w.home, 'goals/fixture/GOAL.md'), 'utf8'), /quiz: off/)
})
test('empty no-signal Study skips with a stable empty projection and structured reason', async () => {
 const w = world()
 const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [] }
 const r = await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(r.run, false)
 assert.match(r.reason, /no relevant/)
 const projection = readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8')
 const next = await runPrecheck({ ...w, job: 'study', orca, now: new Date(now.getTime() + 86400000) })
 assert.equal(next.run, false)
 assert.equal(readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8'), projection)
 assert.equal(readState(w.home, w.env).health.study.status, 'quiet_skip')
})
test('Dream and Study share transport reads but not processing receipts', async () => {
 const w = world(); signalGoal(w); const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'I want to practice fixtures every day.' }] }
 const dream = await runPrecheck({ ...w, job: 'dream', orca, now })
 const study = await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(dream.run, true); assert.equal(study.run, true)
 assert.equal(orca.calls.filter(c => c[0] === 'agent').length, 1)
 assert.notEqual(dream.digest.coverage, study.digest.coverage)
 assert.deepEqual(readState(w.home, w.env).coverage.jobs.study.offsets, {})
 assert.equal(readState(w.home, w.env).watermarks.study || 0, 0)
 const { reportConsumed } = await import('./coverage-helpers.mjs')
 reportConsumed(w, now.toISOString(), 'dream')
 assert.ok(Object.values(readState(w.home, w.env).coverage.jobs.dream.offsets).some(n => n > 0))
 assert.deepEqual(readState(w.home, w.env).coverage.jobs.study.offsets, {})
})
test('agent mail is not a discovery signal, but a human follow-up inside an automation chat is', async () => {
 const w = world(); signalGoal(w); const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: '──── From: RUN:FIXTURE (status) ────\nBuild finished.' }] }
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, false)
 orca.state.automations.push({ name: 'orca-goals: dream', prompt: 'Run the dream job' })
 orca.state.chats[0].title = 'orca-goals: dream run 1'
 orca.state.chats[0].lastAsked = 'Please help me learn this each morning.'
 orca.state.chats[0].lastActivityAt++
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'Please help me learn this each morning.' }] }
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true)
})


test('transport retries failures and refreshes only changed chats', async () => {
 const w = world(); signalGoal(w); const orca = fakeOrca({ chats: [structuredClone(chat)] })
 const first = await runPrecheck({ ...w, job: 'dream', orca, now })
 assert.equal(first.sessions.skipped, 1)
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'Practice fixtures daily.' }] }
 await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(orca.calls.filter(c => c[0] === 'agent').length, 2)
 orca.state.chats[0].lastActivityAt++
 orca.state.reads[chat.id].entries.push({ kind: 'message', role: 'user', text: 'A new topic.' })
 const changed = await runPrecheck({ ...w, job: 'dream', orca, now })
 assert.equal(changed.sessions.cacheHits, 0)
 assert.equal(orca.calls.filter(c => c[0] === 'agent').length, 3)
})
test('a fresh unrelated work outcome remains discovery input without treating its prompt as owner speech', async () => {
 const w = world(); signalGoal(w)
 const orca = fakeOrca({ chats: [{ ...chat, title: 'Fixture build run 1', lastAsked: 'Build fixture' }], automations: [{ name: 'Fixture build', prompt: 'Build fixture' }] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'Build fixture' }, { kind: 'message', role: 'assistant', text: 'Fixture work completed; tests pass.' }] }
 const r = await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(r.run, true)
 const labels = Object.values(readState(w.home, w.env).coverage.sources).map(s => s.provenance)
 assert.ok(!labels.includes('automation-prompt'))
 assert.ok(labels.includes('bot-response'))
 assert.ok(!labels.includes('human-request'))
})
test('future learning skips after success, changed goal files run, and overdue evidence cannot be rescheduled unchanged', async () => {
 const w = world(); learning(w)
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 const topic = { topic: 'Topic', band: 'learning', last_evidence: 'A fixture [chat:fixture]', next_review: '2026-12-03', prompts: ['First?', 'Second?'] }
 assert.doesNotThrow(() => tools.study_write({ goals: [{ slug: 'fixture', topics: [topic] }] }))
 assert.throws(() => tools.study_write({ goals: [{ slug: 'fixture', topics: [{ ...topic, next_review: '2026-12-10' }] }] }), /new evidence/)
 assert.doesNotThrow(() => tools.study_write({ goals: [{ slug: 'fixture', topics: [{ ...topic, last_evidence: 'Partial evidence [chat:partial]' }] }] }))
 tools.study_write({ goals: [{ slug: 'fixture', topics: [{ ...topic, next_review: '2026-12-10', last_evidence: 'Fresh fixture [chat:new]' }] }] })
 const orca = fakeOrca()
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true)
 tools.run_report({ job: 'study', status: 'failed', summary: 'Interrupted review' })
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true, 'failed reports do not checkpoint changed goal files')
 tools.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Reviewed changed goal' })
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, false)
 writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), readFileSync(join(w.home, 'goals/fixture/GOAL.md'), 'utf8') + '\nChanged owner scope.\n')
 assert.match((await runPrecheck({ ...w, job: 'study', orca, now })).reason, /changed learning/)
})
test('quiet scheduled standing check-ins run independently from Study signals', async () => {
 const w = world(); learning(w)
 updateState(w.home, s => ({ ...s, goals: { fixture: { slug: 'fixture', title: 'Fixture', kind: 'learning', status: 'active', item: 7, checkin: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' } } }), w.env)
 const r = await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', orca: fakeOrca(), now })
 assert.equal(r.run, true)
 assert.equal(r.reason, 'scheduled check-in')
})
test('Claude jobs reuse parsed unchanged transcripts with independent coverage', async () => {
 const { claudeProjectDir } = await import('../lib/paths.mjs')
 const w = fakeWorld(); signalGoal(w)
 const dir = claudeProjectDir(w.home, w.env)
 mkdirSync(dir, { recursive: true })
 writeFileSync(join(dir, 'fixture.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date(at).toISOString(), message: { content: 'Practice fixtures daily.' } }) + '\n')
 const orca = fakeOrca({ chats: [structuredClone(chat)] })
 const dream = await runPrecheck({ ...w, job: 'dream', orca, now })
 const study = await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(study.run, true)
 assert.equal(study.sessions.cacheHits, 1)
 assert.notEqual(dream.digest.coverage, study.digest.coverage)
})


test('corrupt cached text is reread and force/backfill keep their explicit read behavior', async () => {
 const w = world(); signalGoal(w); const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'A fixture request.' }] }
 await runPrecheck({ ...w, job: 'dream', orca, now })
 const source = Object.values(readState(w.home, w.env).coverage.sources)[0]
 writeFileSync(join(w.home, `mind/coverage/sources/${source.archive}.json`), '{}')
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true)
 assert.equal(orca.calls.filter(c => c[0] === 'agent').length, 2)
 await runPrecheck({ ...w, job: 'study', orca, now, backfill: { sinceMs: 0 } })
 assert.equal(orca.calls.filter(c => c[0] === 'agent').length, 3)
 const empty = world()
 assert.equal((await runPrecheck({ ...empty, job: 'study', orca: fakeOrca(), now, force: true })).run, true)
})

test('context-only Study acknowledgement stays quiet and healthy after text retention', async () => {
 const { jobHealth } = await import('../lib/health.mjs')
 const w = world(); signalGoal(w); const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: '──── From: RUN:FIXTURE (status) ────\nContext only.' }] }
 const first = await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(first.run, false)
 assert.equal(jobHealth(w.home, 'study', null, w.env).status, 'quiet_skip')
 const later = new Date(now.getTime() + 15 * 86400000)
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now: later })).run, false)
 assert.equal(jobHealth(w.home, 'study', null, w.env, later.getTime()).status, 'quiet_skip')
 assert.ok(!readState(w.home, w.env).coverage.retention?.jobs?.includes('study'))
})
for (const noTopics of [false, true]) test(`quiet due work runs once and blocks until input changes (${noTopics ? 'no topics' : 'overdue'})`, async () => {
 const w = world(); learning(w)
 if (noTopics) writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Studying\n\nNo topics yet.\n')
 const orca = fakeOrca()
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true)
 tools.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'No new evidence to act on' })
 assert.equal(readState(w.home, w.env).pendingJobInputs?.study, undefined)
 for (let day = 1; day <= 2; day++) {
  const result = await runPrecheck({ ...w, job: 'study', orca, now: new Date(now.getTime() + day * 86400000) })
  assert.equal(result.run, false)
  assert.equal(result.precheck.status, 'blocked')
  assert.match(result.reason, /blocked/)
 }
 writeFileSync(join(w.home, 'goals/STUDYING.md'), readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8') + '\nNew evidence or topic note.\n')
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true)
 tools.run_report({ job: 'study', status: 'blocked', summary: 'No actionable evidence yet' })
 updateState(w.home, s => ({ ...s, goals: { ...s.goals, fixture: { title: 'Fixture learning', kind: 'learning', status: 'active', item: 7, checkin: 'FREQ=DAILY;BYHOUR=10' } } }), w.env)
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true, 'a changed schedule unblocks a due review')
})
test('skill-review collects autonomous outcomes without inventing an untimed workday', async () => {
 const w = world()
 const orca = fakeOrca({ chats: [{ ...chat, title: 'Fixture build run 1', lastAsked: 'Build fixture' }], automations: [{ name: 'Fixture build', prompt: 'Build fixture' }] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'assistant', text: 'Fixture build completed.' }] }
 await runPrecheck({ ...w, job: 'skill-review', orca, now })
 assert.equal(orca.calls.filter(c => c[0] === 'agent').length, 1)
 const work = Object.values(readState(w.home, w.env).workEvidence)
 assert.equal(work.length, 1)
 assert.equal(work[0].date, null)
 assert.equal(work[0].provenance, 'bot-outcome')
})


test('blocked due work does not retry already read evidence, but new evidence resumes it', async () => {
 const w = world(); learning(w)
 const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'No new progress on fixtures.' }] }
 const first = await runPrecheck({ ...w, job: 'study', orca, now })
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 const batch = tools.digest_read({ job: 'study' })
 for (const chunk of batch.chunks) tools.digest_read({ job: 'study', batch: batch.id, chunk: chunk.id })
 tools.run_report({ job: 'study', status: 'blocked', summary: 'Need new learning evidence', coverage_batch: first.digest.coverage })
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, false)
 assert.ok(Object.values(readState(w.home, w.env).coverage.jobs.study.offsets).some(n => n > 0), 'blocked work acknowledges evidence read without claiming a processed report')
 orca.state.chats[0].lastActivityAt++
 orca.state.reads[chat.id].entries.push({ kind: 'message', role: 'user', text: 'I completed a new fixture exercise.' })
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true)
})

test('a newly due topic unblocks an earlier quiet review block on its own date', async () => {
 const w = world(); learning(w)
 writeFileSync(join(w.home, 'goals/STUDYING.md'), readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8') + '\n### Later topic\n\n- Last evidence: Later fixture [chat:later]\n- Next review: 2026-12-10\n')
 const orca = fakeOrca()
 let clock = now
 const tools = Object.fromEntries(allTools({ ...w, clock: () => clock }).map(t => [t.name, t.handler]))
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now: clock })).run, true)
 tools.run_report({ job: 'study', status: 'blocked', summary: 'First topic needs evidence' })
 clock = new Date('2026-12-05T12:00:00Z')
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now: clock })).run, false)
 clock = new Date('2026-12-10T12:00:00Z')
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now: clock })).run, true)
 tools.run_report({ job: 'study', status: 'blocked', summary: 'Both due topics reviewed; waiting for evidence' })
 clock = new Date('2026-12-11T12:00:00Z')
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now: clock })).run, false)
})
test('an unverified ok report stays unverified when due work is blocked', async () => {
 const w = world(); learning(w)
 await runPrecheck({ ...w, job: 'study', orca: fakeOrca(), now })
 updateState(w.home, s => ({ ...s, health: { ...s.health, study: { ...s.health.study, status: 'missing_report' } } }), w.env)
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 tools.run_report({ job: 'study', status: 'ok', summary: 'Completion has no matching precheck' })
 assert.equal(readState(w.home, w.env).health.study.status, 'unverified')
})

test('blocked evidence is acknowledged once and stays healthy through sixteen quiet nights', async () => {
 const { jobHealth } = await import('../lib/health.mjs')
 const w = world(); learning(w)
 const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'Still waiting for a fixture exercise.' }] }
 const first = await runPrecheck({ ...w, job: 'study', orca, now })
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 const batch = tools.digest_read({ job: 'study' })
 for (const chunk of batch.chunks) tools.digest_read({ job: 'study', batch: batch.id, chunk: chunk.id })
 const report = tools.run_report({ job: 'study', status: 'blocked', summary: 'Waiting for learning evidence', coverage_batch: first.digest.coverage })
 assert.match(readFileSync(join(w.home, report.report), 'utf8'), /Not processed: report blocked/)
 for (let day = 1; day <= 16; day++) {
  const later = new Date(now.getTime() + day * 86400000)
  const result = await runPrecheck({ ...w, job: 'study', orca, now: later })
  assert.equal(result.run, false)
  assert.equal(result.digest, undefined, 'quiet blocked nights do not recollect or rebuild a digest')
  assert.equal(jobHealth(w.home, 'study', null, w.env, later.getTime()).status, 'blocked')
 }
 assert.equal(orca.calls.filter(c => c[0] === 'agent').length, 1)
 assert.ok(!readState(w.home, w.env).coverage.retention?.jobs?.includes('study'))
})

test('blocked acknowledgements cannot skip unread ranges or commit a superseded batch', async () => {
 const w = world(); learning(w)
 const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'x'.repeat(9000) }] }
 await runPrecheck({ ...w, job: 'study', orca, now })
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 const first = tools.digest_read({ job: 'study' })
 tools.digest_read({ job: 'study', batch: first.id, chunk: first.chunks.at(-1).id })
 tools.run_report({ job: 'study', status: 'blocked', summary: 'Read the end only', coverage_batch: first.id })
 assert.deepEqual(readState(w.home, w.env).coverage.jobs.study.offsets, {})
 assert.equal((await runPrecheck({ ...w, job: 'study', orca, now })).run, true)
 const second = tools.digest_read({ job: 'study' })
 tools.digest_read({ job: 'study', batch: second.id, chunk: second.chunks[0].id })
 await runPrecheck({ ...w, job: 'study', orca, now })
 assert.throws(() => tools.run_report({ job: 'study', status: 'blocked', summary: 'Stale blocked review', coverage_batch: second.id }), /coverage changed/)
 assert.deepEqual(readState(w.home, w.env).coverage.jobs.study.offsets, {})
})

for (const due of [false, true]) test(`a tool-failure block keeps the learning request queued (${due ? 'due review' : 'no due review'})`, async () => {
 const { jobHealth } = await import('../lib/health.mjs')
 const w = world()
 if (due) learning(w); else signalGoal(w)
 const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'I want to learn fixture ownership this month.' }] }
 const first = await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(first.run, true)
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 const batch = tools.digest_read({ job: 'study' })
 for (const chunk of batch.chunks) tools.digest_read({ job: 'study', batch: batch.id, chunk: chunk.id })
 assert.throws(() => tools.goal_search({ query: '' }), /query/)
 tools.run_report({ job: 'study', status: 'blocked', summary: 'goal_search tool failed', coverage_batch: first.digest.coverage })
 assert.deepEqual(readState(w.home, w.env).coverage.jobs.study.offsets, {})
 assert.equal(readState(w.home, w.env).watermarks.study || 0, 0)
 assert.equal(jobHealth(w.home, 'study', null, w.env).status, 'blocked')
 const retry = await runPrecheck({ ...w, job: 'study', orca, now: new Date(now.getTime() + 86400000) })
 assert.equal(retry.run, true)
 assert.ok(retry.digest)
 assert.deepEqual(readState(w.home, w.env).coverage.jobs.study.offsets, {})
})

test('Study excludes own-run chats before spending its Orca read budget', async () => {
 const w = world(); signalGoal(w)
 const own = Array.from({ length: 40 }, (_, i) => ({ id: `bbbbbbbb-0000-4000-8000-${String(i).padStart(12, '0')}`, title: `orca-goals: dream run ${i}`, lastActivityAt: at + i }))
 const orca = fakeOrca({ chats: [...own, structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: '──── From: RUN:FIXTURE (status) ────\nNo new learning signal.' }] }
 const result = await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(result.run, false)
 assert.equal(orca.calls.filter(c => c[0] === 'agent').length, 1)
 assert.ok(!orca.calls.some(c => c[0] === 'agent' && c[2].includes('bbbbbbbb')))
 assert.equal(result.sessions.deferred, 0)
})


test('recovered validation errors do not repeat a blocked due review', async () => {
 const w = world(); learning(w)
 const orca = fakeOrca({ chats: [structuredClone(chat)] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'Waiting for fixture evidence.' }] }
 const first = await runPrecheck({ ...w, job: 'study', orca, now })
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 const batch = tools.digest_read({ job: 'study' })
 for (const chunk of batch.chunks) tools.digest_read({ job: 'study', batch: batch.id, chunk: chunk.id })
 assert.throws(() => tools.goal_search({ query: '' }), /query/)
 tools.goal_search({ query: 'fixture' })
 tools.run_report({ job: 'study', status: 'blocked', summary: 'Waiting for evidence after successful retry', coverage_batch: first.digest.coverage })
 const retry = await runPrecheck({ ...w, job: 'study', orca, now: new Date(now.getTime() + 86400000) })
 assert.equal(retry.run, false)
 assert.doesNotMatch(retry.reason, /^due learning review$/)
})


test('a forced run with blocked due learning uses its actual trigger reason', async () => {
 const w = world(); learning(w)
 const orca = fakeOrca()
 await runPrecheck({ ...w, job: 'study', orca, now })
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 tools.run_report({ job: 'study', status: 'blocked', summary: 'Waiting for new evidence' })
 const forced = await runPrecheck({ ...w, job: 'study', orca, now, force: true })
 assert.equal(forced.run, true)
 assert.equal(forced.reason, 'forced')
})


test('a corrected overdue-date validation does not leave a recovered review blocked by a tool failure', async () => {
 const w = world(); learning(w)
 const orca = fakeOrca()
 await runPrecheck({ ...w, job: 'study', orca, now })
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 const topic = { topic: 'Topic', band: 'learning', last_evidence: 'A fixture [chat:fixture]', next_review: '2026-12-03', prompts: ['First?', 'Second?'] }
 assert.throws(() => tools.study_write({ goals: [{ slug: 'fixture', topics: [{ ...topic, next_review: '2026-12-10' }] }] }), /new evidence/)
 tools.study_write({ goals: [{ slug: 'fixture', topics: [topic] }] })
 tools.run_report({ job: 'study', status: 'blocked', summary: 'Corrected the rejected date; waiting for new evidence' })
 const next = await runPrecheck({ ...w, job: 'study', orca, now: new Date(now.getTime() + 86400000) })
 assert.equal(next.run, false)
})
