import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { apply, plan } from '../lib/enroll.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { archiveSources, prepareCoverage, hasPendingCoverage } from '../lib/coverage.mjs'
import { recordPrecheck, artifactSnapshot } from '../lib/health.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { writeInHome } from '../lib/files.mjs'
import { writeMirrors } from '../lib/mirror.mjs'
import { taskDetails } from '../lib/task-details.mjs'
import { markedUpkeepReport, pruneUpkeepReports } from '../lib/reports.mjs'
import { prune as pruneDigest } from '../lib/digest.mjs'
const pluginRoot = fileURLToPath(new URL('..', import.meta.url)), now = new Date('2026-12-06T10:00:00Z')
const tools = w => Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))

test('Study without goals skips quiet input but preserves lead discovery and unread coverage', async () => {
 const w = fakeWorld()
 writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
 const orca = fakeOrca({ chats: [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', lastActivityAt: now.getTime(), title: 'Home' }] })
 orca.state.reads['aaaaaaaa-0000-4000-8000-000000000001'] = { entries: [] }
 assert.equal((await runPrecheck({ ...w, orca, job: 'study', now })).run, false)
 orca.state.chats[0].lastActivityAt++
 orca.state.reads['aaaaaaaa-0000-4000-8000-000000000001'] = { entries: [{ kind: 'message', role: 'user', text: 'Please help me practice design every morning.' }] }
 const result = await runPrecheck({ ...w, orca, job: 'study', now })
 assert.equal(result.run, true)
 assert.ok(result.digest.chunks > 0)
 assert.equal((await runPrecheck({ ...w, orca, job: 'study', now })).run, true)
})

test('a due open lead runs Study once without active goals or fresh chats', async () => {
 const w = fakeWorld(), orca = fakeOrca()
 updateState(w.home, s => ({ ...s, leads: { open: { id: 'open', status: 'open', statement: 'Check recurring fixtures', updated: '2026-12-05', evidence: ['[chat:fixture]'] } } }), w.env)
 const result = await runPrecheck({ ...w, orca, job: 'study', now })
 assert.equal(result.run, true); assert.match(result.reason, /leads due/)
 tools(w).run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Reviewed the due lead without changing it.' })
 assert.equal((await runPrecheck({ ...w, orca, job: 'study', now })).run, false)
 updateState(w.home, s => ({ ...s, leads: { open: { ...s.leads.open, updated: '2026-12-06' } } }), w.env)
 assert.equal((await runPrecheck({ ...w, orca, job: 'study', now })).run, false)
 updateState(w.home, s => ({ ...s, leads: { open: { ...s.leads.open, evidence: ['[chat:new-evidence]'] } } }), w.env)
 assert.equal((await runPrecheck({ ...w, orca, job: 'study', now })).run, true)
})

test('Dream cannot report ok when it omits coverage or leaves a continuation unread', () => {
 const w = fakeWorld()
 archiveSources(w.home, [{ id: 'owner-chat', lastActivityAt: now.getTime(), messages: [{ role: 'user', text: 'Owner input. '.repeat(8000) }] }], w.env)
 const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
 const t = tools(w)
 let result = t.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Read nothing.' })
 assert.equal(result.status, 'unread_backlog'); assert.match(readFileSync(join(w.home, result.report), 'utf8'), /status: unread_backlog/)
 t.digest_read({ job: 'dream', batch: batch.id })
 for (const c of batch.chunks) { t.digest_read({ job: 'dream', batch: batch.id, chunk: c.id }); t.digest_consume({ job: 'dream', batch: batch.id, chunk: c.id }) }
 result = t.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Read one batch.', coverage_batch: batch.id })
 assert.equal(result.status, 'unread_backlog'); assert.equal(hasPendingCoverage(w.home, 'dream', w.env), true)
 const continuation = t.digest_read({ job: 'dream', batch: batch.id, next: true })
 assert.ok(continuation.chunks.length > 0)
 for (const c of continuation.chunks) { t.digest_read({ job: 'dream', batch: continuation.id, chunk: c.id }); t.digest_consume({ job: 'dream', batch: continuation.id, chunk: c.id }) }
 t.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Finished all input.', coverage_batch: continuation.id })
 assert.equal(hasPendingCoverage(w.home, 'dream', w.env), false)
})

test('hourly no-change upkeep emits no report; generated upkeep report retention preserves owner edits', () => {
 const w = fakeWorld(), t = tools(w)
 for (let hour = 0; hour < 24; hour++) {
  recordPrecheck(w.home, 'memory-upkeep', null, { started: now.getTime(), status: 'awaiting_report', artifacts: artifactSnapshot(w.home, 'memory-upkeep', w.env) }, w.env)
  assert.equal(t.run_report({ job: 'memory-upkeep', status: 'ok', no_change: true, summary: 'Nothing changed.' }).report, null)
 }
 assert.equal(existsSync(join(w.home, 'mind/reports')), false)
 for (let i = 0; i < 210; i++) writeInHome(w.home, `mind/reports/2026-12-01-memory-upkeep~${i + 2}.md`, markedUpkeepReport(`# memory-upkeep run\n- status: ok\n${i}\n`), w.env)
 writeInHome(w.home, 'mind/reports/2026-01-01-memory-upkeep.md', markedUpkeepReport('old generated'), w.env)
 writeInHome(w.home, 'mind/reports/2026-01-02-memory-upkeep.md', markedUpkeepReport('owner changed') + 'Owner notes', w.env)
 pruneUpkeepReports(w.home, w.env, now)
 assert.ok(readdirSync(join(w.home, 'mind/reports')).length <= 201)
 assert.match(readFileSync(join(w.home, 'mind/reports/2026-01-02-memory-upkeep.md'), 'utf8'), /Owner notes/)
})

for (const [agent, platform, paused, custom] of [['claude', 'darwin', false, false], ['codex', 'win32', false, true], ['copilot', 'win32', true, false], ['codex', 'darwin', false, true]]) test(`upgrade preserves owner files, tools, approvals and schedule: ${agent}/${platform}/${paused}/${custom}`, async () => {
 const w = fakeWorld(); writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, agent, name: w.bot }))
 writeInHome(w.home, 'mind/VERSION', 'old-copied-runtime', w.env)
 writeInHome(w.home, 'mind/lib/skill-pipeline.mjs', '// interrupted copy', w.env)
 const kept = ['AGENTS.md', 'CLAUDE.md', 'SOUL.md', 'MEMORY.md', 'skills/example/SKILL.md']
 const originals = Object.fromEntries(kept.map(f => [f, readFileSync(join(w.home, f), 'utf8')]))
 updateState(w.home, s => ({ ...s, paused, approvals: { existing: { item: 7, askId: 'ask-existing', owner: true } }, actionGrants: { existing: { kind: 'github.issue_comment', item: 7, expires_at: '2027-01-01' } }, futureAdditive: { preserved: true } }), w.env)
 const schedule = custom ? 'FREQ=WEEKLY;BYDAY=WE;BYHOUR=6;BYMINUTE=17' : 'FREQ=WEEKLY;BYDAY=SU;BYHOUR=5;BYMINUTE=0'
 const orca = fakeOrca({ automations: [{ id: 'existing-review', name: 'orca-goals: skill-review', bot: { botId: BOT_ID }, enabled: !paused, rrule: schedule }] })
 const p = await plan({ ...w, orca, pluginRoot, platform, nodePath: process.execPath })
 await apply(p, { ...w, orca, pluginRoot })
 assert.equal(orca.state.automations.find(a => a.id === 'existing-review').rrule, schedule)
 assert.equal(readFileSync(join(w.home, 'mind/lib/skill-pipeline.mjs'), 'utf8'), readFileSync(join(pluginRoot, 'lib/skill-pipeline.mjs'), 'utf8'))
 for (const f of kept) assert.equal(readFileSync(join(w.home, f), 'utf8'), originals[f])
 assert.equal(readState(w.home, w.env).approvals.existing.askId, 'ask-existing')
 assert.equal(readState(w.home, w.env).actionGrants.existing.kind, 'github.issue_comment')
 assert.deepEqual(readState(w.home, w.env).futureAdditive, { preserved: true })
 for (const name of ['proposal_write', 'proposal_decide', 'goal_create', 'goal_setup', 'goal_control', 'dream_write', 'user_update', 'study_write', 'run_report', 'digest_read', 'memory_control', 'idea_write']) assert.equal(typeof tools(w)[name], 'function')
})

test('new enrollment is daily; an explicit settings change migrates an existing preserved weekly schedule', async () => {
 const w = fakeWorld(), orca = fakeOrca()
 const enroll = async settings => apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath, settings }), { ...w, orca, pluginRoot })
 await enroll({})
 const job = orca.state.automations.find(a => a.name === 'orca-goals: skill-review')
 assert.match(job.rrule, /^FREQ=DAILY/)
 job.rrule = 'FREQ=WEEKLY;BYDAY=SU;BYHOUR=5;BYMINUTE=0'
 await enroll({}); assert.match(job.rrule, /^FREQ=WEEKLY/)
 await enroll({ skillReviewTime: '05:15', skillReviewDay: 'DAILY' })
 assert.equal(job.rrule, 'FREQ=WEEKLY;BYDAY=SU;BYHOUR=5;BYMINUTE=15')
 await enroll({ skillReviewTime: '05:15', skillReviewDay: 'SU', skillReviewDaily: true })
 assert.equal(job.rrule, 'FREQ=DAILY;BYHOUR=5;BYMINUTE=15')
})

test('an unsupported future state fails visibly rather than falling back or overwriting it', () => {
 const w = fakeWorld(); writeInHome(w.home, 'mind/state/000000000001.json', JSON.stringify({ state: { version: 4, privateFutureData: true } }), w.env)
 assert.throws(() => readState(w.home, w.env), /unsupported.*schema 4/)
 assert.throws(() => updateState(w.home, s => ({ ...s, paused: true }), w.env), /unsupported.*schema 4/)
 assert.equal(readdirSync(join(w.home, 'mind/state')).length, 1)
})

test('task details label unsupported history and expose only existing bounded runs, decisions and grants', async () => {
 const w = fakeWorld(); const job = { id: 'checkin', name: 'orca-goals: goal-checkin example', rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', nextRun: now.toISOString(), bot: { botId: BOT_ID } }
 writeMirrors(w.home, BOT_ID, [job], { env: w.env })
 updateState(w.home, s => ({ ...s, health: { 'goal-checkin example': { status: 'blocked', reason: 'Saved local evidence' } }, actionGrants: { real: { id: 'real', slug: 'example', kind: 'github.issue_comment', repository: 'example/project', issues: [1], item: 7, used: 1, max_actions: 2 } } }), w.env)
 const unsupported = await taskDetails(w.home, 'checkin', { env: w.env, history: async () => null })
 assert.equal(unsupported.historyAvailable, false); assert.equal(unsupported.history.length, 0); assert.match(unsupported.historyLabel, /local contract evidence only/); assert.equal(unsupported.health.status, 'blocked')
 const supported = await taskDetails(w.home, 'checkin', { env: w.env, history: async () => Array.from({ length: 30 }, (_, i) => ({ id: `run-${i}`, status: 'completed', createdAt: now.toISOString() })) })
 assert.equal(supported.history.length, 20); assert.equal(supported.grants.length, 1); assert.equal(supported.grants[0].id, 'real')
 updateState(w.home, s => ({ ...s, actionGrants: { ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`revoked-${i}`, { id: `revoked-${i}`, slug: 'example', revoked: '2026-12-01', expires_at: '2026-12-20' }])), active: { id: 'active', slug: 'example', expires_at: '2026-12-10' } } }), w.env)
 const sorted = await taskDetails(w.home, 'checkin', { env: w.env })
 assert.equal(sorted.grants.length, 20); assert.equal(sorted.grants[0].id, 'active')
 await assert.rejects(taskDetails(w.home, 'another-bots-task', { env: w.env }), /no plugin task/)
})

test('daily digest retention is bounded across 30 days; consumed text is retained only within its documented window', () => {
 const w = fakeWorld()
 for (let day = 1; day <= 30; day++) { const at = new Date(`2026-11-${String(day).padStart(2, '0')}T10:00:00Z`); writeInHome(w.home, `mind/digest/2026-11-${String(day).padStart(2, '0')}.md`, 's'.repeat(64000), w.env); pruneDigest(w.home, at, w.env) }
 const files = readdirSync(join(w.home, 'mind/digest'))
 assert.ok(files.length <= 15); assert.ok(files.reduce((n, f) => n + statSync(join(w.home, 'mind/digest', f)).size, 0) <= 15 * 64000)
})

test('actual 2ddca86 installer and tools upgrade losslessly from a temp legacy home', async t => {
 const { execFileSync } = await import('node:child_process')
 const { pathToFileURL } = await import('node:url')
 const w = fakeWorld(), orca = fakeOrca()
 try {execFileSync('git',['cat-file','-e','2ddca86^{commit}'],{cwd:join(pluginRoot,'..'),stdio:'ignore'})} catch {t.skip('Real upgrade snapshot needs full Git history; fetch the complete history before running this proof.');return}
 const snapshot = join(w.root, 'source-2ddca86'); mkdirSync(snapshot)
 const tar = execFileSync('git', ['archive', '2ddca86', 'plugin'], { cwd: join(pluginRoot, '..') })
 execFileSync('tar', ['-x', '-C', snapshot], { input: tar })
 const legacyRoot = join(snapshot, 'plugin')
 const legacy = await import(pathToFileURL(join(legacyRoot, 'lib/enroll.mjs')).href)
 const legacyState = await import(pathToFileURL(join(legacyRoot, 'lib/state.mjs')).href)
 const legacyTools = await import(pathToFileURL(join(legacyRoot, 'lib/tools/index.mjs')).href)
 await legacy.apply(await legacy.plan({ ...w, orca, pluginRoot: legacyRoot, nodePath: process.execPath }), { ...w, orca, pluginRoot: legacyRoot })
 const oldStamp = readFileSync(join(w.home, 'mind/VERSION'), 'utf8')
 assert.match(orca.state.automations.find(a => a.name === 'orca-goals: skill-review').rrule, /^FREQ=WEEKLY/)
 mkdirSync(join(w.home, 'goals/fixture'), { recursive: true })
 writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '---\ntitle: Fixture practice\nkind: learning\nquiz: on\n---\nKeep the owner instructions.\n')
 writeFileSync(join(w.home, 'goals/fixture/notes.md'), 'Owner practice notes.\n')
 legacyState.updateState(w.home, s => ({ ...s, watermarks: { ...s.watermarks, dream: now.getTime() - 10000 }, goals: { fixture: { status: 'active', item: 7, title: 'Fixture practice', kind: 'learning', files: true, checkpoint: 'Read first exercise', checkpointRevision: 2 } }, approvals: { legacy: { item: 7, askId: 'old-ask', answerId: 'old-answer', phrase: 'typed fallback remains' } } }), w.env)
 const old = Object.fromEntries(legacyTools.allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 old.proposal_write({ kind: 'skill', name: 'legacy-review', description: 'Read fixture results when asked.', markdown: '# Review\nRead the fixture results.', evidence: ['2026-12-03 reviewed [chat:first 2026-12-03]', '2026-12-05 repeated [chat:second 2026-12-05]'] })
 const kept = ['AGENTS.md', 'CLAUDE.md', 'SOUL.md', 'MEMORY.md', 'skills/example/SKILL.md', 'goals/fixture/GOAL.md', 'goals/fixture/notes.md', 'proposals/skills/legacy-review/SKILL.md']
 const originals = Object.fromEntries(kept.map(f => [f, readFileSync(join(w.home, f), 'utf8')]))
 await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { ...w, orca, pluginRoot })
 assert.notEqual(readFileSync(join(w.home, 'mind/VERSION'), 'utf8'), oldStamp)
 for (const f of kept) assert.equal(readFileSync(join(w.home, f), 'utf8'), originals[f], f)
 const upgraded = readState(w.home, w.env)
 assert.equal(upgraded.watermarks.dream, now.getTime() - 10000)
 assert.equal(upgraded.goals.fixture.checkpointRevision, 2)
 assert.equal(upgraded.approvals.legacy.answerId, 'old-answer')
 assert.equal(upgraded.proposals['skills/legacy-review'].status, 'proposed')
 assert.match(orca.state.automations.find(a => a.name === 'orca-goals: skill-review').rrule, /^FREQ=WEEKLY/)
 for (const name of Object.keys(old)) assert.equal(typeof tools(w)[name], 'function', name)
})
