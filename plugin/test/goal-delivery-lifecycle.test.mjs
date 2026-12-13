import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { enqueueLead, enqueueDecision, linkDecisionGoal, deliverInbox, resolveDecision, pendingDecisions } from '../lib/inbox.mjs'
import { fakeWorld, fakeOrca, fakeSession, withApproval } from './helpers.mjs'
const now = new Date('2026-12-05T10:00:00')
const at = '2026-12-05T10:01:00'
async function world() {
 const w = fakeWorld(); const orca = fakeOrca(); orca.state.now = now.getTime(); const chat = fakeSession(w)
 const t = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(tool => [tool.name, tool.handler]))
 for (const [slug, item] of [['first', 1], ['second', 2]]) {
  t.goal_search({ query: slug })
  await withApproval(() => t.goal_create({ title: slug, slug, item, kind: 'project', outcome: 'A cited result.' }), orca, item, at)
 }
 return { ...w, orca, t }
}
function lead(w) {
 const value = { id: 'example', statement: 'A shared learning lead.', kind: 'learning', status: 'open', confidence: 'high', confirmIf: 'Owner confirms.', rejectIf: 'Owner declines.', evidence: ['[chat:example 2026-12-05] Evidence.'] }
 updateState(w.home, s => ({ ...s, leads: { example: value } }), w.env)
 const entry = enqueueLead(w.home, value, w.env, now)
 linkDecisionGoal(w.home, entry.id, 'first', w.env)
 return entry
}
test('legacy lead ownership does not suppress delivery after mute and close', async () => {
 const w = await world(); const entry = lead(w)
 updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], goal: 'first' } }, leads: { ...s.leads, example: { ...s.leads.example, goal: 'first' } } }), w.env)
 await withApproval(() => w.t.goal_control({ slug: 'first', action: 'mute' }), w.orca, 1, at)
 assert.ok(pendingDecisions(w.home, w.env, now).some(e => e.id === entry.id))
 await withApproval(() => w.t.goal_close({ slug: 'first', reason: 'Finished with this goal.' }), w.orca, 1, at)
 assert.equal((await deliverInbox({ ...w, now })).id, entry.id)
})
for (const action of ['close', 'complete']) test(`goal-created pending cards go stale on ${action} while delivered asks remain answerable`, async () => {
 const w = await world()
 const posted = enqueueDecision(w.home, { goal: 'first', kind: 'repair', subject: 'Posted goal card', body: 'Saved evidence.' }, w.env, now)
 const delivered = await deliverInbox({ ...w, now })
 const pending = enqueueDecision(w.home, { goal: 'first', kind: 'repair', subject: 'Pending goal card', body: 'Other evidence.' }, w.env, now)
 await withApproval(() => action === 'close' ? w.t.goal_close({ slug: 'first', reason: 'Stopped.' }) : w.t.goal_complete({ slug: 'first', outcome: 'Delivered.' }), w.orca, 1, at)
 await deliverInbox({ ...w, now: new Date('2026-12-06T10:00:00') })
 assert.equal(readState(w.home, w.env).inbox[pending.id].status, 'stale')
 assert.equal(readState(w.home, w.env).inbox[posted.id].status, 'delivered')
 const answer = w.orca.comment(delivered.item, 'Review', { at: '2026-12-06T10:01:00' }); answer.data.answers = delivered.askEvent
 assert.equal((await resolveDecision({ ...w, id: posted.id, now })).status, 'confirmed')
})
for (const action of ['close', 'mute-unmute']) test(`an open global lead stays independent through ${action} without new evidence`, async () => {
 const w = await world(); const entry = lead(w)
 if (action === 'close') {
  await withApproval(() => w.t.goal_close({ slug: 'first', reason: 'Stopped goal, not the lead.' }), w.orca, 1, at)
  const late = w.t.run_report({ job: 'goal-checkin', goal: 'first', status: 'blocked', summary: 'Late report.', message: { kind: 'lead', lead_id: 'example', subject: 'Existing lead', body: 'Existing evidence.' } })
  assert.ok(late.suggestion_warnings.some(warning => /closed.*global/.test(warning)))
  assert.equal(readState(w.home, w.env).leads.example.goal, undefined)
 }
 else {
  await withApproval(() => w.t.goal_control({ slug: 'first', action: 'mute' }), w.orca, 1, at)
  assert.equal(pendingDecisions(w.home, w.env, now).length, 1)
  await withApproval(() => w.t.goal_control({ slug: 'first', action: 'unmute' }), w.orca, 1, at)
 }
 assert.equal(readState(w.home, w.env).leads.example.status, 'open')
 assert.ok(pendingDecisions(w.home, w.env, now).some(e => e.id === entry.id))
 const result = await deliverInbox({ ...w, now, token: readState(w.home, w.env).deliveryReservation?.token })
 assert.equal(result.status, 'delivered'); assert.equal(result.id, entry.id)
})
test('goal, cross-goal and global citations share one card, including legacy pending cards', async () => {
 const w = await world(); const input = { kind: 'repair', subject: 'A shared card', body: 'Same evidence.' }
 const legacy = enqueueDecision(w.home, input, w.env, now)
 const first = enqueueDecision(w.home, { ...input, goal: 'first' }, w.env, now)
 const second = enqueueDecision(w.home, { ...input, goal: 'second' }, w.env, now)
 assert.equal(first.id, legacy.id); assert.equal(second.id, legacy.id)
 assert.equal(readState(w.home, w.env).inbox[legacy.id].goal, undefined)
 assert.equal(Object.keys(readState(w.home, w.env).inbox).length, 1)
 await withApproval(() => w.t.goal_control({ slug: 'first', action: 'mute' }), w.orca, 1, at)
 assert.equal(pendingDecisions(w.home, w.env, now).length, 1)
 const fresh = { ...input, subject: 'Fresh shared card' }
 const scoped = enqueueDecision(w.home, { ...fresh, goal: 'first' }, w.env, now)
 assert.equal(enqueueDecision(w.home, { ...fresh, goal: 'second' }, w.env, now).id, scoped.id)
 assert.equal(enqueueDecision(w.home, fresh, w.env, now).id, scoped.id)
})
test('a completion approved alongside a concurrent close retains both owner outcomes', async () => {
 const w = await world(); const args = { slug: 'first', outcome: 'The deliverable is complete.' }
 const request = await w.t.goal_complete(args)
 w.orca.comment(request.item, request.phrase, { at })
 const show = w.orca.itemShow.bind(w.orca); let raced = false
 w.orca.itemShow = async (...args) => {
  const result = await show(...args)
  if (!raced) {
   raced = true
   updateState(w.home, s => ({ ...s, goals: { ...s.goals, first: { ...s.goals.first, status: 'closed', checkpointRevision: 1, closed: '2026-12-05', closedReason: 'Concurrent owner stop.', checkin: null } } }), w.env)
  }
  return result
 }
 const result = await w.t.goal_complete(args)
 assert.equal(raced, true); assert.equal(result.completion.outcome, args.outcome)
 assert.equal(readState(w.home, w.env).goals.first.closedReason, 'Concurrent owner stop.')
})
test('mute after Orca posts a running card preserves the receipt and its owner answer', async () => {
 const w = await world(); const entry = enqueueDecision(w.home, { goal: 'first', kind: 'repair', subject: 'Goal-created card', body: 'Goal evidence.' }, w.env, now); const call = w.orca.call.bind(w.orca); let raced = false
 assert.equal(readState(w.home, w.env).inbox[entry.id].goal, 'first')
 w.orca.call = async args => {
  const result = await call(args)
  if (!raced && args.includes('--ask')) {
   raced = true
   await withApproval(() => w.t.goal_control({ slug: 'first', action: 'mute' }), w.orca, 1, at)
  }
  return result
 }
 const delivered = await deliverInbox({ ...w, now })
 assert.equal(raced, true); assert.equal(delivered.status, 'delivered')
 const answer = w.orca.comment(delivered.item, 'Review', { at: '2026-12-05T10:02:00' }); answer.data.answers = delivered.askEvent
 assert.equal((await resolveDecision({ ...w, id: entry.id, now })).status, 'confirmed')
})
