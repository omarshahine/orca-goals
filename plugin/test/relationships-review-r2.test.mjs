import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca } from './helpers.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { updateRelationships, controlRelationship, readRelationships, relationshipId } from '../lib/relationships.mjs'
const now = new Date('2026-12-05T12:00:00Z')
const fact = (id, scope, text = `Observation ${id}.`) => ({ id, bank: 'world', scope, text, date: '2026-12-04', source: '[chat:fixture 2026-12-04]', speaker: 'unknown' })
const person = (ref, claim_ids) => ({ kind: 'person', ref, label: 'Example person', claim_ids })
const owner = { item: 7, event: 'owner-event' }
function seed(w, count, per = 1) {
 const claims = {}; const entities = {}
 for (let i = 0; i < count; i++) {
  const ref = `slack:T1:U${i}`; const ids = []
  for (let j = 0; j < per; j++) { const c = fact(`claim-${i}-${j}`, ref, `Observation ${j}: ${'x'.repeat(900)}`); claims[c.id] = c; ids.push(c.id) }
  const id = relationshipId('person', ref); entities[id] = { ...person(ref, ids), id, refs: [ref], aliases: [], members: [] }
 }
 updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims, exclusions: {} }, relationships: { schema: 1, revision: 1, entities } }), w.env)
}
test('relationship reads page under a byte cap and mutations return compact touched deltas', () => {
 const w = fakeWorld(); seed(w, 2000)
 let cursor; let total = 0; let pages = 0
 do {
  const page = readRelationships(w.home, { cursor, limit: 30, max_bytes: 16384 }, w.env, now)
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16384)
  total += page.entities.length; cursor = page.nextCursor; pages++
  assert.ok(pages < 300)
 } while (cursor)
 assert.equal(total, 2000)
 const result = updateRelationships(w.home, { entities: [person('slack:T1:U0', ['claim-0-0'])] }, w.env, now)
 assert.equal(result.entities.length, 1); assert.equal(result.entities[0].evidence, undefined)
 assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65536)
 const controlled = controlRelationship(w.home, { operation: 'correct', id: relationshipId('person', 'slack:T1:U0'), label: 'Owner label', aliases: [] }, w.env, now, owner)
 assert.equal(controlled.entities.length, 1); assert.ok(Buffer.byteLength(JSON.stringify(controlled)) <= 65536)
})
test('a large profile exposes paged evidence without exceeding read bytes', () => {
 const w = fakeWorld(); seed(w, 1, 40); const id = relationshipId('person', 'slack:T1:U0')
 const small = readRelationships(w.home, { id, max_bytes: 8192 }, w.env, now)
 assert.ok(small.entities[0].detailsRequired)
 const ids = []; let cursor
 do {
  const page = readRelationships(w.home, { id, section: 'evidence', max_bytes: 8192, cursor }, w.env, now)
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192)
  ids.push(...page.records.map(c => c.id)); cursor = page.nextCursor
 } while (cursor)
 assert.equal(new Set(ids).size, 40)
})
test('excluded members skip by ref without blocking other people or valid memberships', () => {
 const w = fakeWorld(); const a = 'slack:T1:U1'; const b = 'slack:T1:U2'; const d = 'slack:T1:U3'; const g = 'slack:T1:C1'
 updateMemory(w.home, { claims: [fact('a', a), fact('b', b), fact('d', d), fact('g', g)] }, w.env, now)
 updateRelationships(w.home, { entities: [person(a, ['a']), person(b, ['b'])] }, w.env, now)
 controlRelationship(w.home, { operation: 'exclude', id: relationshipId('person', a) }, w.env, now, owner)
 const result = updateRelationships(w.home, { entities: [person(d, ['d']), { kind: 'group', ref: g, label: 'Example group', claim_ids: ['g'], members: [a, b].map(person_ref => ({ person_ref, claim_ids: ['g'], valid_until: '2026-12-06' })) }] }, w.env, now)
 assert.ok(result.skipped.some(s => s.ref === a && s.reason === 'excluded member'))
 assert.equal(readRelationships(w.home, { kind: 'group' }, w.env, now).entities[0].members.length, 1)
 assert.ok(readRelationships(w.home, { id: relationshipId('person', d) }, w.env, now).entities.length)
})
test('many people cannot pin the bank above its budget and archived citations remain readable', async () => {
 const { jobHealth } = await import('../lib/health.mjs')
 const w = fakeWorld(); seed(w, 60, 40)
 updateMemory(w.home, { claims: [fact('fresh', 'chat:other')] }, w.env, now)
 const state = readState(w.home, w.env)
 assert.ok(Object.keys(state.memoryBank.claims).length <= 1900)
 assert.equal(state.memoryBank.capacityWarning, undefined)
 updateState(w.home, s => ({ ...s, health: { 'memory-upkeep': { status: 'ok', started: now.getTime() } } }), w.env)
 assert.equal(jobHealth(w.home, 'memory-upkeep', null, w.env, now.getTime()).status, 'ok')
 assert.equal(readRelationships(w.home, { id: relationshipId('person', 'slack:T1:U0'), max_bytes: 65536 }, w.env, now).entities[0].evidence.length, 40)
})

test('survivor refresh keeps inherited group members and index restores record owner evidence', () => {
 const w = fakeWorld(); const a = 'slack:T1:C1'; const b = 'slack:T1:C2'; const p = 'slack:T1:U1'; const q = 'slack:T1:U2'
 updateMemory(w.home, { claims: [fact('a', a), fact('b', b), fact('p', p), fact('q', q)] }, w.env, now)
 const group = (ref, id, person_ref) => ({ kind: 'group', ref, label: 'Example group', claim_ids: [id], members: [{ person_ref, claim_ids: [id], valid_until: '2026-12-06' }] })
 updateRelationships(w.home, { entities: [person(p, ['p']), person(q, ['q']), group(a, 'a', p), group(b, 'b', q)] }, w.env, now)
 controlRelationship(w.home, { operation: 'merge', id: relationshipId('group', a), to: relationshipId('group', b) }, w.env, now, owner)
 updateRelationships(w.home, { entities: [group(b, 'b', q)] }, w.env, now)
 assert.equal(readRelationships(w.home, { kind: 'group' }, w.env, now).entities[0].members.length, 2)
 const path = 'mind/relationships/groups.md'; unlinkSync(join(w.home, path))
 controlRelationship(w.home, { operation: 'restore', id: 'groups-index' }, w.env, now, owner)
 assert.deepEqual(readState(w.home, w.env).relationshipIndexApprovals[path], owner)
})
test('quiet relationship prechecks never publish or change the relationship snapshot', async () => {
 const { runPrecheck } = await import('../lib/precheck.mjs')
 const w = fakeWorld(); const ref = 'slack:T1:U1'
 updateMemory(w.home, { claims: [fact('one', ref)] }, w.env, now)
 updateRelationships(w.home, { entities: [person(ref, ['one'])] }, w.env, now)
 writeFileSync(join(w.home, 'mind/VERSION'), 'fixture-runtime')
 const path = join(w.home, `mind/relationships/people/${relationshipId('person', ref)}.md`); unlinkSync(path)
 const before = readState(w.home, w.env)
 assert.equal((await runPrecheck({ ...w, orca: fakeOrca(), job: 'relationships', now })).run, false)
 const after = readState(w.home, w.env)
 assert.deepEqual(after.relationships, before.relationships)
 assert.deepEqual(after.relationshipViews, before.relationshipViews)
 assert.equal(existsSync(path), false)
 assert.equal(readRelationships(w.home, {}, w.env, now).entities.length, 0)
 controlRelationship(w.home, { operation: 'restore', id: relationshipId('person', ref) }, w.env, now, owner)
 assert.equal(existsSync(path), true)
})
test('capacity and stale-writer checks reject before any citation archive is written', () => {
 const w = fakeWorld(); seed(w, 2000)
 const ref = 'slack:T1:U0'; const id = relationshipId('person', ref)
 updateState(w.home, s => {
  const ids = []
  for (let i = 0; i < 60; i++) { const c = fact(`overflow-${i}`, ref); s.memoryBank.claims[c.id] = c; ids.push(c.id) }
  s.relationships.entities[id].claim_ids = ids.slice(0, 40)
  s.memoryBank.claims.new = fact('new', 'slack:T1:U2000')
  return s
 }, w.env)
 const args = { entities: [person(ref, Array.from({ length: 20 }, (_, i) => `overflow-${i + 40}`)), person('slack:T1:U2000', ['new'])] }
 assert.throws(() => updateRelationships(w.home, args, w.env, now), /capacity/)
 assert.equal(existsSync(join(w.home, 'mind/relationships/archive')), false)
 assert.throws(() => updateRelationships(w.home, { ...args, expected_revision: 0 }, w.env, now), /stale/)
 assert.equal(existsSync(join(w.home, 'mind/relationships/archive')), false)
})

test('archive-backed claims remain owner-correctable and exclusions still update the pages', async () => {
 const { fakeSession } = await import('./helpers.mjs'); const { allTools } = await import('../lib/tools/index.mjs')
 const w = fakeWorld(); seed(w, 60, 40)
 updateMemory(w.home, { claims: [fact('fresh', 'chat:other')] }, w.env, now)
 const state = readState(w.home, w.env)
 const entity = Object.values(state.relationships.entities).find(e => Object.keys(e.archived_claims || {}).length)
 const id = Object.keys(entity.archived_claims)[0]
 const chat = fakeSession(w); const orca = fakeOrca()
 const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 assert.equal(tools.memory_explain({ id }).archived, true)
 const args = { item: 7, operation: 'correct', id, claim: fact('owner-fixed', entity.ref, 'The owner corrected the archived observation.') }
 const request = await tools.memory_control(args)
 assert.equal(request.needs_approval, true)
 orca.comment(7, request.phrase, { at: new Date(now.getTime() + 1000).toISOString() })
 await tools.memory_control(args)
 const page = readRelationships(w.home, { id: entity.id, section: 'evidence', max_bytes: 65536, limit: 100 }, w.env, now)
 assert.ok(page.records.some(c => c.id === 'owner-fixed'))
 assert.ok(!page.records.some(c => c.id === id))
 const exclude = await tools.memory_control({ item: 8, operation: 'exclude', id: 'owner-fixed' })
 orca.comment(8, exclude.phrase, { at: new Date(now.getTime() + 1000).toISOString() })
 await tools.memory_control({ item: 8, operation: 'exclude', id: 'owner-fixed' })
 assert.ok(!readRelationships(w.home, { id: entity.id, section: 'evidence', max_bytes: 65536, limit: 100 }, w.env, now).records.some(c => c.id === 'owner-fixed'))
})
test('relationship approval survives unrelated compaction that archives its target evidence', async () => {
 const { fakeSession } = await import('./helpers.mjs'); const { allTools } = await import('../lib/tools/index.mjs')
 const w = fakeWorld(); seed(w, 60, 40)
 const entity = Object.values(readState(w.home, w.env).relationships.entities)[0]
 const chat = fakeSession(w); const orca = fakeOrca()
 const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 const args = { item: 7, operation: 'correct', id: entity.id, label: 'Owner label', aliases: [] }
 const request = await tools.relationship_control(args)
 updateMemory(w.home, { claims: [fact('unrelated', 'chat:other')] }, w.env, now)
 orca.comment(7, request.phrase, { at: new Date(now.getTime() + 1000).toISOString() })
 const result = await tools.relationship_control(args)
 assert.equal(result.needs_approval, undefined)
 assert.equal(result.entities[0].label, 'Owner label')
})

test('an archive disappearing before verification cannot remove its live claim', async () => {
 const { fsOps } = await import('../lib/platform.mjs')
 const w = fakeWorld(); seed(w, 60, 40)
 const link = fsOps.link
 fsOps.link = (from, to) => { if (String(to).replaceAll('\\', '/').includes('/mind/memory/archive/claims/')) return; return link(from, to) }
 try { assert.throws(() => updateMemory(w.home, { claims: [] }, w.env, now), /archive is damaged/) }
 finally { fsOps.link = link }
 assert.equal(Object.keys(readState(w.home, w.env).memoryBank.claims).length, 2400)
})
test('Unicode reads respect byte budgets and revision changes invalidate a continuation', () => {
 const w = fakeWorld(); seed(w, 1, 40)
 updateState(w.home, s => { for (const c of Object.values(s.memoryBank.claims)) c.text = '字'.repeat(1000); return s }, w.env)
 const id = relationshipId('person', 'slack:T1:U0')
 const first = readRelationships(w.home, { id, section: 'evidence', limit: 100, max_bytes: 4096 }, w.env, now)
 assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 4096); assert.ok(first.nextCursor)
 let cursor = first.nextCursor; let total = first.records.length
 while (cursor) {
  const page = readRelationships(w.home, { id, section: 'evidence', cursor, max_bytes: 4096 }, w.env, now)
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4096); total += page.records.length; cursor = page.nextCursor
 }
 assert.equal(total, 40)
 updateState(w.home, s => { s.memoryBank.revision++; return s }, w.env)
 assert.throws(() => readRelationships(w.home, { cursor: first.nextCursor }, w.env, now), /stale/)
})
