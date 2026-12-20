import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { listGoals } from '../lib/tools/goals.mjs'
import { botOverview } from '../lib/overview.mjs'
import { pendingDecisions, prepareDelivery, enqueueDecision, deliverInbox } from '../lib/inbox.mjs'
import { fakeWorld, fakeOrca, fakeSession, withApproval, BOT_ID } from './helpers.mjs'
const now = new Date('2026-12-05T10:00:00')
test('a taken goal slug reports already exists before validating a missing parent', async () => {
 const w = world(); await create(w, 'existing', 1)
 w.t.goal_search({ query: 'existing' })
 await assert.rejects(w.t.goal_create({ title: 'existing', kind: 'project', outcome: 'Result.', item: 2, parent: 'missing' }), /goal existing already exists/)
})
function world() {
 const w = fakeWorld(); const orca = fakeOrca(); orca.state.now = now.getTime(); const chat = fakeSession(w)
 const tools = (session = chat) => Object.fromEntries(allTools({ ...w, env: session.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 return { ...w, orca, tools, t: tools() }
}
async function create(w, slug, item, parent) {
 w.t.goal_search({ query: slug })
 return withApproval(() => w.t.goal_create({ title: slug, slug, kind: 'learning', outcome: 'Produce a cited result.', item, ...(parent ? { parent } : {}) }), w.orca, item, '2026-12-05T10:01:00')
}
function button(w, request, item) {
 const ask = w.orca.comment(item, request.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(now.getTime() + 1000).toISOString() })
 ask.data.ask = { context: request.context, questions: [{ prompt: request.question, options: request.options.map(label => ({ label })) }] }
 const answer = w.orca.comment(item, 'Approve', { at: new Date(now.getTime() + 2000).toISOString() }); answer.data.answers = ask.id
}
test('approved child creation is one level, separate authority, and preserves owner files', async () => {
 const w = world(); await create(w, 'parent', 1)
 updateState(w.home, s => ({ ...s, actionGrants: { parentGrant: { slug: 'parent', kind: 'github.comment' } } }), w.env)
 const path = join(w.home, 'goals/parent/GOAL.md'); const original = readFileSync(path, 'utf8')
 await create(w, 'child', 2, 'parent')
 const child = listGoals(w.home, w.env).find(g => g.slug === 'child')
 assert.equal(child.parent, 'parent'); assert.equal('quiz' in child, false)
 assert.equal(readState(w.home, w.env).goals.child.actionGrants, undefined)
 assert.equal(Object.values(readState(w.home, w.env).actionGrants).filter(g => g.slug === 'child').length, 0)
 await assert.rejects(w.t.goal_action_execute({ slug: 'child', grant_id: 'parentGrant' }), /no action grant for this goal/)
 assert.equal(readFileSync(path, 'utf8'), original)
 w.t.goal_search({ query: 'grandchild' })
 await assert.rejects(w.t.goal_create({ title: 'grandchild', kind: 'project', outcome: 'Result.', item: 3, parent: 'child' }), /level|grandchild/)
 w.t.goal_search({ query: 'missing child' })
 await assert.rejects(w.t.goal_create({ title: 'missing child', kind: 'project', outcome: 'Result.', item: 3, parent: 'missing' }), /parent/)
})
test('completion uses bound buttons, keeps closed compatibility, and leaves child work running', async () => {
 const w = world(); await create(w, 'parent', 1); await create(w, 'child', 2, 'parent')
 await withApproval(() => w.t.goal_checkin_schedule({ slug: 'parent', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }), w.orca, 1, '2026-12-05T10:01:00')
 await withApproval(() => w.t.goal_checkin_schedule({ slug: 'child', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }), w.orca, 2, '2026-12-05T10:01:00')
 const before = structuredClone(readState(w.home, w.env).goals.child)
 const args = { slug: 'parent', outcome: 'The agreed deliverable is complete.' }
 const ask = await w.t.goal_complete(args); assert.equal(ask.needs_approval, true); assert.match(ask.context, /child/)
 button(w, ask, ask.item); const result = await w.t.goal_complete(args)
 assert.equal(w.orca.state.itemStatuses[ask.item], 'done')
 assert.equal(result.status, 'closed'); assert.equal(result.completion.outcome, args.outcome)
 assert.deepEqual(result.openChildren.map(g => g.slug), ['child'])
 assert.deepEqual(readState(w.home, w.env).goals.child, before)
 assert.ok(w.orca.state.automations.some(a => a.name.endsWith(' child')))
 assert.ok(!w.orca.state.automations.some(a => a.name.endsWith(' parent')))
 const view = botOverview(w.bot, { env: w.env, now }); assert.equal(view.goals.find(g => g.slug === 'parent').completion.outcome, args.outcome)
 assert.equal(view.goals.find(g => g.slug === 'child').parent, 'parent')
})
test('legacy close retains its typed approval and reports children without cascading', async () => {
 const w = world(); await create(w, 'parent', 1); await create(w, 'child', 2, 'parent')
 const result = await withApproval(() => w.t.goal_close({ slug: 'parent', reason: 'Stopped by the owner.' }), w.orca, 1, '2026-12-05T10:01:00')
 assert.deepEqual(result.openChildren.map(g => g.slug), ['child'])
 assert.equal(readState(w.home, w.env).goals.child.status, 'active')
 assert.equal(readState(w.home, w.env).goals.parent.completion, undefined)
})
test('mute suppresses ordinary goal delivery, continues work, and unmute resumes pending cards without duplicates', async () => {
 const w = world(); await create(w, 'example', 1)
 await withApproval(() => w.t.goal_checkin_schedule({ slug: 'example', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }), w.orca, 1, '2026-12-05T10:01:00')
 const pending = enqueueDecision(w.home, { goal: 'example', kind: 'repair', subject: 'Existing card', body: 'Cited next step.' }, w.env, now)
 const args = { slug: 'example', action: 'mute' }; const ask = await w.t.goal_control(args)
 assert.equal(ask.needs_approval, true); button(w, ask, ask.item); await w.t.goal_control(args)
 assert.equal(readState(w.home, w.env).goals.example.status, 'active')
 assert.ok(w.orca.state.automations.some(a => a.name.endsWith(' example')))
 const begin = w.t.goal_checkin_begin({ slug: 'example' })
 w.t.goal_checkin_advance({ slug: 'example', run_id: begin.run_id, expected_revision: begin.revision, status: 'advanced', checkpoint: 'Read-only result while muted.', inputs: [] })
 const report = w.t.run_report({ job: 'goal-checkin', goal: 'example', status: 'ok', summary: 'Checked.', message: { kind: 'repair', subject: 'Muted result', body: 'Result retained locally.' } })
 assert.equal(report.delivery_muted, true)
 assert.match(readFileSync(join(w.home, report.report), 'utf8'), /Muted message.*delivery resumes on unmute/)
 assert.notEqual(report.message, 'send'); assert.equal(prepareDelivery(w.home, w.env, now), null)
 assert.equal(readState(w.home, w.env).inbox[pending.id].status, 'pending')
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'unmute' }), w.orca, 1, '2026-12-05T10:01:00')
 assert.equal(pendingDecisions(w.home, w.env, now).length, 2)
 w.t.run_report({ job: 'goal-checkin', goal: 'example', status: 'ok', summary: 'Same suggestion after unmute.', message: { kind: 'repair', subject: 'Muted result', body: 'Result retained locally.' } })
 assert.equal(pendingDecisions(w.home, w.env, now).length, 2)
 w.t.run_report({ job: 'goal-checkin', goal: 'example', status: 'ok', summary: 'Fresh check.', message: { kind: 'repair', subject: 'New result', body: 'New evidence after unmute.' } })
 assert.equal(pendingDecisions(w.home, w.env, now).length, 3)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'pause' }), w.orca, 1, '2026-12-05T10:01:00')
 assert.ok(!w.orca.state.automations.some(a => a.name.endsWith(' example')))
 assert.throws(() => w.t.goal_checkin_begin({ slug: 'example' }), /paused/)
})
test('a reserved goal card cannot post after mute even when delivery already started', async () => {
 const w = world(); await create(w, 'example', 1)
 enqueueDecision(w.home, { goal: 'example', kind: 'repair', subject: 'A card', body: 'Evidence.' }, w.env, now)
 const reservation = prepareDelivery(w.home, w.env, now); assert.ok(reservation)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'mute' }), w.orca, 1, '2026-12-05T10:01:00')
 const before = w.orca.calls.length
 const result = await deliverInbox({ ...w, orca: w.orca, token: reservation.token, now })
 assert.equal(result.status, 'hold'); assert.equal(w.orca.calls.slice(before).filter(a => a.includes('--ask')).length, 0)
})
test('background tools cannot approve completion or mute', async () => {
 const w = world(); await create(w, 'example', 1)
 const t = w.tools(fakeSession(w, { title: 'orca-goals: goal-checkin example run 1' }))
 await assert.rejects(t.goal_complete({ slug: 'example', outcome: 'Done.' }), /background run/)
 await assert.rejects(t.goal_control({ slug: 'example', action: 'mute' }), /background run/)
})

test('standing-goal setup binds the parent in the owner ask and never inherits a grant', async () => {
 const w = world(); await create(w, 'parent', 1)
 const plan = { title: 'Review child evidence', parent: 'parent', kind: 'project', request: 'Review this evidence daily.', action: 'Read and summarize.', scope: 'Only cited example records.', cadence: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', done_means: 'A cited brief.', stop_condition: 'Owner stops it.', evidence: ['[chat:example 2026-12-05] Daily review requested.'] }
 const capture = await w.t.goal_capture(plan)
 assert.equal(capture.plan.parent, 'parent')
 const ask = await w.t.goal_setup({ id: capture.id }); assert.match(ask.context, /Parent goal: parent/)
 button(w, ask, ask.item)
 const ready = await w.t.goal_setup({ id: capture.id }); assert.equal(ready.status, 'ready')
 const child = readState(w.home, w.env).goals[capture.plan.slug]
 assert.equal(child.parent, 'parent'); assert.notEqual(child.item, 1)
 await withApproval(() => w.t.goal_close({ slug: 'parent', reason: 'Stop parent only.' }), w.orca, 1, '2026-12-05T10:01:00')
 assert.equal(readState(w.home, w.env).goals[capture.plan.slug].status, 'active')
 assert.equal((await w.tools().goal_setup({ id: capture.id })).status, 'ready')
 const invalid = { ...plan, title: 'Another child', parent: capture.plan.slug }
 await assert.rejects(() => w.t.goal_capture(invalid), /level|grandchild/)
})
test('a parent stopped before setup approval cannot receive a new child', async () => {
 const w = world(); await create(w, 'parent', 1)
 const capture = await w.t.goal_capture({ title: 'Daily child review', parent: 'parent', kind: 'project', request: 'Review daily.', action: 'Read.', scope: 'Example records.', cadence: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', done_means: 'A brief.', stop_condition: 'Owner stops.', evidence: ['[chat:example 2026-12-05] Request.'] })
 const ask = await w.t.goal_setup({ id: capture.id }); button(w, ask, ask.item)
 await withApproval(() => w.t.goal_close({ slug: 'parent', reason: 'Stopped.' }), w.orca, 1, '2026-12-05T10:01:00')
 await assert.rejects(w.t.goal_setup({ id: capture.id }), /parent/)
 assert.equal(readState(w.home, w.env).goals[capture.plan.slug], undefined)
})
test('completion fences in-flight checkpoints and reads never migrate owner Markdown', async () => {
 const w = world(); await create(w, 'example', 1)
 const path = join(w.home, 'goals/example/GOAL.md'); const notes = join(w.home, 'goals/example/notes.md')
 const original = readFileSync(path, 'utf8'); const originalNotes = readFileSync(notes, 'utf8')
 listGoals(w.home, w.env); botOverview(w.bot, { env: w.env, now })
 assert.equal(readFileSync(path, 'utf8'), original); assert.equal(readFileSync(notes, 'utf8'), originalNotes)
 const run = w.t.goal_checkin_begin({ slug: 'example' })
 await withApproval(() => w.t.goal_complete({ slug: 'example', outcome: 'Completed with cited evidence.' }), w.orca, 1, '2026-12-05T10:01:00')
 assert.throws(() => w.t.goal_checkin_advance({ slug: 'example', run_id: run.run_id, expected_revision: run.revision, status: 'advanced', checkpoint: 'Late input.', inputs: [] }), /closed/)
 assert.equal(readFileSync(path, 'utf8'), original); assert.equal(readFileSync(notes, 'utf8'), originalNotes)
})
test('a muted goal cannot take over a global lead when the inbox reseeds it', async () => {
 const w = world(); await create(w, 'example', 1)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'mute' }), w.orca, 1, '2026-12-05T10:01:00')
 updateState(w.home, s => ({ ...s, leads: { lead: { id: 'lead', statement: 'A related suggestion.', status: 'open', confidence: 'high', evidence: ['[chat:example 2026-12-05] Evidence.'] } } }), w.env)
 const report = w.t.run_report({ job: 'goal-checkin', goal: 'example', status: 'blocked', summary: 'Needs evidence.', message: { kind: 'lead', lead_id: 'lead', subject: 'Related idea', body: 'Consider it.' } })
 assert.equal(report.message, 'send')
 const result = await deliverInbox({ ...w, orca: w.orca, now, token: report.deliveryToken })
 assert.equal(result.status, 'delivered'); assert.equal(pendingDecisions(w.home, w.env, now).length, 0)
})
