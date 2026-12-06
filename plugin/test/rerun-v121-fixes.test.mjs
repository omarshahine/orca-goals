// v1.2.1 re-run fixes: continuation batches that write (N2), report sections
// across the runtime switch (B2), the Dream reflection store on upgraded bots
// (B3), launch records for every job (B5), the check-in Run now message (B7)
// and the imported Dream expiry date (#91). All data is synthetic.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState } from '../lib/state.mjs'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'

const now = new Date('2026-12-05T12:00:00Z')
const SECTIONS = ['Portrait of the owner', 'How to work with the owner', 'Current frictions', 'Relationship guidance', 'Interactions to repair']
const dream = tag => SECTIONS.map(s => `## ${s}\n\n- ${tag} note for ${s}. [chat:fixture-chat 2026-12-05]\n`).join('\n')
const user = tag => `# Owner\n\nShared core: \`~/.orca-goals/USER-CORE.md\`. Only the owner edits it. This file never contradicts it.\n\n- ${tag} preference. [chat:fixture-chat 2026-12-05]\n`

function dreamWorld(text) {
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

test('N2: a continuation batch that writes the dream and USER.md stays verified', async () => {
 const w = dreamWorld('A synthetic decision with context. '.repeat(9000))
 const checked = await runPrecheck({ ...w, job: 'dream', now })
 w.orca.automationRuns = async () => [{ id: 'scheduled', automationId: w.automation.id, trigger: 'scheduled', status: 'dispatched', chatSessionId: 's', precheckResult: { stdout: JSON.stringify({ precheck: checked.precheck }) } }]
 const t = w.tools({ ORCA_AGENT_SESSION_ID: 's' })
 const id = (await t.run_context({ job: 'dream' })).precheck_id
 const first = t.digest_read({ job: 'dream' })
 consume(t, first)
 t.dream_write({ markdown: dream('First') })
 t.user_update({ markdown: user('First') })
 assert.equal(t.run_report({ job: 'dream', status: 'ok', coverage_batch: first.id, summary: 'Batch one wrote.' }).status, 'unread_backlog')
 const second = t.digest_read({ job: 'dream', batch: first.id, next: true })
 consume(t, second)
 t.dream_write({ markdown: dream('Second') })
 t.user_update({ markdown: user('Second') })
 const two = t.run_report({ job: 'dream', status: 'ok', coverage_batch: second.id, summary: 'Batch two wrote.' })
 assert.notEqual(two.status, 'unverified')
 assert.notEqual(readState(w.home, w.env).healthRuns[id].status, 'unverified')
 // The continuation proves its own writes: claiming a change it did not make
 // is refused, as on the first batch.
 const third = t.digest_read({ job: 'dream', batch: second.id, next: true })
 assert.ok(third.chunks.length)
 consume(t, third)
 assert.throws(() => t.run_report({ job: 'dream', status: 'ok', coverage_batch: third.id, summary: 'Batch three claims a write.' }), /required writes missing or unchanged/)
})

test('B2: a pre-section day report keeps its run when a later run rewrites its own section', async () => {
 const { markedUpkeepReport, saveDayReport, reportSections } = await import('../lib/reports.mjs')
 const w = fakeWorld()
 const { mkdirSync, readFileSync } = await import('node:fs')
 mkdirSync(join(w.home, 'mind/reports'), { recursive: true })
 const rel = 'mind/reports/2026-12-05-memory-upkeep~2.md'
 writeFileSync(join(w.home, rel), markedUpkeepReport('# memory-upkeep run 2026-12-05\n\n- status: ok\n\n## Summary\n\nEarlier runtime run.\n'))
 const base = 'mind/reports/2026-12-05-memory-upkeep'
 const first = saveDayReport(w.home, { base, job: 'memory-upkeep', section: '# memory-upkeep run 2026-12-05\n\n- status: ok\n\nNew run.\n', env: w.env })
 assert.equal(first.rel, rel)
 // The same run's status rewrite (unread backlog) replaces only its section.
 saveDayReport(w.home, { base, job: 'memory-upkeep', section: '# memory-upkeep run 2026-12-05\n\n- status: unread_backlog\n\nNew run.\n', prior: first, env: w.env })
 const sections = reportSections(readFileSync(join(w.home, rel), 'utf8'))
 assert.equal(sections.length, 2)
 assert.match(sections[0], /unread_backlog/)
 assert.match(sections[1], /Earlier runtime run\./)
})

test('B3: an upgraded bot that publishes with dream_write gets the reflection store, detail and archive', async () => {
 const { mkdirSync, readFileSync, readdirSync, existsSync } = await import('node:fs')
 const w = fakeWorld()
 const t = Object.fromEntries(allTools({ ...w, orca: fakeOrca({}), env: w.env, session: {}, clock: () => now }).map(x => [x.name, x.handler]))
 // A 1.1.0-era dream file, never imported into a structured store.
 mkdirSync(join(w.home, 'dreams/alignment'), { recursive: true })
 writeFileSync(join(w.home, 'dreams/alignment/latest.md'), dream('Earlier').replace('- Earlier note for Current frictions.', '- Carried friction from the old dream.'))
 assert.equal(readState(w.home, w.env).reflection?.dream, undefined)
 t.dream_write({ markdown: dream('Tonight') })
 const state = readState(w.home, w.env)
 assert.ok(state.reflection?.dream, 'dream_write creates the reflection.dream store')
 assert.ok(existsSync(join(w.home, 'mind/reflection/dream.md')))
 assert.equal(readdirSync(join(w.home, 'mind/reflection/archive/dream-documents')).length, 2, 'old and new dream documents are archived')
 assert.match(readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8'), /Tonight note/)
 // Carry-over: a later structured update keeps the old dream's claim.
 t.reflection_update({ target: 'dream', claims: [] })
 assert.match(readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8'), /Carried friction from the old dream/)
})

test('B5: activation records jobSettings and launchSince for every job, including unrecorded upkeep jobs', async () => {
 const { fileURLToPath } = await import('node:url')
 const { apply, plan, reconcileLaunches } = await import('../lib/enroll.mjs')
 const { updateState } = await import('../lib/state.mjs')
 const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
 const w = fakeWorld(), orca = fakeOrca({ tools: { agent: 'claude', own: [] } })
 writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', name: w.bot, agent: 'claude' }))
 await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { orca, pluginRoot, env: w.env })
 const jobs = orca.state.automations.map(a => a.name.slice('orca-goals: '.length))
 assert.equal(jobs.length, 7)
 // An older plugin recorded no launch for the upkeep jobs.
 updateState(w.home, s => {
  const jobSettings = { ...s.jobSettings }, launchSince = { ...s.launchSince }
  for (const job of ['memory-upkeep', 'relationships', 'ideas']) { delete jobSettings[job]; delete launchSince[job] }
  return { ...s, jobSettings, launchSince }
 }, w.env)
 const before = JSON.stringify(orca.state.automations)
 await reconcileLaunches({ ...w, orca })
 const state = readState(w.home, w.env)
 for (const job of jobs) {
  assert.ok(state.jobSettings?.[job]?.model, `jobSettings for ${job}`)
  assert.equal(typeof state.launchSince?.[job]?.at, 'number', `launchSince for ${job}`)
 }
 assert.equal(JSON.stringify(orca.state.automations), before, 'no job is edited')
 assert.deepEqual((await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })).steps, [], 'still converged')
})

test('B7: goal check-in Run now for a goal with no cadence names the missing schedule, not reconcile', async () => {
 const { fileURLToPath } = await import('node:url')
 const { apply, plan, runNow } = await import('../lib/enroll.mjs')
 const { fakeSession, withApproval } = await import('./helpers.mjs')
 const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
 const w = fakeWorld(), orca = fakeOrca({ tools: { agent: 'claude', own: [] } })
 writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', name: w.bot, agent: 'claude' }))
 await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { orca, pluginRoot, env: w.env })
 const chat = fakeSession({ ...w, orca })
 const tools = Object.fromEntries(allTools({ ...w, orca, env: chat.env, clock: () => new Date('2026-11-30T10:00:00') }).map(tool => [tool.name, tool.handler]))
 tools.goal_search({ query: 'example' })
 await withApproval(() => tools.goal_create({ title: 'Example goal', kind: 'learning', outcome: 'Learn a topic', item: 7 }), orca, 7)
 await assert.rejects(runNow({ bot: w.bot, job: 'goal-checkin', goal: 'example-goal', orca, env: w.env }), err => /no check-in schedule/.test(err.message) && !/reconcile first/.test(err.message))
 await assert.rejects(runNow({ bot: w.bot, job: 'goal-checkin', goal: 'missing-goal', orca, env: w.env }), /has no goal missing-goal/)
})

test('#91: an imported Dream line dated after its publication date expires 14 days after its own date', async () => {
 const { mkdirSync } = await import('node:fs')
 const w = fakeWorld()
 const t = Object.fromEntries(allTools({ ...w, orca: fakeOrca({}), env: w.env, session: {}, clock: () => now }).map(x => [x.name, x.handler]))
 mkdirSync(join(w.home, 'dreams/alignment'), { recursive: true })
 // Published 2026-11-01; one line cites a later source date.
 writeFileSync(join(w.home, 'dreams/alignment/latest.md'), '<!-- orca-goals: copy of 2026-11-01.md -->\n' + dream('Old').replace('- Old note for Current frictions. [chat:fixture-chat 2026-12-05]', '- Later dated friction. [chat:fixture-chat 2026-11-25]'))
 t.reflection_update({ target: 'dream', claims: [] })
 const claim = Object.values(readState(w.home, w.env).reflection.dream.claims).find(c => /Later dated friction/.test(c.text))
 assert.equal(claim.valid_until, '2026-12-09')
})

// --- Round 1 review ---------------------------------------------------------

async function boundRun(job, text) {
 const w = dreamWorld(text)
 const { mkdirSync } = await import('node:fs')
 mkdirSync(join(w.home, 'mind'), { recursive: true })
 writeFileSync(join(w.home, 'mind/VERSION'), 'fixture')
 w.orca.state.automations = [{ id: `${job}-job`, name: `orca-goals: ${job}`, bot: { botId: BOT_ID } }]
 const checked = await runPrecheck({ ...w, job, now })
 w.orca.automationRuns = async () => [{ id: 'scheduled', automationId: `${job}-job`, trigger: 'scheduled', status: 'dispatched', chatSessionId: 's', precheckResult: { stdout: JSON.stringify({ precheck: checked.precheck }) } }]
 const t = w.tools({ ORCA_AGENT_SESSION_ID: 's' })
 const id = (await t.run_context({ job })).precheck_id
 const take = batch => { for (const c of batch.chunks) { t.digest_read({ job, batch: batch.id, chunk: c.id }); t.digest_consume({ job, batch: batch.id, chunk: c.id }) } }
 return { w, t, id, take }
}
const memoryClaim = n => ({ claims: [{ bank: 'world', text: `Synthetic relationship fact ${n}.`, scope: 'fixture', source: '[chat:fixture-chat 2026-12-04]', date: '2026-12-04', speaker: 'unknown' }] })

test('round 1: a Relationships continuation proves its own memory writes, not the first batch\'s', async () => {
 const { t, take } = await boundRun('relationships', 'I had lunch with Example Person and we talked about the fixture plan. '.repeat(8000))
 const first = t.digest_read({ job: 'relationships' })
 take(first)
 t.memory_update(memoryClaim(1))
 assert.notEqual(t.run_report({ job: 'relationships', status: 'ok', coverage_batch: first.id, summary: 'Batch one wrote memory.' }).status, 'unverified')
 const second = t.digest_read({ job: 'relationships', batch: first.id, next: true })
 assert.ok(second.chunks.length)
 take(second)
 assert.throws(() => t.run_report({ job: 'relationships', status: 'ok', coverage_batch: second.id, summary: 'Batch two claims a write.' }), /required writes missing or unchanged/)
 t.memory_update(memoryClaim(2))
 assert.notEqual(t.run_report({ job: 'relationships', status: 'ok', coverage_batch: second.id, summary: 'Batch two wrote memory.' }).status, 'unverified')
})

const dreamTools = (w, clock = () => now) => Object.fromEntries(allTools({ ...w, orca: fakeOrca({}), env: w.env, session: {}, clock }).map(x => [x.name, x.handler]))
async function legacyDream(w, text) {
 const { mkdirSync } = await import('node:fs')
 mkdirSync(join(w.home, 'dreams/alignment'), { recursive: true })
 writeFileSync(join(w.home, 'dreams/alignment/latest.md'), text)
}

test('round 1: a cited dream line with an impossible date is kept with a warning and never blocks later writes', async () => {
 const w = fakeWorld()
 const t = dreamTools(w)
 await legacyDream(w, '<!-- orca-goals: copy of 2026-12-01.md -->\n' + dream('Old').replace('- Old note for Current frictions. [chat:fixture-chat 2026-12-05]', '- Impossible date friction. [chat:fixture-chat 2026-99-01]'))
 const first = t.dream_write({ markdown: dream('First') })
 assert.match(first.warning, /invalid date/)
 const claim = Object.values(readState(w.home, w.env).reflection.dream.claims).find(c => /Impossible date friction/.test(c.text))
 assert.equal(claim.date, '2026-12-01')
 assert.ok(t.dream_write({ markdown: dream('Second') }).written.length)
 assert.ok(t.reflection_update({ target: 'dream', claims: [] }).revision)
 // The same line through reflection_update alone also never throws.
 const v = fakeWorld()
 await legacyDream(v, dream('Old').replace('- Old note for Current frictions. [chat:fixture-chat 2026-12-05]', '- Impossible date friction. [chat:fixture-chat 2026-99-01]'))
 assert.match(dreamTools(v).reflection_update({ target: 'dream', claims: [] }).warning, /invalid date/)
})

test('round 1: a failed detail write after the import commit is repaired by the next dream_write', async () => {
 const { readFileSync, existsSync } = await import('node:fs')
 const { importDreamDocument } = await import('../lib/tools/reflection.mjs')
 const w = fakeWorld()
 await legacyDream(w, dream('Old'))
 importDreamDocument(w.home, w.env, '2026-12-05')
 const { unlinkSync } = await import('node:fs')
 // The detail file was lost after its import hash was committed.
 unlinkSync(join(w.home, 'mind/reflection/dream.md'))
 importDreamDocument(w.home, w.env, '2026-12-05')
 assert.ok(existsSync(join(w.home, 'mind/reflection/dream.md')))
 assert.match(readFileSync(join(w.home, 'mind/reflection/dream.md'), 'utf8'), /Old note for Current frictions/)
})

test('round 1: dream_write-only imports expire and archive claims like reflection_update', async () => {
 const { readdirSync, readFileSync } = await import('node:fs')
 const w = fakeWorld()
 await legacyDream(w, '<!-- orca-goals: copy of 2026-11-01.md -->\n' + dream('Old').replaceAll('2026-12-05', '2026-11-01'))
 dreamTools(w).dream_write({ markdown: dream('Tonight') })
 const state = readState(w.home, w.env)
 // The old dream's lines were valid until 2026-11-15; today is 2026-12-05.
 assert.ok(!Object.values(state.reflection.dream.claims).some(c => /Old note/.test(c.text)))
 assert.equal(readdirSync(join(w.home, 'mind/reflection/archive/dream')).length, 5)
 assert.ok(state.reflection.dream.recentArchived.length >= 5)
 assert.doesNotMatch(readFileSync(join(w.home, 'mind/reflection/dream.md'), 'utf8'), /Old note/)
})

// --- Round 2 review ---------------------------------------------------------

test('round 2: a symlinked latest.md is refused before anything is read, archived or imported', async () => {
 const { mkdirSync, mkdtempSync, symlinkSync, existsSync } = await import('node:fs')
 const { tmpdir } = await import('node:os')
 for (const tool of ['dream_write', 'reflection_update']) {
  const w = fakeWorld()
  const outside = join(mkdtempSync(join(tmpdir(), 'orca-goals-outside-')), 'outside.md')
  writeFileSync(outside, dream('Outside'))
  mkdirSync(join(w.home, 'dreams/alignment'), { recursive: true })
  symlinkSync(outside, join(w.home, 'dreams/alignment/latest.md'))
  const t = dreamTools(w)
  assert.throws(() => tool === 'dream_write' ? t.dream_write({ markdown: dream('Tonight') }) : t.reflection_update({ target: 'dream', claims: [] }), /symlink/)
  assert.equal(existsSync(join(w.home, 'mind/reflection/archive/dream-documents')), false, tool)
  assert.equal(readState(w.home, w.env).reflection?.dream, undefined, tool)
 }
})

test('round 2: an unchanged dream still expires its claims and migrates legacy imports', async () => {
 const w = fakeWorld()
 const body = dream('Same')
 dreamTools(w, () => new Date('2026-12-01T12:00:00Z')).dream_write({ markdown: body, date: '2026-12-01' })
 // A legacy import with no expiry, as written before the bounded projection.
 const { updateState } = await import('../lib/state.mjs')
 updateState(w.home, s => ({ ...s, reflection: { ...s.reflection, dream: { ...s.reflection.dream, claims: { ...s.reflection.dream.claims, legacy: { id: 'legacy', text: 'Legacy friction.', date: '2026-11-01', source: '[chat:fixture-chat 2026-11-01]', speaker: 'unknown (imported Markdown)', kind: 'observation', section: 'Current frictions', valid_until: null, supersedes: [], evidence: [], history: [], legacyLine: '- Legacy friction. [chat:fixture-chat 2026-11-01]' } } } } }), w.env)
 assert.ok(Object.values(readState(w.home, w.env).reflection.dream.claims).some(c => /Same note/.test(c.text)))
 // Same body on 2026-12-30: the hash is unchanged, yet the claims expire.
 dreamTools(w, () => new Date('2026-12-30T12:00:00Z')).dream_write({ markdown: body, date: '2026-12-30' })
 const claims = readState(w.home, w.env).reflection.dream.claims
 assert.ok(!Object.values(claims).some(c => /Same note|Legacy friction/.test(c.text)), JSON.stringify(Object.values(claims).map(c => [c.text, c.valid_until])))
 assert.ok(readState(w.home, w.env).reflection.dream.recentArchived.some(a => a.id === 'legacy'))
})

test('round 2: lines that expire on import keep their archive references', async () => {
 const w = fakeWorld()
 const t = dreamTools(w)
 t.dream_write({ markdown: dream('Tonight') })
 const rev = readState(w.home, w.env).reflection.dream.rev
 // An owner adds an already old dated line; it expires on its first import.
 const { readFileSync } = await import('node:fs')
 const latest = join(w.home, 'dreams/alignment/latest.md')
 writeFileSync(latest, readFileSync(latest, 'utf8').replace('<!-- orca-goals: copy of 2026-12-05.md -->', '<!-- orca-goals: copy of 2026-10-01.md -->') + '\n- Very old friction. [chat:fixture-chat 2026-10-01]\n')
 // The dream_write import path (reflection_update already kept these).
 const { importDreamDocument } = await import('../lib/tools/reflection.mjs')
 importDreamDocument(w.home, w.env, '2026-12-05')
 const ledger = readState(w.home, w.env).reflection.dream
 assert.ok(ledger.rev > rev)
 assert.ok(ledger.recentArchived.some(a => /expired/.test(a.status)))
})

test('round 2: the invalid-date warning for USER.md says the date was kept as written', async () => {
 const w = fakeWorld()
 writeFileSync(join(w.home, 'USER.md'), '# Owner\n\nShared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.\n\n- Bad date preference. [chat:fixture-chat 2026-99-01]\n')
 const result = dreamTools(w).reflection_update({ target: 'user', claims: [] })
 assert.match(result.warning, /kept as written/)
})

// --- Round 3 review ---------------------------------------------------------

test('round 3: a Dream that repeats an imported line re-cites it and extends its expiry', async () => {
 const w = fakeWorld()
 // The same cited lines in two publications; the second adds one line.
 const body = dream('Repeated').replaceAll('2026-12-05', '2026-11-30')
 dreamTools(w, () => new Date('2026-12-01T12:00:00Z')).dream_write({ markdown: body, date: '2026-12-01' })
 dreamTools(w, () => new Date('2026-12-10T12:00:00Z')).dream_write({ markdown: body.replace('## Current frictions\n\n', '## Current frictions\n\n- A new friction. [chat:fixture-chat 2026-12-09]\n'), date: '2026-12-10' })
 const claim = Object.values(readState(w.home, w.env).reflection.dream.claims).find(c => /Repeated note for Current frictions/.test(c.text))
 assert.equal(claim.valid_until, '2026-12-24')
 dreamTools(w, () => new Date('2026-12-16T12:00:00Z')).reflection_update({ target: 'dream', claims: [] })
 const { readFileSync } = await import('node:fs')
 const latest = readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8')
 for (const section of SECTIONS) assert.match(latest, new RegExp(`Repeated note for ${section}`))
})
