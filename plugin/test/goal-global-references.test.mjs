import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { readState } from '../lib/state.mjs'
import { enqueueDecision, pendingDecisions, deliverInbox, resolveDecision } from '../lib/inbox.mjs'
import { fakeWorld, fakeOrca, fakeSession, withApproval } from './helpers.mjs'
const now = new Date('2026-12-05T10:00:00'); const at = '2026-12-05T10:01:00'
async function world() {
 const w = fakeWorld(); const orca = fakeOrca(); orca.state.now = now.getTime(); const chat = fakeSession(w)
 const t = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(tool => [tool.name, tool.handler]))
 t.goal_search({ query: 'example' })
 await withApproval(() => t.goal_create({ title: 'example', slug: 'example', item: 1, kind: 'project', outcome: 'A cited result.' }), orca, 1, at)
 return { ...w, orca, t }
}
function globalCard(w, kind) {
 const message = { kind, subject: 'Global suggestion', body: 'Shared evidence.' }
 if (kind === 'proposal') w.t.proposal_write({ kind: 'soul', markdown: '# Proposed convention\n\nA synthetic convention.' })
 else enqueueDecision(w.home, message, w.env, now)
 return { message, entry: structuredClone(Object.values(readState(w.home, w.env).inbox)[0]) }
}
for (const kind of ['repair', 'proposal']) for (const late of [false, true]) test(`a ${late ? 'late closed' : 'live'} goal citation never takes ownership of a global ${kind}`, async () => {
 const w = await world(); const { message, entry } = globalCard(w, kind)
 const close = () => withApproval(() => w.t.goal_close({ slug: 'example', reason: 'Stop only the goal.' }), w.orca, 1, at)
 if (late) await close()
 const report = w.t.run_report({ job: 'goal-checkin', goal: 'example', status: 'blocked', summary: 'Cited shared evidence.', message })
 assert.match(readFileSync(join(w.home, report.report), 'utf8'), /reference.*global/i)
 assert.deepEqual(readState(w.home, w.env).inbox[entry.id], entry)
 if (!late) await close()
 assert.deepEqual(readState(w.home, w.env).inbox[entry.id], entry)
 assert.ok(pendingDecisions(w.home, w.env, now).some(e => e.id === entry.id))
 const delivery = await deliverInbox({ ...w, now, token: report.deliveryToken })
 assert.equal(delivery.status, 'delivered'); assert.equal(delivery.id, entry.id)
 const answer = w.orca.comment(delivery.item, 'Review', { at: '2026-12-05T10:02:00' }); answer.data.answers = delivery.askEvent
 assert.equal((await resolveDecision({ ...w, id: entry.id, now })).status, 'confirmed')
})

test('a card created by a goal keeps its owner when cited globally and still follows goal mute', async () => {
 const w = await world(); const input = { kind: 'repair', subject: 'Goal-created suggestion', body: 'Goal-specific evidence.' }
 const owned = enqueueDecision(w.home, { ...input, goal: 'example' }, w.env, now)
 assert.equal(owned.goal, 'example')
 const before = structuredClone(readState(w.home, w.env).inbox[owned.id])
 assert.equal(enqueueDecision(w.home, input, w.env, now).id, owned.id)
 assert.deepEqual(readState(w.home, w.env).inbox[owned.id], before)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'mute' }), w.orca, 1, at)
 assert.equal(pendingDecisions(w.home, w.env, now).length, 0)
 await withApproval(() => w.t.goal_control({ slug: 'example', action: 'unmute' }), w.orca, 1, at)
 assert.equal(pendingDecisions(w.home, w.env, now)[0].id, owned.id)
 assert.deepEqual(readState(w.home, w.env).inbox[owned.id], before)
})
