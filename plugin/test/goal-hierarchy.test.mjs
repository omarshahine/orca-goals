import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { validateParent, hierarchyView, muteGoalState } from '../lib/goal-hierarchy.mjs'
const now = new Date('2026-12-05T12:00:00Z')
function seed(w, slug, extra = {}) {
 mkdirSync(join(w.home, 'goals', slug), { recursive: true })
 writeFileSync(join(w.home, 'goals', slug, 'GOAL.md'), `---\ntitle: ${slug}\nkind: project\n---\n# Owner goal\n`)
 writeFileSync(join(w.home, 'goals', slug, 'notes.md'), 'Owner notes.\n')
 updateState(w.home, s => ({ ...s, goals: { ...s.goals, [slug]: { title: slug, status: 'active', files: true, item: Object.keys(s.goals || {}).length + 1, ...extra } } }), w.env)
}
test('legacy roots stay roots and hierarchy rejects missing parents, cycles and grandchildren', () => {
 const w = fakeWorld(); seed(w, 'parent'); seed(w, 'child', { parent: 'parent' }); seed(w, 'other')
 const state = readState(w.home, w.env)
 assert.equal(hierarchyView(state, 'parent').parent, null)
 assert.deepEqual(hierarchyView(state, 'parent').openChildren.map(c => c.slug), ['child'])
 assert.throws(() => validateParent(w.home, state, 'new-child', 'missing', w.env), /parent/)
 assert.throws(() => validateParent(w.home, state, 'parent', 'parent', w.env), /cycle/)
 assert.throws(() => validateParent(w.home, state, 'parent', 'child', w.env), /cycle|level/)
 assert.throws(() => validateParent(w.home, state, 'new-child', 'child', w.env), /level/)
 assert.throws(() => validateParent(w.home, state, 'parent', 'other', w.env), /level/)
 const before = readFileSync(join(w.home, 'goals/parent/GOAL.md'), 'utf8')
 validateParent(w.home, state, 'other', 'parent', w.env)
 assert.equal(readFileSync(join(w.home, 'goals/parent/GOAL.md'), 'utf8'), before)
})
test('mute changes delivery only and retires old goal cards without touching check-in or grants', () => {
 const state = { goals: { example: { status: 'active', checkin: 'saved-cadence', checkpoint: 'saved-input', actionGrants: { exact: 'owner-approved' } } }, inbox: { ordinary: { id: 'ordinary', goal: 'example', kind: 'repair', status: 'pending' }, retirement: { goal: 'example', kind: 'retirement', status: 'pending' } }, deliveryReservation: { id: 'ordinary', token: 'reserved' } }
 const muted = muteGoalState(state, 'example', true, { event: 'owner-mute' }, now)
 assert.equal(muted.goals.example.muted, true)
 assert.equal(muted.goals.example.status, 'active')
 assert.equal(muted.goals.example.checkin, 'saved-cadence')
 assert.equal(muted.goals.example.checkpoint, 'saved-input')
 assert.deepEqual(muted.goals.example.actionGrants, state.goals.example.actionGrants)
 assert.equal(muted.inbox.ordinary.status, 'muted'); assert.equal(muted.inbox.retirement.status, 'pending')
 assert.equal(muted.deliveryReservation, null)
 const unmuted = muteGoalState(muted, 'example', false, { event: 'owner-unmute' }, now)
 assert.equal(unmuted.goals.example.muted, false)
 assert.equal(unmuted.inbox.ordinary.status, 'muted')
 assert.ok(unmuted.goals.example.deliveryEpoch > muted.goals.example.deliveryEpoch)
})
