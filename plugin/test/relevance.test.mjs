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
function learning(w) {
 mkdirSync(join(w.home, 'goals/fixture'), { recursive: true })
 writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '---\ntitle: Fixture learning\nkind: learning\nquiz: off\n---\n## Outcome\nUnderstand fixtures.\n')
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Studying\n\n## Fixture learning (`goals/fixture`)\n\n### Topic\n\n- Mastery: learning\n- Last evidence: A fixture [chat:fixture]\n- Next review: 2026-12-03\n- Retrieval prompts:\n  1. First?\n  2. Second?\n')
}
test('quiet due learning still runs without moving its overdue review or quiz flag', async () => {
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
 const w = world(); const orca = fakeOrca({ chats: [structuredClone(chat)] })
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
 const w = world(); const orca = fakeOrca({ chats: [structuredClone(chat)] })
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
 const w = world(); const orca = fakeOrca({ chats: [structuredClone(chat)] })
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
 const w = world()
 const orca = fakeOrca({ chats: [{ ...chat, title: 'Fixture build run 1', lastAsked: 'Build fixture' }], automations: [{ name: 'Fixture build', prompt: 'Build fixture' }] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: 'Build fixture' }, { kind: 'message', role: 'assistant', text: 'Fixture work completed; tests pass.' }] }
 const r = await runPrecheck({ ...w, job: 'study', orca, now })
 assert.equal(r.run, true)
 const labels = Object.values(readState(w.home, w.env).coverage.sources).map(s => s.provenance)
 assert.ok(labels.includes('automation-prompt'))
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
 updateState(w.home, s => ({ ...s, goals: { fixture: { slug: 'fixture', title: 'Fixture', kind: 'learning', status: 'active', item: 7, checkin: 'FREQ=DAILY;BYHOUR=9' } } }), w.env)
 const r = await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', orca: fakeOrca(), now })
 assert.equal(r.run, true)
 assert.equal(r.reason, 'scheduled check-in')
})
test('Claude jobs reuse parsed unchanged transcripts with independent coverage', async () => {
 const { claudeProjectDir } = await import('../lib/paths.mjs')
 const w = fakeWorld()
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
 const w = world(); const orca = fakeOrca({ chats: [structuredClone(chat)] })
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
