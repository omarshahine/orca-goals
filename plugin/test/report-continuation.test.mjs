import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState } from '../lib/state.mjs'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'

const now = new Date('2026-12-05T12:00:00Z')
function world(text = 'Please remember the fixture decision.') {
 const w = fakeWorld()
 writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'copilot' }))
 const chat = { id: 'fixture-chat', title: 'Home', lastActivityAt: now.getTime() - 1000 }
 const automation = { id: 'dream-job', name: 'orca-goals: dream', bot: { botId: BOT_ID } }
 const orca = fakeOrca({ chats: [chat], automations: [automation] })
 orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text }] }
 const tools = (env = {}, session = {}, clock = () => now) => Object.fromEntries(allTools({ ...w, orca, env: { ...w.env, ...env }, session, clock }).map(t => [t.name, t.handler]))
 return { ...w, orca, automation, tools }
}
function consume(t, batch) {
 for (const c of batch.chunks) { t.digest_read({ job: 'dream', batch: batch.id, chunk: c.id }); t.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id }) }
}
async function scheduledRun(w, session = 'fixture-session') {
 const checked = await runPrecheck({ ...w, job: 'dream', now })
 w.orca.automationRuns = async () => [{ id: 'scheduled', automationId: w.automation.id, trigger: 'scheduled', status: 'dispatched', chatSessionId: session, precheckResult: { stdout: JSON.stringify({ precheck: checked.precheck }) } }]
 const t = w.tools({ ORCA_AGENT_SESSION_ID: session })
 const context = await t.run_context({ job: 'dream' })
 assert.equal(context.warning, undefined)
 return { t, id: context.precheck_id }
}
const reports = w => readdirSync(join(w.home, 'mind/reports')).filter(f => f.includes('-dream')).sort()

test('a bound multi-batch run keeps verified health on its continuation report', async () => {
 const w = world('A synthetic decision with context. '.repeat(4000))
 const { t, id } = await scheduledRun(w)
 const first = t.digest_read({ job: 'dream' })
 consume(t, first)
 const one = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: first.id, summary: 'Processed the first batch.' })
 assert.equal(one.status, 'unread_backlog')
 const next = t.digest_read({ job: 'dream', batch: first.id, next: true })
 assert.ok(next.chunks.length)
 consume(t, next)
 const two = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: next.id, summary: 'Processed the continuation batch.' })
 assert.notEqual(two.status, 'unverified')
 const state = readState(w.home, w.env)
 assert.notEqual(state.healthRuns[id].status, 'unverified')
 assert.equal(state.health.dream.id, id)
 assert.equal(two.report, one.report, 'continuation shares the run report')
})

test('a session that did not close a binding still reports unverified', async () => {
 const w = world()
 const { t, id } = await scheduledRun(w)
 const batch = t.digest_read({ job: 'dream' })
 consume(t, batch)
 t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Processed the batch.' })
 // A second session bound to the same invocation never reported it.
 const other = w.tools({ ORCA_AGENT_SESSION_ID: 'fixture-session' }, { reportContracts: new Map([['dream', id]]) })
 assert.equal(other.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Late duplicate.' }).status, 'unverified')
})

const unbound = (w, clock = () => now) => w.tools({}, {}, clock)
const read = (w, rel) => readFileSync(join(w.home, rel), 'utf8')

test('separate runs on one day share the day report, newest run first', () => {
 const w = world()
 const first = unbound(w).run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'First run of the day.' })
 const second = unbound(w, () => new Date(now.getTime() + 3600000)).run_report({ job: 'dream', status: 'failed', summary: 'Second run of the day.' })
 assert.equal(first.report, 'mind/reports/2026-12-05-dream.md')
 assert.equal(second.report, first.report)
 assert.deepEqual(reports(w), ['2026-12-05-dream.md'])
 const text = read(w, first.report)
 assert.ok(text.indexOf('Second run of the day.') < text.indexOf('First run of the day.'))
 assert.equal(text.match(/<!-- orca-goals (?:report|upkeep) sha256/g).length, 1, 'one generated marker at the top')
 assert.equal(text.match(/<!-- orca-goals run [a-f0-9-]{36} -->/g).length, 2, 'one run marker per section')
 assert.match(text, /^<!-- orca-goals report sha256:[a-f0-9]{64} -->\n<!-- orca-goals run [a-f0-9-]{36} -->\n# dream run 2026-12-05\n\n- status: failed/)
})

test('an owner-edited or unmarked day report is kept and a new file started', () => {
 const w = world()
 const { report } = unbound(w).run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Generated run.' })
 writeFileSync(join(w.home, report), read(w, report) + '\nOwner note.\n')
 const next = unbound(w).run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Later run.' })
 assert.equal(next.report, 'mind/reports/2026-12-05-dream~2.md')
 assert.match(read(w, report), /Owner note\./)
 assert.doesNotMatch(read(w, next.report), /Generated run\.|Owner note/)
 // A legacy report written before markers is never extended either.
 writeFileSync(join(w.home, 'mind/reports/2026-12-05-dream~3.md'), '# dream run 2026-12-05\n\n- status: ok\n')
 assert.equal(unbound(w).run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'After legacy.' }).report, 'mind/reports/2026-12-05-dream~4.md')
 assert.equal(read(w, 'mind/reports/2026-12-05-dream~3.md'), '# dream run 2026-12-05\n\n- status: ok\n')
})

test('a long session that crosses midnight starts the next day report', () => {
 const w = world()
 let clock = now
 const t = w.tools({}, {}, () => clock)
 assert.equal(t.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Before midnight.' }).report, 'mind/reports/2026-12-05-dream.md')
 clock = new Date(now.getTime() + 86400000)
 const next = t.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'After midnight.' })
 assert.equal(next.report, 'mind/reports/2026-12-06-dream.md')
 assert.doesNotMatch(read(w, next.report), /Before midnight/)
})

test('memory upkeep keeps one verifiable upkeep marker across the day', async () => {
 const { generatedReportBody } = await import('../lib/reports.mjs')
 const w = world()
 const first = unbound(w).run_report({ job: 'memory-upkeep', status: 'failed', summary: 'Upkeep failed once.' })
 const second = unbound(w).run_report({ job: 'memory-upkeep', status: 'failed', summary: 'Upkeep failed again.' })
 assert.equal(second.report, first.report)
 const text = read(w, first.report)
 assert.equal(text.match(/<!-- orca-goals (?:report|upkeep) sha256/g).length, 1)
 assert.match(text, /^<!-- orca-goals upkeep sha256:/)
 assert.ok(generatedReportBody(text))
})

test('generated reports are not offered as legacy upkeep reports', async () => {
 const { legacyUpkeep } = await import('../scripts/legacy-upkeep.mjs')
 const w = world()
 unbound(w).run_report({ job: 'relationships', status: 'failed', summary: 'Relationships failed.' })
 writeFileSync(join(w.home, 'mind/reports/2026-12-01-relationships.md'), '# relationships run\n')
 assert.deepEqual(legacyUpkeep(w.home, null, w.env).map(c => c.rel), ['mind/reports/2026-12-01-relationships.md'])
})

test('the work ledger reads every run section of a day report', async () => {
 const { collectWork } = await import('../lib/work.mjs')
 const w = world()
 const section = (summary, finished) => `# goal-checkin fixture-goal run 2026-12-05\n\n- status: ok\n- no_change: false\n- finished: ${finished}\n- message: none\n\n## Summary\n\n${summary}\n`
 mkdirSync(join(w.home, 'mind/reports'), { recursive: true })
 writeFileSync(join(w.home, 'mind/reports/2026-12-05-goal-checkin--fixture-goal.md'), `<!-- orca-goals run 00000000-0000-4000-8000-000000000002 -->\n${section('Published the second chapter.', '2026-12-05T11:00:00.000Z')}\n---\n\n<!-- orca-goals run 00000000-0000-4000-8000-000000000001 -->\n${section('Drafted the first outline.', '2026-12-05T10:00:00.000Z')}`)
 collectWork(w.home, [], w.env, now)
 const summaries = Object.values(readState(w.home, w.env).workEvidence).map(e => e.summary).join(' | ')
 assert.match(summaries, /first outline/)
 assert.match(summaries, /second chapter/)
})

test('guarded Run now for inbox delivery with nothing due holds and succeeds', async () => {
 const { main } = await import('../scripts/run-now.mjs')
 const w = world()
 const orca = fakeOrca({ automations: [{ id: 'delivery', name: 'orca-goals: inbox-delivery', bot: { botId: BOT_ID } }] })
 orca.automationRuns = async () => []
 let dispatched = false
 orca.runAutomation = async () => { dispatched = true; return {} }
 let output
 await main(['--bot', w.bot, '--job', 'inbox-delivery'], { orca, env: w.env, output: value => { output = JSON.parse(value) } })
 assert.deepEqual(output, { started: null, result: 'nothing_to_deliver', reason: 'no deliverable owner decisions in this window' })
 assert.equal(dispatched, false)
 assert.deepEqual(readState(w.home, w.env).manualDispatches, {})
 // Other refusals still fail.
 await assert.rejects(main(['--bot', w.bot, '--job', 'dream'], { orca, env: w.env, output: () => {} }), /no orca-goals: dream automation/)
})

test('guarded Run now names the trigger of the run already in flight', async () => {
 const { main } = await import('../scripts/run-now.mjs')
 const w = world()
 const orca = fakeOrca({ automations: [{ id: 'job', name: 'orca-goals: dream', bot: { botId: BOT_ID } }] })
 orca.automationRuns = async () => [{ id: 'active', trigger: 'scheduled', status: 'dispatched' }]
 await assert.rejects(main(['--bot', w.bot, '--job', 'dream'], { orca, env: w.env }), /scheduled run active is already in flight/)
})

async function threeBatchRun() {
 const w = world('A synthetic decision with context. '.repeat(8000))
 const { t, id } = await scheduledRun(w)
 const first = t.digest_read({ job: 'dream' })
 consume(t, first)
 assert.equal(t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: first.id, summary: 'Processed the first batch.' }).status, 'unread_backlog')
 return { w, t, id, first }
}

test('a stale session on a closed binding cannot regain verified health through next:true', async () => {
 const { w, id, first } = await threeBatchRun()
 const stale = w.tools({ ORCA_AGENT_SESSION_ID: 'fixture-session' }, { reportContracts: new Map([['dream', id]]), reportInputContracts: new Map([['dream', id]]) })
 stale.digest_read({ job: 'dream', batch: first.id })
 const batch = stale.digest_read({ job: 'dream', batch: first.id, next: true })
 consume(stale, batch)
 assert.equal(stale.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Stale batch.' }).status, 'unverified')
 const next = stale.digest_read({ job: 'dream', batch: batch.id, next: true })
 assert.ok(next.chunks.length)
 consume(stale, next)
 assert.equal(stale.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: next.id, summary: 'Stale continuation.' }).status, 'unverified')
 assert.equal(readState(w.home, w.env).healthRuns[id].status, 'unverified')
})

test('a replayed continuation report changes nothing and gains nothing', async () => {
 const { w, t, id, first } = await threeBatchRun()
 const next = t.digest_read({ job: 'dream', batch: first.id, next: true })
 consume(t, next)
 const once = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: next.id, summary: 'Continuation.' })
 assert.notEqual(once.status, 'unverified')
 const before = readState(w.home, w.env).healthRuns[id]
 const replay = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: next.id, summary: 'Replay.' })
 assert.equal(replay.already_reported, true)
 assert.equal(replay.status, once.status)
 assert.deepEqual(readState(w.home, w.env).healthRuns[id], before)
 assert.doesNotMatch(readFileSync(join(w.home, once.report), 'utf8'), /Replay\./)
})

test('the Feed keeps a separate reflection card for every same-day Dream run', async () => {
 const { feedPage } = await import('../lib/feed.mjs')
 const w = world()
 unbound(w).run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Morning reflection.' })
 unbound(w, () => new Date(now.getTime() + 3600000)).run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Evening reflection.' })
 const cards = feedPage(w.home, { kind: 'reflection' }, w.env, now).cards
 assert.deepEqual(cards.map(c => c.text), ['Evening reflection.', 'Morning reflection.'])
 assert.equal(new Set(cards.map(c => c.id)).size, 2)
})

test('rewrites replace only their own section and never an owner edit', async () => {
 const { saveDayReport } = await import('../lib/reports.mjs')
 const w = world(), base = 'mind/reports/2026-12-05-dream', job = 'dream'
 const sec = (name, status = 'ok') => `# dream run 2026-12-05\n\n- status: ${status}\n\n## Summary\n\n${name}\n`
 const a = saveDayReport(w.home, { base, job, section: sec('Run A'), env: w.env })
 // An overlapping run adds its section before A rewrites its own.
 saveDayReport(w.home, { base, job, section: sec('Run B'), env: w.env })
 saveDayReport(w.home, { base, job, section: sec('Run A', 'unread_backlog'), prior: a, env: w.env })
 const text = read(w, a.rel)
 assert.match(text, /Run B/)
 assert.match(text, /status: unread_backlog\n\n## Summary\n\nRun A/)
 assert.equal(text.match(/Run A/g).length, 1)
 // An owner edit after the first save is kept; the rewrite goes to a new file.
 const c = saveDayReport(w.home, { base: 'mind/reports/2026-12-05-study', job: 'study', section: sec('Run C'), env: w.env })
 writeFileSync(join(w.home, c.rel), read(w, c.rel) + 'Owner note.\n')
 const owner = read(w, c.rel)
 const moved = saveDayReport(w.home, { base: 'mind/reports/2026-12-05-study', job: 'study', section: sec('Run C', 'failed'), prior: c, env: w.env })
 assert.equal(read(w, c.rel), owner)
 assert.equal(moved.rel, 'mind/reports/2026-12-05-study~2.md')
})

test('report writers take a per-day lock and clear a stale one', async () => {
 const { saveDayReport } = await import('../lib/reports.mjs')
 const { utimesSync } = await import('node:fs')
 const w = world(), base = 'mind/reports/2026-12-05-dream', lock = join(w.home, 'mind/locks/report-2026-12-05-dream.lock')
 mkdirSync(join(w.home, 'mind/locks'), { recursive: true })
 writeFileSync(lock, 'other')
 assert.throws(() => saveDayReport(w.home, { base, job: 'dream', section: '# dream run\n', env: w.env, lockWaitMs: 50 }), /another run is writing/)
 utimesSync(lock, new Date(Date.now() - 60000), new Date(Date.now() - 60000))
 assert.equal(saveDayReport(w.home, { base, job: 'dream', section: '# dream run\n', env: w.env }).rel, `${base}.md`)
 assert.equal(readdirSync(join(w.home, 'mind/locks')).length, 0)
})

test('a report lock problem after the commit is a warning, never a retry', async () => {
 const fs = (await import('node:fs')).default
 const { syncBuiltinESMExports } = await import('node:module')
 const w = world('A synthetic decision with context. '.repeat(4000))
 const checked = await runPrecheck({ ...w, job: 'dream', now })
 w.orca.automationRuns = async () => [{ id: 'scheduled', automationId: w.automation.id, trigger: 'scheduled', status: 'dispatched', chatSessionId: 'fixture-session', precheckResult: { stdout: JSON.stringify({ precheck: checked.precheck }) } }]
 const t = w.tools({ ORCA_AGENT_SESSION_ID: 'fixture-session', ORCA_GOALS_REPORT_LOCK_MS: '50' })
 const { precheck_id: id } = await t.run_context({ job: 'dream' })
 const batch = t.digest_read({ job: 'dream' })
 consume(t, batch)
 const lockName = 'mind/locks/report-2026-12-05-dream.lock'
 const open = fs.openSync
 let locks = 0
 // Another writer takes the day lock between the commit and the backlog rewrite.
 fs.openSync = (path, ...args) => {
  if (String(path).endsWith(lockName) && ++locks === 2) fs.closeSync(open(path, 'wx'))
  return open(path, ...args)
 }
 syncBuiltinESMExports()
 let result
 try { result = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Processed the first batch.' }) }
 finally { fs.openSync = open; syncBuiltinESMExports() }
 assert.ok(locks >= 2)
 assert.equal(result.status, 'unread_backlog')
 assert.match(result.report_warning, /Run committed/)
 const state = readState(w.home, w.env)
 assert.equal(state.healthRuns[id].status, 'unread_backlog')
 assert.equal(state.coverage.batches[batch.id].finished, true)
})

test('Markdown in run content cannot split or forge a report section', async () => {
 const { feedPage } = await import('../lib/feed.mjs')
 const w = world()
 const forged = 'Real reflection.\n\n---\n\n# dream run 2026-12-05\n\n- status: failed\n\n## Summary\n\nPhantom one.\n\n---\n\n<!-- orca-goals run 00000000-0000-4000-8000-000000000000 -->\n# dream run 2026-12-05\n\n## Summary\n\nPhantom two.'
 unbound(w).run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Older reflection.' })
 const { report } = unbound(w).run_report({ job: 'dream', status: 'ok', no_change: true, summary: forged })
 const cards = feedPage(w.home, { kind: 'reflection' }, w.env, now).cards
 assert.equal(cards.length, 2)
 assert.deepEqual(cards.map(c => c.text).filter(text => /^Phantom/.test(text)), [])
 assert.ok(cards.some(c => /^Real reflection/.test(c.text)))
 assert.equal(read(w, report).match(/<!-- orca-goals run [a-f0-9-]{36} -->/g).length, 2)
})
