import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { runNow } from '../lib/enroll.mjs'
import { latestStudyCheckpoint, runPrecheck } from '../lib/precheck.mjs'
import { runCorrelationPath, pruneRunCorrelations, recordPrecheck } from '../lib/health.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { writeInHome } from '../lib/files.mjs'
import { recordInboxAnswers, enqueueDecision, deliverInbox } from '../lib/inbox.mjs'
import { BOT_ID, fakeWorld, fakeOrca } from './helpers.mjs'
import { fsOps } from '../lib/platform.mjs'

const now = new Date('2026-12-05T12:00:00Z')
const tools = (w, session = {}, extra = {}) => Object.fromEntries(allTools({ ...w, session, clock: () => now, ...extra }).map(t => [t.name, t.handler]))

test('correcting validation for one target preserves another target failure', () => {
  const w = fakeWorld(); const session = {}; const t = tools(w, session)
  for (const slug of ['first', 'second']) {
    mkdirSync(join(w.home, `goals/${slug}`), { recursive: true })
    writeFileSync(join(w.home, `goals/${slug}/GOAL.md`), '---\ntitle: Fixture\nkind: learning\n---\n# Learn\n')
  }
  updateState(w.home, s => ({ ...s, goals: Object.fromEntries(['first', 'second'].map(slug => [slug, { status: 'active', kind: 'learning', files: true, title: 'Fixture', item: 1 }])) }), w.env)
  const input = { revision: 0, topic: 'Fixture', band: 'learning', last_evidence: 'Observation [chat:fixture 2026-12-04]', next_review: '2026-12-06', prompts: ['First?', 'Second?'] }
  assert.throws(() => t.topic_upsert({ ...input, slug: 'first', band: 'invalid' }))
  t.topic_upsert({ ...input, slug: 'second' })
  assert.equal(session.toolErrors, 1)
  t.topic_upsert({ ...input, slug: 'first' })
  assert.equal(session.toolErrors, 0)
})

test('a newer cleared Study checkpoint wins over retained older blocked input', () => {
  const cleared = { blocked: false, fingerprint: 'same', goalFingerprint: 'same' }
  assert.deepEqual(latestStudyCheckpoint({ studyDueChecked: cleared, healthRuns: {
    old: { key: 'study', started: 1, inputProgress: { committed: true, studyDueChecked: { ...cleared, blocked: true } } },
    current: { key: 'study', started: 2, inputProgress: { committed: true, studyDueChecked: cleared } },
  } }), cleared)
})

test('a newer blocked Study report without coverage wins over an older committed clear', () => {
  const cleared = { blocked: false, fingerprint: 'same', goalFingerprint: 'same' }
  const blocked = { ...cleared, blocked: true }
  assert.deepEqual(latestStudyCheckpoint({ studyDueChecked: blocked, health: { study: { id: 'current', started: 2, status: 'blocked' } }, healthRuns: {
    old: { key: 'study', started: 1, inputProgress: { committed: true, studyDueChecked: cleared } },
    current: { key: 'study', started: 2, inputProgress: { committed: false, studyDueChecked: blocked } },
  } }), blocked)
})

test('a failed Study report neither records nor selects a copied due checkpoint', () => {
  const w = fakeWorld()
  const cleared = { blocked: false, fingerprint: 'current', goalFingerprint: 'goal' }
  const stale = { ...cleared, blocked: true }
  updateState(w.home, s => ({ ...s, studyDueChecked: stale, health: { study: { id: 'failed', started: 3, status: 'awaiting_report' } }, healthRuns: {
    cleared: { key: 'study', id: 'cleared', started: 2, status: 'ok', inputProgress: { committed: true, studyDueChecked: cleared } },
    failed: { key: 'study', id: 'failed', started: 3, status: 'awaiting_report' },
  } }), w.env)
  tools(w).run_report({ job: 'study', status: 'failed', summary: 'Fixture failure before due review.' })
  const state = readState(w.home, w.env)
  assert.equal(state.healthRuns.failed.inputProgress.studyDueChecked, undefined)
  assert.deepEqual(latestStudyCheckpoint(state), cleared)
  state.healthRuns.failed.inputProgress.studyDueChecked = stale
  assert.deepEqual(latestStudyCheckpoint(state), cleared, 'legacy failed reports with copied checkpoints must also be ignored')
})

test('a crashed dispatch marker expires so direct manual runs can bind their fallback', async () => {
  const w = fakeWorld()
  const orca = fakeOrca({ automations: [{ id: 'automation', name: 'orca-goals: dream', bot: { botId: BOT_ID } }] })
  writeInHome(w.home, runCorrelationPath('pending:automation'), JSON.stringify({ at: Date.now() - 61000, precheck: 'crashed' }), w.env)
  orca.automationRuns = async () => [{ id: 'direct', automationId: 'automation', trigger: 'manual', status: 'dispatched', chatSessionId: 'fixture-session' }]
  const result = await tools({ ...w, orca }, {}, { env: { ...w.env, ORCA_AGENT_SESSION_ID: 'fixture-session' } }).run_context({ job: 'dream' })
  assert.ok(result.precheck_id)
  assert.equal(result.warning, undefined)
  assert.equal(readState(w.home, w.env).healthRuns[result.precheck_id].automationRun, 'direct')
})

test('relationship memory writes bind the invocation snapshot after live health changes', () => {
  const w = fakeWorld(); const session = { reportContracts: new Map([['relationships', 'older']]) }
  recordPrecheck(w.home, 'relationships', null, { id: 'older', status: 'awaiting_report', started: 1 }, w.env)
  recordPrecheck(w.home, 'relationships', null, { id: 'newer', status: 'prechecking', started: 2 }, w.env)
  tools(w, session).memory_update({ claims: [{ id: 'fixture', bank: 'world', text: 'A synthetic fact.', scope: 'fixture', source: '[chat:fixture 2026-12-04]', date: '2026-12-04', speaker: 'unknown' }] })
  assert.equal(session.relationshipMemoryPrecheck, 'older')
})

test('run context waits for dispatch correlation and recovers an evicted snapshot', async () => {
  const w = fakeWorld(); const orca = fakeOrca({ automations: [{ id: 'automation', name: 'orca-goals: dream', bot: { botId: BOT_ID } }] })
  const facts = { id: 'panel', key: 'dream', status: 'awaiting_report', started: now.getTime(), metrics: { force: true }, inputs: { activity: 42 } }
  writeInHome(w.home, runCorrelationPath('pending:automation'), JSON.stringify({ precheck: facts.id, at: Date.now() }), w.env)
  orca.automationRuns = async () => [{ id: 'run', automationId: 'automation', trigger: 'manual', status: 'dispatched', chatSessionId: 'fixture-session' }]
  const binding = tools({ ...w, orca }, {}, { env: { ...w.env, ORCA_AGENT_SESSION_ID: 'fixture-session' } }).run_context({ job: 'dream' })
  await new Promise(resolve => setImmediate(resolve))
  writeInHome(w.home, runCorrelationPath('run'), JSON.stringify({ run: 'run', key: 'dream', precheck: facts.id, facts }), w.env)
  assert.equal((await binding).precheck_id, facts.id)
  assert.equal(readState(w.home, w.env).healthRuns.panel.inputs.activity, 42)
})

test('correlation retention removes only expired plugin receipts', () => {
  const w = fakeWorld()
  const old = runCorrelationPath('old'), recent = runCorrelationPath('recent')
  writeInHome(w.home, old, JSON.stringify({ at: now.getTime() - 8 * 86400000 }), w.env)
  writeInHome(w.home, recent, JSON.stringify({ at: now.getTime() }), w.env)
  writeInHome(w.home, 'mind/run-correlations/owner.txt', 'Keep this.', w.env)
  pruneRunCorrelations(w.home, w.env, now.getTime())
  assert.equal(existsSync(join(w.home, old)), false)
  assert.equal(existsSync(join(w.home, recent)), true)
  assert.equal(readFileSync(join(w.home, 'mind/run-correlations/owner.txt'), 'utf8'), 'Keep this.')
})

test('panel dispatch retains its input facts even if the ledger is evicted during launch', async () => {
  const w = fakeWorld()
  const orca = fakeOrca({ automations: [{ id: 'automation', name: 'orca-goals: dream', bot: { botId: BOT_ID } }] })
  let expected, binding
  orca.automationRuns = async () => expected ? [{ id: 'run', automationId: 'automation', trigger: 'manual', status: 'dispatched', chatSessionId: 'fixture-session' }] : []
  orca.runAutomation = async () => {
    expected = readState(w.home, w.env).health.dream.id
    assert.ok(existsSync(join(w.home, runCorrelationPath(`pending:automation:${expected}`))))
    binding = tools({ ...w, orca }, {}, { env: { ...w.env, ORCA_AGENT_SESSION_ID: 'fixture-session' } }).run_context({ job: 'dream' })
    await new Promise(resolve => setImmediate(resolve))
    updateState(w.home, s => ({ ...s, healthRuns: {} }), w.env)
    return { run: { id: 'run' } }
  }
  await runNow({ ...w, orca, job: 'dream' })
  assert.equal((await binding).precheck_id, expected)
  assert.equal(readState(w.home, w.env).healthRuns[expected].automationRun, 'run')
})

for (const archived of [false, true]) test(`a killed answer scan claim expires with the bounded scan deadline (archived: ${archived})`, async () => {
  const w = fakeWorld(); const orca = fakeOrca()
  const morning = new Date('2026-12-05T09:00:00')
  enqueueDecision(w.home, { kind: 'repair', subject: 'Fixture', body: 'Evidence.' }, w.env, morning)
  const posted = await deliverInbox({ ...w, orca, now: morning })
  if (archived) updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [posted.id]: { ...s.inbox[posted.id], kind: 'idea', status: 'expired', ideaArchivedAt: morning.getTime() } } }), w.env)
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  orca.itemShow = () => { entered(); return new Promise(resolve => { release = resolve }) }
  const running = recordInboxAnswers({ ...w, orca, now: morning, budgetMs: 100 })
  await started
  const claim = readState(w.home, w.env).inbox[posted.id]
  assert.ok(claim.answerRetryAt <= morning.getTime() + 100)
  assert.equal(claim.lastAnswerScan, undefined, 'an unfinished archived read must not consume the daily scan allowance')
  await running
  release({ item: { version: 1 }, events: [] })
})

test('retirement retry state-write failures are surfaced to the caller', async () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, inbox: { fixture: { id: 'fixture', status: 'confirmed', source: { kind: 'retirement', slug: 'fixture' }, cleanup: { pending: true } } } }), w.env)
  const link = fsOps.link
  fsOps.link = () => { throw new Error('fixture state storage unavailable') }
  try { await assert.rejects(recordInboxAnswers({ ...w, orca: fakeOrca(), now }), /Retirement cleanup retry could not be recorded/) }
  finally { fsOps.link = link }
})

test('source collection prepares detached input while preserving scheduled coverage', async () => {
  const w = fakeWorld(); const orca = fakeOrca()
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), 'fixture')
  const scheduled = await runPrecheck({ ...w, orca, job: 'memory-upkeep', force: true, now })
  const before = readState(w.home, w.env).coverage.jobs['memory-upkeep'].pending
  updateState(w.home, s => ({ ...s, sourceSignals: { enabled: true, revision: 1, botId: BOT_ID, scopes: [] } }), w.env)
  const t = tools({ ...w, orca })
  const collected = await t.source_signal_collect({ job: 'memory-upkeep' })
  assert.ok(collected.batch)
  assert.notEqual(collected.batch, before)
  assert.equal(readState(w.home, w.env).coverage.jobs['memory-upkeep'].pending, before)
  assert.equal(t.digest_read({ job: 'memory-upkeep' }).id, collected.batch)
  t.run_report({ job: 'memory-upkeep', status: 'ok', no_change: true, coverage_batch: collected.batch, summary: 'Reviewed local input.' })
  const continuation = t.digest_read({ job: 'memory-upkeep', next: true })
  assert.notEqual(continuation.id, collected.batch)
  assert.equal(t.digest_read({ job: 'memory-upkeep' }).id, continuation.id)
  assert.equal(readState(w.home, w.env).coverage.jobs['memory-upkeep'].pending, before)
  assert.ok(scheduled.precheck.id)
})
