import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { runNow } from '../lib/enroll.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { deliverInbox, resolveDecision, recordInboxAnswers, enqueueDecision } from '../lib/inbox.mjs'
import { fakeWorld, fakeOrca, fakeSession, BOT_ID } from './helpers.mjs'

function world() {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'goals/fixture'), { recursive: true })
  writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '---\ntitle: Fixture goal\nkind: project\nretire_after_no_change: 2\n---\n## Outcome\nRead and summarize fixtures.\n')
  updateState(w.home, s => ({ ...s, goals: { fixture: { slug: 'fixture', title: 'Fixture goal', kind: 'project', status: 'active', files: true, item: 7, created: '2026-12-01', checkin: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' } } }), w.env)
  let now = new Date('2026-12-04T10:00:00')
  const orca = fakeOrca()
  orca.addItem(7)
  const chat = fakeSession(w)
  const tools = (extraEnv = {}) => Object.fromEntries(allTools({ ...w, env: { ...chat.env, ...extraEnv }, orca, clock: () => now }).map(t => [t.name, t.handler]))
  return { ...w, orca, tools, time: () => now, setTime: value => { now = new Date(value) } }
}
function finish(w, tools, no_change = false) {
  const begin = tools.goal_checkin_begin({ slug: 'fixture', cadence: true })
  assert.notEqual(begin.completed, true)
  return tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Checked fixtures', no_change, expected_revision: begin.revision, run_id: begin.run_id })
}
test('successive check-ins remove superseded receipt indexes after publishing the new reference', () => {
  const w = world()
  for (let day = 4; day <= 7; day++) {
    w.setTime(`2026-12-${String(day).padStart(2, '0')}T10:00:00`)
    finish(w, w.tools())
    const record = readState(w.home, w.env).goals.fixture
    const files = readdirSync(join(w.home, 'mind/checkin-index/fixture'))
    assert.deepEqual(files, [record.checkinReceiptIndexFile.split('/').at(-1)])
    assert.equal(JSON.parse(readFileSync(join(w.home, record.checkinReceiptIndexFile))).length, day - 3)
  }
})
test('one result per daily cadence, including duplicate starts and the next day', async () => {
  const w = world()
  const a = w.tools(); const b = w.tools()
  const first = a.goal_checkin_begin({ slug: 'fixture', cadence: true })
  const overlap = b.goal_checkin_begin({ slug: 'fixture', cadence: true })
  a.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'First result', expected_revision: first.revision, run_id: first.run_id })
  assert.throws(() => b.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Late result', expected_revision: overlap.revision, run_id: overlap.run_id }), /stale/)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', orca: w.orca, now: w.time() })).run, false)
  assert.equal(readState(w.home, w.env).goals.fixture.checkpointRevision, 1)
  w.setTime('2026-12-05T10:00:00')
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', orca: w.orca, now: w.time() })).run, true)
  finish(w, w.tools())
  assert.equal(readState(w.home, w.env).goals.fixture.checkpointRevision, 2)
})
test('quiet cadence results queue one retirement question and require its owner-bound approval', async () => {
  const w = world()
  w.orca.state.automations.push({ id: 'own-checkin', name: 'orca-goals: goal-checkin fixture', bot: { botId: BOT_ID } }, { id: 'linked-job', name: 'Custom goal task', item: 7, bot: { botId: BOT_ID } }, { id: 'nested-linked', name: 'Nested goal task', bot: { botId: BOT_ID, item: 7 } }, { id: 'other-bot', name: 'Foreign task', item: 7, bot: { botId: '00000000-0000-4000-8000-000000000002' } }, { id: 'other-job', name: 'Unrelated job', bot: { botId: BOT_ID } })
  finish(w, w.tools(), true)
  w.setTime('2026-12-05T10:00:00')
  finish(w, w.tools(), true)
  const decision = Object.values(readState(w.home, w.env).inbox).find(e => e.kind === 'retirement')
  assert.ok(decision)
  assert.equal(readState(w.home, w.env).goals.fixture.status, 'active')
  w.orca.state.now = w.time().getTime()
  const delivered = await deliverInbox({ ...w, orca: w.orca, now: w.time() })
  assert.equal(delivered.status, 'delivered')
  const ask = w.orca.state.items[delivered.item].find(e => e.id === delivered.askEvent)
  assert.deepEqual(ask.data.ask.questions[0].options.map(o => o.label), ['Approve', 'Not now'])
  const botAnswer = w.orca.comment(delivered.item, 'Approve', { actor: { kind: 'bot', botId: BOT_ID }, at: w.time().toISOString() })
  botAnswer.data.answers = ask.id
  assert.equal((await resolveDecision({ ...w, id: decision.id, orca: w.orca, now: w.time() })).status, 'awaiting-owner')
  const answer = w.orca.comment(delivered.item, 'Approve', { at: new Date(w.time().getTime() + 1000).toISOString() })
  answer.data.answers = ask.id
  assert.equal((await resolveDecision({ ...w, id: decision.id, orca: w.orca, now: w.time() })).status, 'confirmed')
  assert.equal(readState(w.home, w.env).goals.fixture.status, 'closed')
  assert.deepEqual(w.orca.state.automations.map(a => a.id), ['linked-job', 'nested-linked', 'other-bot', 'other-job'])
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', orca: w.orca, now: w.time() })).run, false)
})

test('weekly cadence uses local due days and keeps a high-water mark on clock rollback', () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { fixture: { ...s.goals.fixture, checkin: 'FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=0' } } }), w.env)
  finish(w, w.tools()) // Friday
  w.setTime('2026-12-06T10:00:00')
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  w.setTime('2026-12-07T08:59:59')
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  w.setTime('2026-12-07T09:00:00')
  finish(w, w.tools())
  w.setTime('2026-12-04T10:00:00')
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
})

test('forced health alone cannot authorize manual mode; ad hoc results preserve scheduled coverage', async () => {
  const w = world()
  finish(w, w.tools())
  const result = await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', orca: w.orca, now: w.time(), force: true })
  assert.equal(result.run, true)
  assert.throws(() => w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true, force_id: result.precheck.id }), /verified manual invocation/)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  const tools = w.tools()
  const begin = tools.goal_checkin_begin({ slug: 'fixture' })
  tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Ad hoc result', expected_revision: begin.revision, run_id: begin.run_id })
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', orca: w.orca, now: w.time() })).run, false)
  assert.equal(readState(w.home, w.env).goals.fixture.checkpointRevision, 2)
})

test('precheck repairs a committed interruption without launching another result', async () => {
  const w = world()
  finish(w, w.tools())
  updateState(w.home, s => ({ ...s, goals: { fixture: { ...s.goals.fixture, checkinCommit: { ...s.goals.fixture.checkinCommit, complete: false } } } }), w.env)
  const result = await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', orca: w.orca, now: w.time() })
  assert.equal(result.run, false)
  const goal = readState(w.home, w.env).goals.fixture
  assert.equal(goal.checkinCommit.complete, true)
  assert.equal(goal.checkpointRevision, 1)
})

async function retirement(w) {
  finish(w, w.tools(), true)
  w.setTime('2026-12-05T10:00:00')
  finish(w, w.tools(), true)
  const entry = Object.values(readState(w.home, w.env).inbox).find(e => e.kind === 'retirement')
  w.orca.state.now = w.time().getTime()
  const delivered = await deliverInbox({ ...w, now: w.time() })
  return { entry, delivered }
}
function ownerAnswer(w, delivered, label) {
  const answer = w.orca.comment(delivered.item, label, { at: new Date(w.time().getTime() + 1000).toISOString() })
  answer.data.answers = delivered.askEvent
}

test('a newer attributed Not now holds a legacy retirement approval during an outage', async () => {
  const w = world()
  const { entry, delivered } = await retirement(w)
  const automation = { id: 'retiring-checkin', name: 'orca-goals: goal-checkin fixture', item: 7, bot: { botId: BOT_ID } }
  w.orca.state.automations.push(automation)
  ownerAnswer(w, delivered, 'Approve')
  const reply = w.orca.comment(delivered.item, 'Not now', {
    at: new Date(w.time().getTime() + 2000),
    actor: { kind: 'owner', person: { accountId: 'account-owner' } },
  })
  reply.data.answers = delivered.askEvent
  const call = w.orca.call
  let identityAvailable = false
  w.orca.call = async (args, options) => args[0] === 'auth'
    ? (identityAvailable ? { state: 'signed-in', userId: 'account-owner' } : null)
    : call(args, options)

  await recordInboxAnswers({ ...w, now: w.time() })
  assert.equal(readState(w.home, w.env).inbox[entry.id].status, 'delivered')
  assert.equal(readState(w.home, w.env).goals.fixture.status, 'active')
  assert.ok(w.orca.state.automations.includes(automation))

  identityAvailable = true
  await recordInboxAnswers({ ...w, now: w.time() })
  const state = readState(w.home, w.env)
  assert.equal(state.inbox[entry.id].answer.event, reply.id)
  assert.equal(state.inbox[entry.id].status, 'pending')
  assert.equal(state.goals.fixture.status, 'active')
  assert.ok(w.orca.state.automations.includes(automation))
})

test('retirement cleanup keeps the real client after the answer-read budget expires', async () => {
  const w = world(); const { entry, delivered } = await retirement(w)
  ownerAnswer(w, delivered, 'Approve')
  w.orca.state.automations.push({ id: 'retiring-checkin', name: 'orca-goals: goal-checkin fixture', item: 7, bot: { botId: BOT_ID } })
  const show = w.orca.itemShow.bind(w.orca); const list = w.orca.listAutomations.bind(w.orca)
  w.orca.itemShow = async (...args) => { await new Promise(resolve => setTimeout(resolve, 20)); return show(...args) }
  w.orca.listAutomations = async () => {
    assert.equal(readState(w.home, w.env).goals.fixture.status, 'closed')
    assert.equal(readState(w.home, w.env).inbox[entry.id].cleanup.pending, true)
    await new Promise(resolve => setTimeout(resolve, 150))
    return list()
  }
  await recordInboxAnswers({ ...w, now: w.time(), budgetMs: 100 })
  assert.equal(w.orca.state.automations.length, 0)
  assert.equal(readState(w.home, w.env).inbox[entry.id].cleanup.pending, false)
  assert.equal(readState(w.home, w.env).inbox[entry.id].cleanupError, null)
})

test('a quiet inbox precheck retries failed cleanup on an already confirmed retirement', async () => {
  const w = world(); const { entry, delivered } = await retirement(w)
  ownerAnswer(w, delivered, 'Approve')
  w.orca.state.automations.push({ id: 'retiring-checkin', name: 'orca-goals: goal-checkin fixture', item: 7, bot: { botId: BOT_ID } })
  const call = w.orca.call.bind(w.orca)
  w.orca.call = async args => { if (args[0] === 'automations' && args[1] === 'remove') throw new Error('Temporary removal failure'); return call(args) }
  await recordInboxAnswers({ ...w, now: w.time() })
  assert.equal(readState(w.home, w.env).inbox[entry.id].cleanup.pending, true)
  assert.equal(w.orca.state.automations.length, 1)
  w.orca.call = call
  w.setTime('2026-12-05T10:06:00')
  const precheck = await runPrecheck({ ...w, job: 'inbox-delivery', now: w.time() })
  assert.equal(precheck.run, false)
  assert.equal(w.orca.state.automations.length, 0)
  assert.equal(readState(w.home, w.env).inbox[entry.id].cleanup.pending, false)
  assert.equal(readState(w.home, w.env).inbox[entry.id].cleanupError, null)
})

test('permanently failed retirement cleanup backs off without blocking another due card', async () => {
  const w = world(); const { entry, delivered } = await retirement(w)
  ownerAnswer(w, delivered, 'Approve')
  w.orca.listAutomations = async () => { throw new Error('Temporary listing failure') }
  await resolveDecision({ ...w, id: entry.id, now: w.time() })
  updateState(w.home, s => ({ ...s, goals: {} }), w.env)
  const repair = enqueueDecision(w.home, { kind: 'repair', subject: 'Unrelated card', body: 'Independent evidence.' }, w.env, w.time())
  w.orca.listAutomations = async () => []
  w.setTime('2026-12-05T10:06:00')
  await recordInboxAnswers({ ...w, now: w.time() })
  const failed = readState(w.home, w.env).inbox[entry.id]
  assert.ok(failed.cleanup.retryAt > w.time().getTime())
  const versions = () => readdirSync(join(w.home, 'mind/state')).length
  const count = versions()
  await recordInboxAnswers({ ...w, now: w.time() })
  assert.equal(versions(), count)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: w.time() })).run, true)
  assert.equal(readState(w.home, w.env).inbox[repair.id].status, 'pending')
})

test('a cleanup state-write failure is isolated from the answer scan and other delivery', async () => {
  const { fsOps } = await import('../lib/platform.mjs')
  const w = world(); const { entry, delivered } = await retirement(w)
  ownerAnswer(w, delivered, 'Approve')
  const list = w.orca.listAutomations
  w.orca.listAutomations = async () => { throw new Error('Temporary listing failure') }
  await resolveDecision({ ...w, id: entry.id, now: w.time() })
  w.orca.listAutomations = list; w.setTime('2026-12-05T10:06:00')
  enqueueDecision(w.home, { kind: 'repair', subject: 'Other card', body: 'Independent evidence.' }, w.env, w.time())
  const link = fsOps.link; let injected = false
  fsOps.link = (from, to) => {
    const state = String(to).endsWith('.json') && JSON.parse(readFileSync(from, 'utf8')).state
    if (!injected && state?.inbox?.[entry.id]?.cleanup?.pending) { injected = true; throw new Error('Synthetic cleanup state failure') }
    return link(from, to)
  }
  try { await recordInboxAnswers({ ...w, now: w.time() }) } finally { fsOps.link = link }
  assert.equal(injected, true)
  assert.match(readState(w.home, w.env).inbox[entry.id].cleanupError, /Synthetic cleanup state failure/)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: w.time() })).run, true)
})

test('Not now snoozes retirement and continued quiet checks do not duplicate it', async () => {
  const w = world()
  const { entry, delivered } = await retirement(w)
  ownerAnswer(w, delivered, 'Not now')
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: w.time() })).status, 'snoozed')
  w.setTime('2026-12-06T10:00:00')
  finish(w, w.tools(), true)
  assert.equal(Object.values(readState(w.home, w.env).inbox).filter(e => e.kind === 'retirement').length, 1)
  assert.equal(readState(w.home, w.env).goals.fixture.status, 'active')
  assert.equal((await deliverInbox({ ...w, now: w.time() })).status, 'hold')
})

test('progress or owner edits invalidate an outstanding retirement approval', async () => {
  for (const change of ['progress', 'edit']) {
    const w = world()
    const { entry, delivered } = await retirement(w)
    if (change === 'progress') { w.setTime('2026-12-06T10:00:00'); finish(w, w.tools(), false) }
    else writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '# Changed owner goal\n')
    ownerAnswer(w, delivered, 'Approve')
    assert.equal((await resolveDecision({ ...w, id: entry.id, now: w.time() })).status, 'stale')
    assert.equal(readState(w.home, w.env).goals.fixture.status, 'active')
  }
})

test('retirement is disabled by owner policy and blocked results never count as quiet success', () => {
  const w = world()
  writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '---\nretire_after_no_change: 0\n---\n# Fixture\n')
  finish(w, w.tools(), true)
  w.setTime('2026-12-05T10:00:00'); finish(w, w.tools(), true)
  assert.equal(Object.values(readState(w.home, w.env).inbox || {}).length, 0)
  w.setTime('2026-12-06T10:00:00')
  const tools = w.tools(); const begin = tools.goal_checkin_begin({ slug: 'fixture', cadence: true })
  tools.goal_checkin_advance({ slug: 'fixture', status: 'blocked', reason: 'Source unavailable', next_step: 'Retry next cadence', no_change: true, expected_revision: begin.revision, run_id: begin.run_id })
  assert.equal(readState(w.home, w.env).goals.fixture.quietCadences, 0)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
})

async function approveGate(w, call) {
  const request = await call()
  assert.equal(request.needs_approval, true)
  const ask = w.orca.comment(request.item, request.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(w.time().getTime() + 100).toISOString() })
  ask.data.ask = { context: request.context, questions: [{ prompt: request.question, options: request.options.map(label => ({ label })) }] }
  ownerAnswer(w, { item: request.item, askEvent: ask.id }, 'Approve')
  const result = await call()
  assert.notEqual(result.needs_approval, true)
  return result
}

test('pause, resume and stop fence runs; resume cannot repeat the completed cadence', async () => {
  const w = world()
  const { entry, delivered } = await retirement(w)
  const tools = w.tools()
  const stale = tools.goal_checkin_begin({ slug: 'fixture' })
  await approveGate(w, () => tools.goal_control({ slug: 'fixture', action: 'pause' }))
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', now: w.time() })).run, false)
  await approveGate(w, () => tools.goal_control({ slug: 'fixture', action: 'resume' }))
  assert.throws(() => tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'stale', run_id: stale.run_id, expected_revision: stale.revision }), /stale/)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  ownerAnswer(w, delivered, 'Approve')
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: w.time() })).status, 'stale')
  assert.equal(readState(w.home, w.env).goals.fixture.quietCadences, 0)
  await approveGate(w, () => tools.goal_close({ slug: 'fixture', reason: 'Owner stopped this goal' }))
  assert.throws(() => w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }), /closed/)
})

test('owner rescheduling fences old snapshots and starts a new occurrence epoch', async () => {
  const w = world()
  finish(w, w.tools())
  const tools = w.tools()
  const stale = tools.goal_checkin_begin({ slug: 'fixture' })
  await approveGate(w, () => tools.goal_checkin_schedule({ slug: 'fixture', schedule: 'FREQ=DAILY;BYHOUR=11;BYMINUTE=0' }))
  assert.throws(() => tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'stale', run_id: stale.run_id, expected_revision: stale.revision }), /stale/)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true, 'new schedule is not due before 11')
  w.setTime('2026-12-04T11:00:00')
  finish(w, w.tools())
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
})


test('retirement resolution exposes incomplete cleanup, including on a repeated resolve', async () => {
  for (const failure of ['list', 'remove']) {
    const w = world()
    const { entry, delivered } = await retirement(w)
    w.orca.state.automations.push({ id: 'linked', name: 'orca-goals: goal-followup fixture', item: 7, bot: { botId: BOT_ID } })
    if (failure === 'list') w.orca.listAutomations = async () => { throw new Error('Listing unavailable') }
    else {
      const call = w.orca.call
      w.orca.call = async args => {
        if (args[0] === 'automations' && args[1] === 'remove') throw new Error('Removal unavailable')
        return call(args)
      }
    }
    ownerAnswer(w, delivered, 'Approve')
    const result = await w.tools().decision_resolve({ id: entry.id })
    assert.equal(result.goal_status, 'closed')
    assert.ok(result.cleanup.error)
    assert.match(result.next, /cleanup is incomplete/)
    if (failure === 'remove') assert.equal(result.cleanup.remove_by_hand.length, 1)
    const again = await w.tools().decision_resolve({ id: entry.id })
    assert.deepEqual(again.cleanup, result.cleanup)
    assert.match(again.next, /cleanup is incomplete/)
    assert.equal(readState(w.home, w.env).goals.fixture.status, 'closed')
    assert.ok(readState(w.home, w.env).inbox[entry.id].cleanupError)
  }
})

test('retirement inbox write failure cannot turn a committed checkpoint into failure', async () => {
  const { fsOps } = await import('../lib/platform.mjs')
  const w = world()
  finish(w, w.tools(), true)
  w.setTime('2026-12-05T10:00:00')
  const rename = fsOps.rename
  fsOps.rename = (from, to) => {
    if (String(to).replaceAll('\\', '/').includes('/mind/inbox/')) throw new Error('Inbox unavailable')
    return rename(from, to)
  }
  let result
  try { result = finish(w, w.tools(), true) } finally { fsOps.rename = rename }
  assert.match(result.retirement_warning, /Inbox unavailable/)
  assert.equal(readState(w.home, w.env).goals.fixture.checkpointRevision, 2)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  w.orca.state.now = w.time().getTime()
  assert.equal((await deliverInbox({ ...w, now: w.time() })).status, 'delivered')
})

test('stale or overlapping forced health cannot relabel an ordinary scheduled result', async () => {
  const w = world()
  const forced = await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', now: w.time(), force: true })
  // A forced precheck remains awaiting_report, but this invocation did not request it.
  finish(w, w.tools(), true)
  assert.ok(readState(w.home, w.env).goals.fixture.cadenceResult)
  assert.equal(readState(w.home, w.env).goals.fixture.manualCadenceResult, undefined)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  w.setTime('2026-12-05T10:00:00')
  const scheduled = w.tools()
  const begin = scheduled.goal_checkin_begin({ slug: 'fixture', cadence: true })
  const newer = await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', now: w.time(), force: true })
  assert.throws(() => w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true, force_id: forced.precheck.id }), /verified manual invocation/)
  scheduled.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Scheduled despite overlap', no_change: true, expected_revision: begin.revision, run_id: begin.run_id })
  assert.equal(readState(w.home, w.env).goals.fixture.quietCadences, 2)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  assert.throws(() => w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true, force_id: newer.precheck.id }), /verified manual invocation/)
})


test('actual runNow dispatch resolves a forced invocation after a completed cadence', async () => {
  const w = world()
  finish(w, w.tools())
  w.orca.state.automations.push({ id: 'checkin', name: 'orca-goals: goal-checkin fixture', bot: { botId: BOT_ID } })
  const runs = []
  w.orca.automationRuns = async id => runs.filter(r => r.automationId === id)
  w.orca.runAutomation = async id => {
    const run = { id: 'manual-run-1', automationId: id, trigger: 'manual', chatSessionId: 'manual-chat', createdAt: w.time().getTime() }
    runs.push(run)
    return { run }
  }
  assert.equal(await runNow({ ...w, job: 'goal-checkin', goal: 'fixture' }), 'checkin')
  assert.equal(readState(w.home, w.env).manualCheckins, undefined)
  const manual = w.tools({ ORCA_AGENT_SESSION_ID: 'manual-chat' })
  const context = await manual.goal_checkin_context({ slug: 'fixture' })
  assert.equal(context.force_id, 'manual-run-1')
  const begin = manual.goal_checkin_begin({ slug: 'fixture', ...context })
  assert.notEqual(begin.completed, true)
  manual.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Fresh Run now result', expected_revision: begin.revision, run_id: begin.run_id })
  assert.equal(readState(w.home, w.env).goals.fixture.checkpointRevision, 2)
  assert.equal(manual.goal_checkin_begin({ slug: 'fixture', ...await manual.goal_checkin_context({ slug: 'fixture' }) }).completed, true)
  runs.push({ id: 'scheduled-run', automationId: 'checkin', trigger: 'scheduled', chatSessionId: 'scheduled-chat' })
  const scheduled = w.tools({ ORCA_AGENT_SESSION_ID: 'scheduled-chat' })
  assert.deepEqual(await scheduled.goal_checkin_context({ slug: 'fixture' }), { cadence: true })
  assert.equal(scheduled.goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  // Direct CLI Run now has no plugin precheck record, but still owns a unique manual run.
  runs.push({ id: 'direct-manual', automationId: 'checkin', trigger: 'manual', chatSessionId: 'direct-chat', createdAt: w.time().getTime() })
  const direct = w.tools({ ORCA_AGENT_SESSION_ID: 'direct-chat' })
  const directContext = await direct.goal_checkin_context({ slug: 'fixture' })
  assert.equal(directContext.force_id, 'direct-manual')
  assert.notEqual(direct.goal_checkin_begin({ slug: 'fixture', ...directContext }).completed, true)
})

test('changed delivered retirement questions leave the inbox with or without an answer', async () => {
  for (const answer of [null, 'Approve', 'Not now']) {
    const w = world()
    const { entry, delivered } = await retirement(w)
    writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '# Owner changed the plan\n')
    if (answer) ownerAnswer(w, delivered, answer)
    await deliverInbox({ ...w, now: w.time() })
    assert.equal(readState(w.home, w.env).inbox[entry.id].status, 'stale')
    assert.equal((await w.tools().decision_list({})).decisions.some(e => e.id === entry.id), false)
    assert.equal(readState(w.home, w.env).goals.fixture.status, 'active')
  }
})

test('no_change rejects non-booleans; ad hoc quiet results preserve but do not extend the streak', () => {
  const w = world()
  finish(w, w.tools(), true)
  const tools = w.tools()
  const begin = tools.goal_checkin_begin({ slug: 'fixture' })
  const result = { slug: 'fixture', status: 'advanced', checkpoint: 'Ad hoc checked', expected_revision: begin.revision, run_id: begin.run_id }
  for (const value of ['false', 'true', 1, null, {}]) assert.throws(() => tools.goal_checkin_advance({ ...result, no_change: value }), /no_change must be boolean/)
  assert.equal(readState(w.home, w.env).goals.fixture.quietCadences, 1)
  tools.goal_checkin_advance({ ...result, no_change: true })
  assert.equal(readState(w.home, w.env).goals.fixture.quietCadences, 1)
  const next = tools.goal_checkin_begin({ slug: 'fixture' })
  tools.goal_checkin_advance({ ...result, run_id: next.run_id, expected_revision: next.revision, no_change: false })
  assert.equal(readState(w.home, w.env).goals.fixture.quietCadences, 0)
})

test('the first upgraded scheduled precheck and begin respect the legacy checkpoint day', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { fixture: { ...s.goals.fixture, lastCheckin: '2026-12-04', checkpoint: 'Legacy result', checkpointRevision: 1 } } }), w.env)
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', now: w.time() })).run, false)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  w.setTime('2026-12-05T10:00:00')
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', now: w.time() })).run, true)
  finish(w, w.tools())
  assert.equal(readState(w.home, w.env).goals.fixture.checkpointRevision, 2)
})


test('unsupported and empty history continue the scheduled cadence', async () => {
  for (const history of [null, []]) {
    const w = world()
    w.orca.state.automations.push({ id: 'checkin', name: 'orca-goals: goal-checkin fixture', bot: { botId: BOT_ID } })
    w.orca.automationRuns = async () => history
    const tools = w.tools({ ORCA_AGENT_SESSION_ID: 'event-chat' })
    const context = await tools.goal_checkin_context({ slug: 'fixture' })
    assert.equal(context.cadence, true)
    assert.equal(context.force_id, undefined)
    const begin = tools.goal_checkin_begin({ slug: 'fixture', ...context })
    assert.notEqual(begin.completed, true)
    tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Scheduled without manual history', expected_revision: begin.revision, run_id: begin.run_id })
    assert.equal(tools.goal_checkin_begin({ slug: 'fixture', ...context }).completed, true)
  }
})

test('missing Orca MCP session identity visibly explains unresolved Run now', async () => {
  const w = world()
  finish(w, w.tools())
  const context = await w.tools({ ORCA_AGENT_SESSION_ID: undefined }).goal_checkin_context({ slug: 'fixture' })
  assert.match(context.warning, /Run now cannot be resolved: Orca session id unavailable/)
  assert.equal(context.force_id, undefined)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', ...context }).completed, true)
})

test('retirement confirm records incomplete cleanup if status publication or final recording throws', async () => {
  const { fsOps } = await import('../lib/platform.mjs')
  for (const failure of ['status', 'record']) {
    const w = world()
    const { entry, delivered } = await retirement(w)
    ownerAnswer(w, delivered, 'Approve')
    const rename = fsOps.rename; const link = fsOps.link
    if (failure === 'status') w.orca.state.automations.push({ id: 'linked-status', name: 'orca-goals: goal-followup fixture', item: 7, bot: { botId: BOT_ID } })
    if (failure === 'status') fsOps.rename = (from, to) => {
      if (String(to).replaceAll('\\', '/').endsWith('/STATUS.md')) throw new Error('Status projection unavailable')
      return rename(from, to)
    }
    else w.orca.listAutomations = async () => {
      fsOps.link = () => { throw new Error('State recording unavailable') }
      return []
    }
    let result
    try { result = await resolveDecision({ ...w, id: entry.id, now: w.time() }) }
    finally { fsOps.rename = rename; fsOps.link = link }
    assert.equal(result.goal_status, 'closed')
    assert.ok(result.cleanup.error)
    if (failure === 'status') assert.deepEqual(result.cleanup.removed, ['linked-status'])
    const persisted = readState(w.home, w.env).inbox[entry.id]
    assert.ok(persisted.cleanup.error)
    assert.ok(persisted.cleanupError)
    const again = await w.tools().decision_resolve({ id: entry.id })
    assert.match(again.next, /cleanup is incomplete/)
    assert.equal(readState(w.home, w.env).goals.fixture.status, 'closed')
  }
})


test('manual work cannot move a legacy goal’s frozen coverage date forward', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { fixture: { ...s.goals.fixture, lastCheckin: '2026-12-03' } } }), w.env)
  const tools = w.tools()
  const begin = tools.goal_checkin_begin({ slug: 'fixture' })
  tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Manual work today', expected_revision: begin.revision, run_id: begin.run_id })
  assert.equal(readState(w.home, w.env).goals.fixture.legacyCadenceThrough, '2026-12-03')
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', now: w.time() })).run, true)
  assert.notEqual(tools.goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
})


test('listing failures and missing automations preserve scheduled authority', async () => {
  for (const failure of ['list', 'missing']) {
    const w = world()
    if (failure === 'list') w.orca.listAutomations = async () => { throw new Error('Listing unavailable') }
    const tools = w.tools({ ORCA_AGENT_SESSION_ID: 'background-chat' })
    const context = await tools.goal_checkin_context({ slug: 'fixture' })
    assert.equal(context.cadence, true)
    assert.equal(context.force_id, undefined)
    assert.match(context.warning, /scheduled cadence/)
    assert.notEqual(tools.goal_checkin_begin({ slug: 'fixture', ...context }).completed, true)
    assert.throws(() => tools.goal_checkin_begin({ slug: 'fixture', cadence: true, force_id: 'unverified' }), /verified manual/)
  }
})

test('manual dispatch waits for visibility, with a bounded scheduled fallback', async () => {
  for (const visibleAfter of [2, Infinity]) {
    const w = world()
    finish(w, w.tools())
    w.orca.state.automations.push({ id: 'checkin', name: 'orca-goals: goal-checkin fixture', bot: { botId: BOT_ID } })
    let reads = 0
    w.orca.automationRuns = async () => ++reads >= visibleAfter ? [{ id: 'manual-visible', automationId: 'checkin', trigger: 'manual', chatSessionId: 'delayed-chat' }] : []
    const tools = w.tools({ ORCA_AGENT_SESSION_ID: 'delayed-chat' })
    const context = await tools.goal_checkin_context({ slug: 'fixture' })
    assert.ok(reads >= 2 && reads <= 3)
    assert.equal(context.force_id, visibleAfter === 2 ? 'manual-visible' : undefined)
    assert.equal(tools.goal_checkin_begin({ slug: 'fixture', ...context }).completed === true, visibleAfter === Infinity)
  }
})

test('pre-upgrade setup coverage stays frozen after a later ad hoc result', () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { fixture: { ...s.goals.fixture, setupId: 'legacy-setup', lastCheckin: '2026-12-04' } } }), w.env)
  assert.equal(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  w.setTime('2026-12-05T10:00:00')
  const tools = w.tools()
  const begin = tools.goal_checkin_begin({ slug: 'fixture' })
  tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Ad hoc result', run_id: begin.run_id, expected_revision: begin.revision })
  assert.notEqual(w.tools().goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
})

test('successful close retry clears confirmed retirement cleanup warnings', async () => {
  const w = world()
  const { entry, delivered } = await retirement(w)
  const list = w.orca.listAutomations
  w.orca.listAutomations = async () => { throw new Error('Temporary listing failure') }
  ownerAnswer(w, delivered, 'Approve')
  assert.ok((await w.tools().decision_resolve({ id: entry.id })).cleanup.error)
  w.orca.listAutomations = list
  await w.tools().goal_close({ slug: 'fixture', reason: 'Retry cleanup' })
  for (let i = 0; i < 2; i++) {
    const result = await w.tools().decision_resolve({ id: entry.id })
    assert.ok(!result.cleanup?.error)
    assert.ok(!result.next?.includes('cleanup is incomplete'))
  }
  assert.equal(readState(w.home, w.env).inbox[entry.id].cleanupError, null)
})


test('legacy mutations rebind after another session advances or the owner edits the goal', () => {
  const w = world()
  const tools = w.tools()
  tools.goal_checkin_save_pending({ slug: 'fixture', source_id: 'fixture-input', source: 'fixture', content: 'Saved evidence' })
  finish(w, w.tools())
  writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '# Updated goal\n')
  assert.throws(() => tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Stale legacy result' }), /stale|changed/)
  const result = tools.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Rebound legacy result' })
  assert.equal(result.revision, 2)
})


test('close reports completed cleanup with a retry warning if receipt reconciliation fails', async () => {
 const { fsOps } = await import('../lib/platform.mjs')
 const w = world()
 const { entry, delivered } = await retirement(w)
 const list = w.orca.listAutomations
 w.orca.listAutomations = async () => { throw new Error('Initial cleanup unavailable') }
 ownerAnswer(w, delivered, 'Approve')
 await w.tools().decision_resolve({ id: entry.id })
 const link = fsOps.link
 w.orca.listAutomations = async () => {
  fsOps.link = () => { throw new Error('Receipt persistence unavailable') }
  return []
 }
 let result
 try { result = await w.tools().goal_close({ slug: 'fixture', reason: 'Retry cleanup' }) }
 finally { fsOps.link = link; w.orca.listAutomations = list }
 assert.equal(result.status, 'closed')
 assert.deepEqual(result.removed, [])
 assert.match(result.cleanup_warning, /cleanup succeeded.*receipt/i)
 assert.ok(readState(w.home, w.env).inbox[entry.id].cleanupError)
 await w.tools().goal_close({ slug: 'fixture', reason: 'Retry receipt persistence' })
 assert.equal(readState(w.home, w.env).inbox[entry.id].cleanupError, null)
})


test('receipt recovery migrates once, bounds later reads, and keeps old exact retries', async t => {
 const fs = (await import('node:fs')).default
 const { syncBuiltinESMExports } = await import('node:module')
 const { recoverCheckin } = await import('../lib/tools/goals.mjs')
 const w = world()
 const first = finish(w, w.tools())
 const original = readState(w.home, w.env).goals.fixture.checkinCommit
 let latest
 for (let i = 2; i <= 3000; i++) {
  latest = { ...original, id: i.toString(16).padStart(32, '0'), result: { ...original.result, revision: i } }
  writeFileSync(join(w.home, 'goals/fixture/hidden_files/checkins', `${latest.id}.json`), JSON.stringify(latest))
 }
 updateState(w.home, st => {
  const rec = { ...st.goals.fixture, checkpointRevision: 3000, checkinCommit: { ...latest, complete: false } }
  delete rec.checkinReceiptIndexFile
  delete rec.checkinReceiptIndex
  return { ...st, goals: { fixture: rec } }
 }, w.env)
 recoverCheckin(w.home, 'fixture', w.env)
 assert.equal(readState(w.home, w.env).goals.fixture.checkinReceiptIndex, undefined)
 assert.equal(JSON.parse(readFileSync(join(w.home, readState(w.home, w.env).goals.fixture.checkinReceiptIndexFile))).length, 3000)
 updateState(w.home, st => ({ ...st, goals: { fixture: { ...st.goals.fixture, checkinCommit: { ...st.goals.fixture.checkinCommit, complete: false } } } }), w.env)
 let reads = 0
 const read = fs.readFileSync
 fs.readFileSync = (path, ...args) => {
  if (String(path).replaceAll('\\', '/').includes('/hidden_files/checkins/') && String(path).endsWith('.json')) reads++
  return read(path, ...args)
 }
 syncBuiltinESMExports()
 try { recoverCheckin(w.home, 'fixture', w.env) }
 finally { fs.readFileSync = read; syncBuiltinESMExports() }
 t.diagnostic(`Receipt reads after migration: ${reads} for 3000 retained receipts`)
 assert.ok(reads <= 1502, `receipt reads: ${reads}`)
 const retry = w.tools().goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Checked fixtures', run_id: first.run_id, expected_revision: 0 })
 assert.deepEqual(retry, first)
 assert.equal(readState(w.home, w.env).goals.fixture.checkpointRevision, 3000)
 const directory = join(w.home, 'goals/fixture/hidden_files/checkins')
 const page = fs.opendirSync(directory); const visible = new Set()
 try { for (let n = 0; n < 500; n++) { const entry = page.readSync(); if (!entry) break; visible.add(entry.name) } }
 finally { page.closeSync() }
 const index = JSON.parse(readFileSync(join(w.home, readState(w.home, w.env).goals.fixture.checkinReceiptIndexFile)))
 const historical = index.slice(1000, 2000).find(id => !visible.has(`${id}.json`))
 assert.ok(historical)
 writeFileSync(join(directory, `${historical}.json`), '{damaged historical receipt')
 updateState(w.home, st => ({ ...st, goals: { fixture: { ...st.goals.fixture, checkinReceiptAuditCursor: index.indexOf(historical), checkinCommit: { ...st.goals.fixture.checkinCommit, complete: false } } } }), w.env)
 recoverCheckin(w.home, 'fixture', w.env)
 assert.ok(readState(w.home, w.env).goals.fixture.checkinRecoveryWarnings.some(warning => warning.includes(historical)), 'the rotating audit must detect damage outside both the recent window and directory page')
 const recoverAgain = () => {
  updateState(w.home, st => ({ ...st, goals: { fixture: { ...st.goals.fixture, checkinReceiptAuditCursor: 0, checkinCommit: { ...st.goals.fixture.checkinCommit, complete: false } } } }), w.env)
  recoverCheckin(w.home, 'fixture', w.env)
 }
 recoverAgain()
 assert.ok(readState(w.home, w.env).goals.fixture.checkinRecoveryWarnings.some(warning => warning.includes(historical)), 'damage must remain visible outside the next audit page')
 const damaged = join(directory, `${historical}.json`)
 const moved = `${damaged}.aside`
 fs.renameSync(damaged, moved)
 recoverAgain()
 assert.ok(!readState(w.home, w.env).goals.fixture.checkinRecoveryWarnings.some(warning => warning.includes(historical)), 'moving the damaged receipt aside clears its warning')
 fs.renameSync(moved, damaged)
 updateState(w.home, st => ({ ...st, goals: { fixture: { ...st.goals.fixture, checkinReceiptAuditCursor: index.indexOf(historical), checkinCommit: { ...st.goals.fixture.checkinCommit, complete: false } } } }), w.env)
 recoverCheckin(w.home, 'fixture', w.env)
 writeFileSync(damaged, JSON.stringify({ ...original, id: historical }))
 recoverAgain()
 assert.ok(!readState(w.home, w.env).goals.fixture.checkinRecoveryWarnings.some(warning => warning.includes(historical)), 'repairing the receipt clears its warning')

 const damagedIds = Array.from({ length: 12 }, (_, n) => `damaged-${n}`)
 for (const id of damagedIds) writeFileSync(join(directory, `${id}.json`), '{damaged')
 updateState(w.home, st => ({ ...st, goals: { fixture: { ...st.goals.fixture, checkinRecoveryWarnings: damagedIds.map(id => `Damaged check-in receipt: ${id}.json`) } } }), w.env)
 recoverAgain()
 assert.equal(readState(w.home, w.env).goals.fixture.checkinRecoveryWarnings.length, 12)
 recoverAgain()
 assert.equal(readState(w.home, w.env).goals.fixture.checkinRecoveryWarnings.length, 12, 'all known damaged receipts remain in the recheck set')

})

test('events and already-deleted deadline waits commit ad hoc receipts without consuming cadence', async () => {
  for (const ad_hoc of [true, false]) {
    const w = world()
    w.orca.state.automations.push({ id: 'checkin', name: 'orca-goals: goal-checkin fixture', bot: { botId: BOT_ID } })
    w.orca.automationRuns = async () => [{ id: 'event-run', automationId: 'checkin', trigger: 'event', chatSessionId: 'event-chat' }]
    const tools = w.tools({ ORCA_AGENT_SESSION_ID: ad_hoc ? undefined : 'event-chat' })
    const scheduled = await runPrecheck({ ...w, job: 'goal-checkin', goal: 'fixture', now: w.time() })
    const context = await tools.goal_checkin_context({ slug: 'fixture', ad_hoc })
    assert.deepEqual(context, { cadence: false })
    const begin = tools.goal_checkin_begin({ slug: 'fixture', ...context })
    const args = { slug: 'fixture', status: 'advanced', checkpoint: 'Reviewed', no_change: true, expected_revision: begin.revision, run_id: begin.run_id }
    const result = tools.goal_checkin_advance(args)
    assert.deepEqual(tools.goal_checkin_advance(args), result)
    const goal = readState(w.home, w.env).goals.fixture
    assert.equal(goal.quietCadences || 0, 0)
    assert.equal(goal.cadenceResult, undefined)
    tools.run_report({ job: 'goal-checkin', goal: 'fixture', status: 'ok', summary: 'Checked the approved inputs.', no_change: true })
    const state = readState(w.home, w.env)
    assert.equal(state.healthRuns[scheduled.precheck.id].status, 'awaiting_report')
    assert.ok(Object.values(state.healthRuns).some(run => run.metrics?.adHoc && run.status === 'no_change'))
    assert.notEqual(tools.goal_checkin_begin({ slug: 'fixture', cadence: true }).completed, true)
  }
})
