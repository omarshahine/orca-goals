import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { enqueueDecision, pendingDecisions, prepareDelivery, deliverInbox } from '../lib/inbox.mjs'
import { fakeWorld, fakeOrca, fakeSession, withApproval } from './helpers.mjs'
const now = new Date('2026-12-05T10:00:00'); const at = '2026-12-05T10:01:00'
async function world() {
 const w = fakeWorld(); const orca = fakeOrca(); orca.state.now = now.getTime(); const chat = fakeSession(w)
 const t = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(tool => [tool.name, tool.handler]))
 t.goal_search({ query: 'example' })
 await withApproval(() => t.goal_create({ title: 'example', slug: 'example', item: 1, kind: 'project', outcome: 'A cited result.' }), orca, 1, at)
 return { ...w, orca, t }
}
for (const kind of ['repair', 'proposal']) test(`a muted goal's reference never steals a pending global ${kind} card`, async () => {
 const w = await world(); const message = { kind, subject: 'Global suggestion', body: 'Shared evidence.' }
 if (kind === 'repair') enqueueDecision(w.home, message, w.env, now)
 else w.t.proposal_write({ kind: 'soul', markdown: '# Suggested convention\n\nA synthetic convention.' })
 const before = structuredClone(Object.values(readState(w.home, w.env).inbox)[0])
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'mute' }), w.orca, 1, at)
 const report = w.t.run_report({ job: 'goal-checkin', goal: 'example', status: 'blocked', summary: 'Evidence reviewed.', message })
 const after = readState(w.home, w.env).inbox[before.id]
 assert.equal(after.status, 'pending'); assert.equal(after.goal, undefined)
 assert.equal(after.source?.snapshot, before.source?.snapshot)
 assert.equal(report.message, 'send')
 assert.equal(report.delivery_muted, undefined)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'unmute' }), w.orca, 1, at)
 assert.equal(readState(w.home, w.env).inbox[before.id].status, 'pending')
})
test('mute is only a delivery filter: card state stays unchanged and unmute posts eligible pending work', async () => {
 const w = await world()
 const entry = enqueueDecision(w.home, { goal: 'example', kind: 'repair', subject: 'Goal result', body: 'Still relevant.' }, w.env, now)
 const before = structuredClone(readState(w.home, w.env).inbox)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'mute' }), w.orca, 1, at)
 assert.deepEqual(readState(w.home, w.env).inbox, before)
 assert.equal(pendingDecisions(w.home, w.env, now).length, 0)
 assert.equal(prepareDelivery(w.home, w.env, now), null)
 assert.deepEqual(readState(w.home, w.env).inbox, before)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'unmute' }), w.orca, 1, at)
 assert.deepEqual(readState(w.home, w.env).inbox, before)
 const reservation = prepareDelivery(w.home, w.env, now)
 assert.equal(reservation.id, entry.id)
 const delivered = await deliverInbox({ ...w, now, token: reservation.token })
 assert.equal(delivered.status, 'delivered'); assert.equal(delivered.id, entry.id)
})
test('unmute never resets a closed lead or reactivates stale source evidence', async () => {
 const w = await world()
 const lead = { id: 'example', statement: 'A lead.', status: 'rejected', confidence: 'high', evidence: ['[chat:example 2026-12-05] Evidence.'] }
 updateState(w.home, s => ({ ...s, leads: { example: lead }, inbox: { stale: { id: 'stale', goal: 'example', kind: 'lead', source: { kind: 'lead', id: 'example', snapshot: 'old' }, status: 'stale' } } }), w.env)
 const before = structuredClone(readState(w.home, w.env).inbox)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'mute' }), w.orca, 1, at)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'unmute' }), w.orca, 1, at)
 assert.deepEqual(readState(w.home, w.env).inbox, before)
 assert.equal(pendingDecisions(w.home, w.env, now).length, 0)
 assert.equal(readState(w.home, w.env).leads.example.status, 'rejected')
})
test('a null message goal on a non-check-in report is an ordinary global suggestion', async () => {
 const w = await world()
 const report = w.t.run_report({ job: 'dream', status: 'blocked', summary: 'Recorded work.', message: { goal: null, kind: 'repair', subject: 'Global result', body: 'No goal association.' } })
 assert.equal(report.suggestion_warnings, undefined)
 assert.equal(Object.values(readState(w.home, w.env).inbox)[0].status, 'pending')
 assert.equal(report.message, 'send')
})
