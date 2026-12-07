// v1.2.2 re-run fixes: a repeated report for an already reported batch is
// idempotent (B9), and runs written before run sections get their own run
// marker even when an earlier runtime left them under another section (B8).
// All data is synthetic.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState } from '../lib/state.mjs'
import { markedUpkeepReport, reportSections, saveDayReport } from '../lib/reports.mjs'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'

const now = new Date('2026-12-05T12:00:00Z')
function world(text) {
 const w = fakeWorld()
 writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'copilot' }))
 const chat = { id: 'fixture-chat', title: 'Home', lastActivityAt: now.getTime() - 1000 }
 const automation = { id: 'dream-job', name: 'orca-goals: dream', bot: { botId: BOT_ID } }
 const orca = fakeOrca({ chats: [chat], automations: [automation] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text }] }
 const tools = (env = {}, session = {}) => Object.fromEntries(allTools({ ...w, orca, env: { ...w.env, ...env }, session, clock: () => now }).map(t => [t.name, t.handler]))
 return { ...w, orca, automation, tools }
}
const consume = (t, batch) => { for (const c of batch.chunks) { t.digest_read({ job: 'dream', batch: batch.id, chunk: c.id }); t.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id }) } }
async function scheduledRun(w, session = 'fixture-session') {
 const checked = await runPrecheck({ ...w, job: 'dream', now })
 w.orca.automationRuns = async () => [{ id: 'scheduled', automationId: w.automation.id, trigger: 'scheduled', status: 'dispatched', chatSessionId: session, precheckResult: { stdout: JSON.stringify({ precheck: checked.precheck }) } }]
 const t = w.tools({ ORCA_AGENT_SESSION_ID: session })
 const context = await t.run_context({ job: 'dream' })
 assert.equal(context.warning, undefined)
 return { t, id: context.precheck_id }
}
const sectionCount = (w, rel) => reportSections(readFileSync(join(w.home, rel), 'utf8')).length

test('B9: repeated reports for the final batch add no section and keep the run verified', async () => {
 const w = world('A synthetic decision with context. '.repeat(4000))
 const { t, id } = await scheduledRun(w)
 const first = t.digest_read({ job: 'dream' })
 consume(t, first)
 const one = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: first.id, summary: 'Processed the first batch.' })
 assert.equal(one.status, 'unread_backlog')
 const last = t.digest_read({ job: 'dream', batch: first.id, next: true })
 consume(t, last)
 const two = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: last.id, summary: 'Processed the final batch.' })
 assert.notEqual(two.status, 'unverified')
 const before = readState(w.home, w.env)
 const sections = sectionCount(w, two.report)
 // The session calls run_report twice more for the same batch.
 for (const summary of ['Final batch again.', 'And once more.']) {
  const again = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: last.id, summary })
  assert.equal(again.already_reported, true)
  assert.equal(again.status, two.status)
  assert.equal(again.report, two.report)
 }
 const after = readState(w.home, w.env)
 assert.equal(sectionCount(w, two.report), sections, 'no new section')
 assert.doesNotMatch(readFileSync(join(w.home, two.report), 'utf8'), /once more|again/)
 assert.equal(after.healthRuns[id].status, before.healthRuns[id].status)
 assert.notEqual(after.health.dream.status, 'unverified')
 assert.deepEqual(after.health.dream, before.health.dream)
})

test('B9: a report for a batch that was never reported is not treated as a repeat', async () => {
 const w = world('A synthetic decision with context. '.repeat(4000))
 const { t } = await scheduledRun(w)
 const first = t.digest_read({ job: 'dream' })
 consume(t, first)
 t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: first.id, summary: 'Processed the first batch.' })
 const next = t.digest_read({ job: 'dream', batch: first.id, next: true })
 consume(t, next)
 const two = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: next.id, summary: 'Processed the continuation.' })
 assert.equal(two.already_reported, undefined)
 assert.match(readFileSync(join(w.home, two.report), 'utf8'), /Processed the continuation\./)
})

const base = 'mind/reports/2026-12-05-memory-upkeep'
const header = n => `# memory-upkeep run 2026-12-05\n\n- status: ok\n\n## Summary\n\n${n}\n`
// The shape 1.2.1 left: its own run section, then the 1.2.0 run (with the
// upkeep hash 1.2.0 copied mid-file) under it, with no run marker.
function legacyFile(w) {
 mkdirSync(join(w.home, 'mind/reports'), { recursive: true })
 const rel = `${base}~9.md`
 const oldest = markedUpkeepReport(header('Oldest 1.2.0 run.'))
 const older = `${header('Older 1.2.0 run.')}\n---\n\n${oldest}`
 const body = `<!-- orca-goals run 11111111-1111-4111-8111-111111111111 -->\n${header('First 1.2.1 run.')}\n---\n\n${markedUpkeepReport(older)}`
 writeFileSync(join(w.home, rel), markedUpkeepReport(body))
 return rel
}

test('B8: 1.2.0 runs under a 1.2.1 section each get their own run marker on the next write', () => {
 const w = fakeWorld()
 const rel = legacyFile(w)
 const saved = saveDayReport(w.home, { base, job: 'memory-upkeep', section: header('New run.'), env: w.env })
 assert.equal(saved.rel, rel)
 const text = readFileSync(join(w.home, rel), 'utf8')
 assert.equal(text.match(/<!-- orca-goals run [a-f0-9-]{36} -->/g).length, 4, 'one run marker per run')
 assert.equal(text.match(/<!-- orca-goals upkeep sha256/g).length, 1, 'only the verifying hash at the top')
 const sections = reportSections(text)
 assert.deepEqual(sections.map(s => /## Summary\n\n(.*)\n/.exec(s)[1]), ['New run.', 'First 1.2.1 run.', 'Older 1.2.0 run.', 'Oldest 1.2.0 run.'])
})

test('B8: rewriting the 1.2.1 section keeps the 1.2.0 runs that sat under it', () => {
 const w = fakeWorld()
 const rel = legacyFile(w)
 saveDayReport(w.home, { base, job: 'memory-upkeep', section: header('New run.'), env: w.env })
 saveDayReport(w.home, { base, job: 'memory-upkeep', section: header('First 1.2.1 run, rewritten.'), prior: { rel, id: '11111111-1111-4111-8111-111111111111' }, env: w.env })
 const sections = reportSections(readFileSync(join(w.home, rel), 'utf8'))
 assert.deepEqual(sections.map(s => /## Summary\n\n(.*)\n/.exec(s)[1]), ['New run.', 'First 1.2.1 run, rewritten.', 'Older 1.2.0 run.', 'Oldest 1.2.0 run.'])
})

test('B8: a summary that copies a report header after a rule never splits its section', () => {
 const w = fakeWorld()
 const forged = `${header('Real run.')}\n---\n\n# dream run 2026-12-05\n\nNot a run.\n`
 const saved = saveDayReport(w.home, { base: 'mind/reports/2026-12-05-dream', job: 'dream', section: forged, env: w.env })
 saveDayReport(w.home, { base: 'mind/reports/2026-12-05-dream', job: 'dream', section: header('Later run.'), env: w.env })
 const text = readFileSync(join(w.home, saved.rel), 'utf8')
 const sections = reportSections(text)
 assert.equal(sections.length, 2)
 assert.match(sections[1], /Real run\.[\s\S]*- - -\n\n# dream run 2026-12-05\n\nNot a run\./)
})
