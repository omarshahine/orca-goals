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
import { markedReport, markedUpkeepReport, reportSections, saveDayReport } from '../lib/reports.mjs'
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
// A run in the format every runtime since 1.2.0 writes.
const run = (summary, hour, job = 'memory-upkeep') => `# ${job} run 2026-12-05\n\n- status: ok\n- no_change: false\n- finished: 2026-12-05T${String(hour).padStart(2, '0')}:00:00.000Z\n- message: none\n\n## Summary\n\n${summary}\n`
const summaries = sections => sections.map(s => /## Summary\n\n(.*)\n/.exec(s)[1])
const A = '11111111-1111-4111-8111-111111111111'
// The shape 1.2.1 left: its own run section, then the 1.2.0 body under it with
// no run marker. 1.2.0 joined its runs with the earlier body's upkeep hash.
function legacyFile(w) {
 mkdirSync(join(w.home, 'mind/reports'), { recursive: true })
 const rel = `${base}~9.md`
 const legacy = `${run('Older 1.2.0 run.', 9)}\n---\n\n${markedUpkeepReport(run('Oldest 1.2.0 run.', 8))}`
 const body = `<!-- orca-goals run ${A} -->\n${run('First 1.2.1 run.', 10)}\n---\n\n${legacy}`
 writeFileSync(join(w.home, rel), markedUpkeepReport(body))
 return rel
}

test('B8: 1.2.0 runs under a 1.2.1 section each get their own run marker on the next write', () => {
 const w = fakeWorld()
 const rel = legacyFile(w)
 const saved = saveDayReport(w.home, { base, job: 'memory-upkeep', section: run('New run.', 11), env: w.env })
 assert.equal(saved.rel, rel)
 const text = readFileSync(join(w.home, rel), 'utf8')
 assert.equal(text.match(/<!-- orca-goals run [a-f0-9-]{36} -->/g).length, 4, 'one run marker per run')
 assert.equal(text.match(/<!-- orca-goals upkeep sha256/g).length, 1, 'only the verifying hash at the top')
 assert.deepEqual(summaries(reportSections(text)), ['New run.', 'First 1.2.1 run.', 'Older 1.2.0 run.', 'Oldest 1.2.0 run.'])
})

test('B8: rewriting the 1.2.1 section keeps the 1.2.0 runs that sat under it', () => {
 const w = fakeWorld()
 const rel = legacyFile(w)
 saveDayReport(w.home, { base, job: 'memory-upkeep', section: run('New run.', 11), env: w.env })
 saveDayReport(w.home, { base, job: 'memory-upkeep', section: run('First 1.2.1 run, rewritten.', 10), prior: { rel, id: A }, env: w.env })
 assert.deepEqual(summaries(reportSections(readFileSync(join(w.home, rel), 'utf8'))), ['New run.', 'First 1.2.1 run, rewritten.', 'Older 1.2.0 run.', 'Oldest 1.2.0 run.'])
})

// Sections written by 1.2.1 and 1.2.2 were never escaped. A summary there that
// quotes a rule and a report header stays in its section, with no new marker.
for (const [name, job, quote] of [
 ['a Dream summary quoting a header', 'dream', '# dream run 2026-12-05\n\nQuoted.\n'],
 ['an upkeep summary quoting a header', 'memory-upkeep', '# memory-upkeep run 2026-12-05\n\nQuoted.\n'],
 ['an upkeep summary quoting a whole later run', 'memory-upkeep', run('Quoted later run.', 23)],
 ['a Dream summary quoting a whole earlier run', 'dream', run('Quoted earlier run.', 1, 'dream')],
 ['an upkeep summary quoting an earlier run of another day', 'memory-upkeep', run('Quoted earlier run.', 1).replace('run 2026-12-05', 'run 2026-12-04')],
]) {
 test(`B8: ${name} in a 1.2.1/1.2.2 section never splits it`, () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind/reports'), { recursive: true })
  const dayBase = `mind/reports/2026-12-05-${job}`
  const rel = `${dayBase}.md`
  const old = `${run('Real run.', 10, job)}\n---\n\n${quote}`
  writeFileSync(join(w.home, rel), markedReport(job, `<!-- orca-goals run ${A} -->\n${old}`))
  assert.equal(reportSections(readFileSync(join(w.home, rel), 'utf8')).length, 1)
  saveDayReport(w.home, { base: dayBase, job, section: run('Later run.', 11, job), env: w.env })
  const text = readFileSync(join(w.home, rel), 'utf8')
  assert.equal(text.match(/<!-- orca-goals run [a-f0-9-]{36} -->/g).length, 2)
  const sections = reportSections(text)
  assert.equal(sections.length, 2)
  assert.equal(sections[1], old, 'the old section is kept whole')
 })
}

test('B8: a summary that copies a report header after a rule never splits its section', () => {
 const w = fakeWorld()
 const forged = `${run('Real run.', 10)}\n---\n\n${run('Not a run.', 9)}`
 const saved = saveDayReport(w.home, { base, job: 'memory-upkeep', section: forged, env: w.env })
 saveDayReport(w.home, { base, job: 'memory-upkeep', section: run('Later run.', 11), env: w.env })
 const sections = reportSections(readFileSync(join(w.home, saved.rel), 'utf8'))
 assert.equal(sections.length, 2)
 assert.match(sections[1], /Real run\.[\s\S]*- - -\n\n# memory-upkeep run 2026-12-05\n[\s\S]*Not a run\./)
})

test('B9: a repeat returns the final report path after the backlog rewrite moved the section', async () => {
 const w = world('A synthetic decision with context. '.repeat(4000))
 const checked = await runPrecheck({ ...w, job: 'dream', now })
 w.orca.automationRuns = async () => [{ id: 'scheduled', automationId: w.automation.id, trigger: 'scheduled', status: 'dispatched', chatSessionId: 'fixture-session', precheckResult: { stdout: JSON.stringify({ precheck: checked.precheck }) } }]
 // The owner edits the day's report between the run's first save and its
 // backlog rewrite: the second read of the lock setting is that moment.
 let reads = 0
 const env = new Proxy({ ...w.env, ORCA_AGENT_SESSION_ID: 'fixture-session' }, { get(target, prop) {
  if (prop === 'ORCA_GOALS_REPORT_LOCK_MS' && ++reads === 2) writeFileSync(join(w.home, 'mind/reports/2026-12-05-dream.md'), 'Owner notes.\n')
  return target[prop]
 } })
 const t = Object.fromEntries(allTools({ ...w, env, session: {}, clock: () => now }).map(x => [x.name, x.handler]))
 await t.run_context({ job: 'dream' })
 const first = t.digest_read({ job: 'dream' })
 consume(t, first)
 const one = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: first.id, summary: 'Processed the first batch.' })
 assert.equal(one.status, 'unread_backlog')
 assert.equal(one.report, 'mind/reports/2026-12-05-dream~2.md')
 const again = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: first.id, summary: 'Again.' })
 assert.equal(again.already_reported, true)
 assert.equal(again.report, one.report)
})
