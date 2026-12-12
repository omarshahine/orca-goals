import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { enqueueLead, enqueueDecision, deliverInbox, resolveDecision, pendingDecisions } from '../lib/inbox.mjs'
import { fakeWorld, fakeOrca, fakeSession, withApproval } from './helpers.mjs'
const now = new Date('2026-12-05T10:00:00')
async function world() {
 const w = fakeWorld(); const orca = fakeOrca(); orca.state.now = now.getTime(); const chat = fakeSession(w)
 const t = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 for (const [slug, item] of [['first', 1], ['second', 2]]) {
  t.goal_search({ query: slug })
  await withApproval(() => t.goal_create({ title: slug, slug, item, kind: 'project', outcome: 'A cited result.' }), orca, item, '2026-12-05T10:01:00')
 }
 return { ...w, orca, t }
}
function lead(w) {
 const value = { id: 'example', statement: 'A shared learning lead.', kind: 'learning', status: 'open', confidence: 'high', confirmIf: 'Owner confirms recurring value.', rejectIf: 'Owner says no.', evidence: ['[chat:example 2026-12-05] Evidence.'] }
 updateState(w.home, s => ({ ...s, leads: { example: value } }), w.env)
 return enqueueLead(w.home, value, w.env, now)
}
function report(w, goal, message) { return w.t.run_report({ job: 'goal-checkin', goal, status: 'blocked', summary: 'Waiting for cited evidence.', message }) }
test('legacy global leads do not get a muted heading from an old goal reference', async () => {
 const w = await world(); const entry = lead(w)
 updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], goal: 'first' } }, goals: { ...s.goals, first: { ...s.goals.first, muted: true } } }), w.env)
 const result = report(w, 'first', { kind: 'lead', lead_id: 'example', subject: 'Global lead', body: 'Shared evidence.' })
 assert.equal(result.delivery_muted, undefined)
 assert.doesNotMatch(readFileSync(join(w.home, result.report), 'utf8'), /Muted message|own suggestion muted/)
})
for (const kind of ['lead', 'proposal']) test(`a shared ${kind} citation saves both goal reports without retargeting its ask`, async () => {
 const w = await world()
 if (kind === 'lead') lead(w)
 else w.t.proposal_write({ kind: 'soul', markdown: '# Proposed convention\n\nA synthetic working convention.' })
 const message = { kind, subject: 'Review shared evidence', body: 'The same suggestion is relevant to both goals.', ...(kind === 'lead' ? { lead_id: 'example' } : {}) }
 report(w, 'first', message)
 const result = report(w, 'second', message)
 assert.ok(result.suggestion_warnings.some(warning => /second.*global/i.test(warning)))
 const text = readFileSync(join(w.home, result.report), 'utf8')
 assert.match(text, /Waiting for cited evidence/); assert.match(text, /second.*global/i)
 const inbox = Object.values(readState(w.home, w.env).inbox)
 assert.equal(inbox.length, 1); assert.equal(inbox[0].goal, undefined)
})
test('an unknown message goal is named in the saved report without queueing the suggestion', async () => {
 const w = await world(); lead(w)
 const before = JSON.stringify(readState(w.home, w.env).inbox)
 const result = w.t.run_report({ job: 'dream', status: 'blocked', summary: 'Work recorded.', message: { kind: 'lead', lead_id: 'example', goal: 'missing', subject: 'Related lead', body: 'Evidence.' } })
 assert.match(readFileSync(join(w.home, result.report), 'utf8'), /unknown goal missing/)
 assert.ok(result.suggestion_warnings.length)
 assert.equal(JSON.stringify(readState(w.home, w.env).inbox), before)
})
for (const answerText of ["Yes, let's talk", 'No', 'Not now']) test(`a delivered lead ask still accepts the owner's ${answerText} after mute`, async () => {
 const w = await world(); const entry = lead(w)
 report(w, 'first', { kind: 'lead', lead_id: 'example', subject: 'A lead', body: 'Evidence.' })
 const delivered = await deliverInbox({ ...w, now, token: readState(w.home, w.env).deliveryReservation?.token })
 assert.equal(delivered.status, 'delivered')
 await withApproval(() => w.t.goal_control({ slug: 'first', action: 'mute' }), w.orca, 1, '2026-12-05T10:01:00')
 assert.equal(readState(w.home, w.env).inbox[entry.id].status, 'delivered')
 const answer = w.orca.comment(delivered.item, answerText, { at: '2026-12-05T10:02:00' }); answer.data.answers = delivered.askEvent
 const result = await resolveDecision({ ...w, id: entry.id, now })
 assert.equal(result.status, answerText === "Yes, let's talk" ? 'confirmed' : answerText === 'No' ? 'rejected' : 'snoozed')
 assert.equal(pendingDecisions(w.home, w.env, now).length, 0)
})
test('a muted report can deliver an unrelated global card', async () => {
 const w = await world()
 await withApproval(() => w.t.goal_control({ slug: 'first', action: 'mute' }), w.orca, 1, '2026-12-05T10:01:00')
 const global = enqueueDecision(w.home, { kind: 'repair', subject: 'Global suggestion', body: 'Unrelated evidence.' }, w.env, now)
 const result = report(w, 'first', { kind: 'repair', subject: 'Muted suggestion', body: 'Goal evidence.' })
 assert.equal(result.message, 'send'); assert.equal(result.delivery_muted, true)
 assert.equal(readState(w.home, w.env).deliveryReservation.id, global.id)
})
test('an upgrade reuses a legacy suggestion identity rather than redelivering it', async () => {
 const w = await world(); const message = { kind: 'repair', subject: 'Existing suggestion', body: 'Existing evidence.' }
 const legacy = enqueueDecision(w.home, message, w.env, now)
 await deliverInbox({ ...w, now })
 report(w, 'first', message)
 const entries = Object.values(readState(w.home, w.env).inbox)
 assert.equal(entries.length, 1); assert.equal(entries[0].id, legacy.id); assert.equal(entries[0].status, 'delivered')
})

test('closing a goal never changes its referenced global lead or posted ask', async () => {
 const { readPanelLeads } = await import('../lib/overview.mjs')
 const w = await world(); const entry = lead(w)
 report(w, 'first', { kind: 'lead', lead_id: 'example', subject: 'A lead', body: 'Evidence.' })
 const delivered = await deliverInbox({ ...w, now, token: readState(w.home, w.env).deliveryReservation.token })
 await withApproval(() => w.t.goal_close({ slug: 'first', reason: 'Stopped.' }), w.orca, 1, '2026-12-05T10:01:00')
 assert.equal(readPanelLeads(w.home, w.env, now)[0].closedGoal, undefined)
 assert.equal(readState(w.home, w.env).inbox[entry.id].goal, undefined)
 const answer = w.orca.comment(delivered.item, "Yes, let's talk", { at: '2026-12-05T10:02:00' }); answer.data.answers = delivered.askEvent
 assert.equal((await resolveDecision({ ...w, id: entry.id, now })).status, 'confirmed')
})
test('mute does not allow an old Yes to approve a changed lead', async () => {
 const w = await world(); const entry = lead(w)
 report(w, 'first', { kind: 'lead', lead_id: 'example', subject: 'A lead', body: 'Evidence.' })
 const delivered = await deliverInbox({ ...w, now, token: readState(w.home, w.env).deliveryReservation.token })
 await withApproval(() => w.t.goal_control({ slug: 'first', action: 'mute' }), w.orca, 1, '2026-12-05T10:01:00')
 updateState(w.home, s => ({ ...s, leads: { ...s.leads, example: { ...s.leads.example, statement: 'Changed suggestion.' } } }), w.env)
 const answer = w.orca.comment(delivered.item, "Yes, let's talk", { at: '2026-12-05T10:02:00' }); answer.data.answers = delivered.askEvent
 assert.equal((await resolveDecision({ ...w, id: entry.id, now })).status, 'stale')
 assert.equal(readState(w.home, w.env).leads.example.status, 'open')
})
