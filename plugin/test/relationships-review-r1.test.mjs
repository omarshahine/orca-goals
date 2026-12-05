import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync, readdirSync, unlinkSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { relationshipId, updateRelationships, readRelationships, publishRelationships, controlRelationship } from '../lib/relationships.mjs'
import { readState, readVersioned, updateState } from '../lib/state.mjs'
const now = new Date('2026-12-05T12:00:00Z')
const fact = (id, scope, extra = {}) => ({ id, bank: 'world', scope, text: `Cited observation ${id}.`, date: '2026-12-04', source: '[chat:fixture 2026-12-04]', speaker: 'unknown', ...extra })
const person = (ref, ids) => ({ kind: 'person', ref, label: 'Example person', claim_ids: ids })
const owner = { item: 7, event: 'owner-control' }
test('frequent contacts compact older citations to verified source archives and retain owner evidence', () => {
 const w = fakeWorld(); const ref = 'slack:T1:U1'
 const claims = Array.from({ length: 65 }, (_, i) => fact(`claim-${i}`, ref, { date: `2026-12-${i < 40 ? '03' : '04'}` }))
 claims[0] = { ...claims[0], kind: 'correction', speaker: 'owner' }
 updateMemory(w.home, { claims }, w.env, now, owner)
 for (let start = 0; start < claims.length; start += 20) updateRelationships(w.home, { entities: [person(ref, claims.slice(start, start + 20).map(c => c.id))] }, w.env, now)
 const e = readRelationships(w.home, {}, w.env, now).entities[0]
 assert.ok(e.claim_ids.length <= 41); assert.ok(e.claim_ids.includes('claim-0')); assert.ok(e.claim_ids.includes('claim-64'))
 const root = join(w.home, 'mind/relationships/archive/citations', e.id)
 const archived = readdirSync(root).map(p => JSON.parse(readFileSync(join(root, p), 'utf8')).claim)
 assert.ok(archived.length >= 24); assert.ok(archived.every(c => c.source && c.date)); assert.ok(!archived.some(c => c.id === 'claim-0'))
})
test('protected refs skip per entity and merged refs redirect without blocking fresh evidence', () => {
 const w = fakeWorld(); const a = 'slack:T1:U1'; const b = 'slack:T1:U2'; const c = 'slack:T1:U3'; const d = 'slack:T1:U4'
 updateMemory(w.home, { claims: [fact('a', a), fact('b', b), fact('c', c), fact('d', d)] }, w.env, now)
 updateRelationships(w.home, { entities: [person(a, ['a']), person(b, ['b']), person(c, ['c'])] }, w.env, now)
 controlRelationship(w.home, { operation: 'exclude', id: relationshipId('person', a) }, w.env, now, owner)
 controlRelationship(w.home, { operation: 'merge', id: relationshipId('person', b), to: relationshipId('person', c) }, w.env, now, owner)
 const result = updateRelationships(w.home, { entities: [person(d, ['d']), person(a, ['a']), person(b, ['b'])] }, w.env, now)
 assert.equal(result.entities.length, 2)
 assert.ok(result.skipped.some(e => e.ref === a && e.reason === 'excluded'))
 assert.ok(result.redirected.some(e => e.ref === b && e.to === relationshipId('person', c)))
 assert.ok(!result.entities.some(e => e.ref === a))
})
test('publication state writes are batched and an unchanged repeat performs no state commit', () => {
 const w = fakeWorld(); const claims = Array.from({ length: 20 }, (_, i) => fact(`claim-${i}`, `slack:T1:U${i}`))
 updateMemory(w.home, { claims }, w.env, now)
 updateRelationships(w.home, { entities: claims.map(c => person(c.scope, [c.id])) }, w.env, now)
 const before = readVersioned(w.home, w.env).version
 publishRelationships(w.home, w.env, now)
 assert.equal(readVersioned(w.home, w.env).version, before)
})

test('2,000 people publish below the lease with constant state writes and a no-op repeat', () => {
 const w = fakeWorld(); const claims = {}; const entities = {}
 for (let i = 0; i < 2000; i++) {
  const ref = `slack:T1:U${i}`; const c = fact(`claim-${i}`, ref); claims[c.id] = c
  const id = relationshipId('person', ref); entities[id] = { ...person(ref, [c.id]), id, refs: [ref], aliases: [], members: [] }
 }
 updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims, exclusions: {} }, relationships: { schema: 1, revision: 1, entities } }), w.env)
 const before = readVersioned(w.home, w.env).version; const start = performance.now()
 const result = publishRelationships(w.home, w.env, now)
 const elapsed = performance.now() - start
 assert.equal(result.written.length, 2002)
 assert.ok(elapsed < 55000, `publication took ${Math.round(elapsed)}ms`)
 assert.equal(readVersioned(w.home, w.env).version - before, 2, 'lease acquisition and one batched publication checkpoint')
 const after = readVersioned(w.home, w.env).version
 assert.deepEqual(publishRelationships(w.home, w.env, now).written, [])
 assert.equal(readVersioned(w.home, w.env).version, after)
})
test('group merges preserve every dated membership including redirected refreshes', () => {
 const w = fakeWorld(); const a = 'slack:T1:C1'; const b = 'slack:T1:C2'; const p = 'slack:T1:U1'; const q = 'slack:T1:U2'
 updateMemory(w.home, { claims: [fact('a', a), fact('b', b), fact('p', p), fact('q', q)] }, w.env, now)
 const group = (ref, id, person_ref) => ({ kind: 'group', ref, label: 'Example group', claim_ids: [id], members: [{ person_ref, claim_ids: [id], valid_until: '2026-12-06' }] })
 updateRelationships(w.home, { entities: [person(p, ['p']), person(q, ['q']), group(a, 'a', p), group(b, 'b', q)] }, w.env, now)
 controlRelationship(w.home, { operation: 'merge', id: relationshipId('group', a), to: relationshipId('group', b) }, w.env, now, owner)
 assert.equal(readRelationships(w.home, { kind: 'group' }, w.env, now).entities[0].members.length, 2)
 updateRelationships(w.home, { entities: [group(a, 'a', p)] }, w.env, now)
 assert.equal(readRelationships(w.home, { kind: 'group' }, w.env, now).entities[0].members.length, 2)
 const mergedPage = join(w.home, `mind/relationships/groups/${relationshipId('group', a)}.md`)
 unlinkSync(mergedPage); publishRelationships(w.home, w.env, now)
 assert.equal(existsSync(mergedPage), false)
})
test('a concurrent index restore fences the old deletion and reports pending publication', () => {
 const w = fakeWorld(); const ref = 'slack:T1:U1'
 updateMemory(w.home, { claims: [fact('one', ref)] }, w.env, now)
 updateRelationships(w.home, { entities: [person(ref, ['one'])] }, w.env, now)
 const path = join(w.home, 'mind/relationships/people.md'); unlinkSync(path)
 let response
 publishRelationships(w.home, w.env, now, { beforeCommit: () => { response = controlRelationship(w.home, { operation: 'restore', id: 'people-index' }, w.env, now, owner) } })
 assert.equal(response.pending, true); assert.match(response.warning, /retry/)
 assert.equal(existsSync(path), true)
 assert.equal(readState(w.home, w.env).relationshipViews['mind/relationships/people.md'].deleted, undefined)
 assert.match(readFileSync(path, 'utf8'), /Example person/)
})
test('page citations survive bank compaction and interrupted journal publication recovers', () => {
 const w = fakeWorld(); const ref = 'slack:T1:U1'
 updateMemory(w.home, { claims: [fact('pinned', ref, { date: '2020-01-01' })] }, w.env, now)
 updateRelationships(w.home, { entities: [person(ref, ['pinned'])] }, w.env, now)
 updateState(w.home, s => { for (let i = 0; i < 2000; i++) s.memoryBank.claims[`unused-${i}`] = fact(`unused-${i}`, 'chat:other'); return s }, w.env)
 updateMemory(w.home, { claims: [] }, w.env, now)
 assert.ok(readState(w.home, w.env).memoryBank.claims.pinned)
 assert.equal(readRelationships(w.home, {}, w.env, now).entities[0].evidence[0].id, 'pinned')
 updateState(w.home, s => { s.relationships.entities[relationshipId('person', ref)].label = 'Updated label'; s.relationships.revision++; return s }, w.env)
 assert.throws(() => publishRelationships(w.home, w.env, now, { beforeCommit: () => { throw new Error('synthetic process interruption') } }), /interruption/)
 const resumed = publishRelationships(w.home, w.env, now)
 assert.deepEqual(resumed.conflicts, [])
 assert.match(readFileSync(join(w.home, 'mind/relationships/people.md'), 'utf8'), /Updated label/)
})

test('an all-pinned bank retains incoming relationship evidence instead of compacting the new claim', () => {
 const w = fakeWorld(); const claims = {}; const entities = {}
 for (let i = 0; i < 2000; i++) {
  const ref = `slack:T1:U${i}`; const c = fact(`claim-${i}`, ref); claims[c.id] = c
  const id = relationshipId('person', ref); entities[id] = { ...person(ref, [c.id]), id, refs: [ref], aliases: [], members: [] }
 }
 updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims, exclusions: {} }, relationships: { schema: 1, revision: 1, entities } }), w.env)
 updateMemory(w.home, { claims: [fact('new-evidence', 'slack:T1:U0', { date: '2020-01-01' })] }, w.env, now)
 const bank = readState(w.home, w.env).memoryBank
 assert.ok(bank.claims['new-evidence']); assert.ok(bank.claims['claim-0'])
 assert.equal(bank.capacityWarning, true)
 assert.equal(Object.keys(bank.claims).length, 2001)
})
