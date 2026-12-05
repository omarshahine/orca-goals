import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { relationshipId, readRelationships, controlRelationship, publishRelationships } from '../lib/relationships.mjs'
const now = new Date('2026-12-05T12:00:00Z')
const fact = (id, scope, text = `Observation ${id}.`) => ({ id, bank: 'world', scope, text, date: '2026-12-04', source: '[chat:fixture 2026-12-04]', speaker: 'unknown' })
const owner = { item: 7, event: 'owner-event' }
function seed(w) {
 const claims = {}; const entities = {}
 for (let i = 0; i < 60; i++) {
  const ref = `slack:T1:U${i}`; const ids = []
  for (let j = 0; j < 40; j++) { const c = fact(`claim-${i}-${j}`, ref); claims[c.id] = c; ids.push(c.id) }
  const id = relationshipId('person', ref); entities[id] = { id, kind: 'person', ref, refs: [ref], label: 'Example person', aliases: [], claim_ids: ids, members: [] }
 }
 updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims, exclusions: {} }, relationships: { schema: 1, revision: 1, entities } }), w.env)
}
function evidence(w, id) {
 const found = []; let cursor
 do { const page = readRelationships(w.home, { id, section: 'evidence', limit: 100, max_bytes: 65536, cursor }, w.env, now); found.push(...page.records); cursor = page.nextCursor } while (cursor)
 return found
}
test('merging after compaction preserves all source and survivor archive citations', () => {
 const w = fakeWorld(); seed(w)
 updateMemory(w.home, { claims: [] }, w.env, now)
 const from = relationshipId('person', 'slack:T1:U0'); const to = relationshipId('person', 'slack:T1:U1')
 assert.equal(evidence(w, from).length, 40); assert.equal(evidence(w, to).length, 40)
 controlRelationship(w.home, { operation: 'merge', id: from, to }, w.env, now, owner)
 assert.equal(evidence(w, to).length, 80)
 assert.equal(new Set(evidence(w, to).map(c => c.id)).size, 80)
})
test('a deleted identity records later compaction archives and restores its full page', () => {
 const w = fakeWorld(); seed(w)
 const id = relationshipId('person', 'slack:T1:U0'); const path = join(w.home, `mind/relationships/people/${id}.md`)
 publishRelationships(w.home, w.env, now); unlinkSync(path); publishRelationships(w.home, w.env, now)
 assert.equal(readState(w.home, w.env).relationships.entities[id].deleted, true)
 updateMemory(w.home, { claims: [] }, w.env, now)
 controlRelationship(w.home, { operation: 'restore', id }, w.env, now, owner)
 assert.equal(evidence(w, id).length, 40)
 assert.match(readFileSync(path, 'utf8'), /Observation claim-0-0/)
})
test('one missing or damaged archive never blocks unrelated memory writes or owner changes', async () => {
 const { jobHealth } = await import('../lib/health.mjs')
 for (const damaged of [false, true]) {
  const w = fakeWorld(); seed(w); updateMemory(w.home, { claims: [] }, w.env, now)
  const id = relationshipId('person', 'slack:T1:U0'); const slot = Object.values(readState(w.home, w.env).relationships.entities[id].archived_claims)[0]
  if (damaged) writeFileSync(join(w.home, slot.path), '{broken')
  else unlinkSync(join(w.home, slot.path))
  updateMemory(w.home, { claims: [fact('unrelated', 'chat:other')] }, w.env, now)
  updateMemory(w.home, { claims: [{ ...fact('owner-fixed', 'chat:other', 'Owner correction.'), kind: 'correction', speaker: 'owner', supersedes: ['unrelated'] }] }, w.env, now, owner)
  updateMemory(w.home, { exclude: 'owner-fixed' }, w.env, now, owner)
  assert.equal(evidence(w, id).length, 39)
  publishRelationships(w.home, w.env, now)
  updateState(w.home, s => ({ ...s, health: { 'memory-upkeep': { status: 'ok', started: now.getTime() }, relationships: { status: 'ok', started: now.getTime() } } }), w.env)
  assert.equal(jobHealth(w.home, 'memory-upkeep', null, w.env, now.getTime()).status, 'source_failure')
  assert.equal(jobHealth(w.home, 'relationships', null, w.env, now.getTime()).status, 'source_failure')
 }
})

test('archive damage is reported in read health and repair clears the persistent warning', async () => {
 const { jobHealth } = await import('../lib/health.mjs')
 const { updateRelationships } = await import('../lib/relationships.mjs')
 const w = fakeWorld(); seed(w); updateMemory(w.home, { claims: [] }, w.env, now)
 const id = relationshipId('person', 'slack:T1:U0'); const entity = readState(w.home, w.env).relationships.entities[id]
 const cid = Object.keys(entity.archived_claims)[0]; const path = join(w.home, entity.archived_claims[cid].path); const saved = readFileSync(path, 'utf8')
 unlinkSync(path)
 const page = readRelationships(w.home, { id, section: 'evidence', max_bytes: 65536, limit: 100 }, w.env, now)
 assert.equal(page.health.status, 'source_failure'); assert.equal(page.health.count, 1)
 const healthy = 'slack:T1:U1'
 const result = updateRelationships(w.home, { entities: [{ kind: 'person', ref: entity.ref, label: 'Example person', claim_ids: [cid] }, { kind: 'person', ref: healthy, label: 'New label', claim_ids: ['claim-1-39'] }] }, w.env, now)
 assert.ok(result.skipped.some(e => e.claim_id === cid))
 assert.equal(readRelationships(w.home, { id: relationshipId('person', healthy) }, w.env, now).entities[0].label, 'New label')
 assert.equal(jobHealth(w.home, 'relationships', null, w.env, now.getTime()).status, 'source_failure')
 writeFileSync(path, saved); publishRelationships(w.home, w.env, now)
 assert.equal(evidence(w, id).length, 40)
 assert.deepEqual(readState(w.home, w.env).relationshipArchiveErrors, {})
})
test('under-budget unrelated memory writes do no archive or relationship page reads', async () => {
 const fs = (await import('node:fs')).default; const { syncBuiltinESMExports } = await import('node:module')
 const { fakeOrca } = await import('./helpers.mjs'); const { allTools } = await import('../lib/tools/index.mjs')
 const w = fakeWorld(); seed(w)
 // Keep one existing profile with 40 live claims and a restorable bad archive.
 updateState(w.home, s => {
  s.memoryBank.claims = Object.fromEntries(Object.entries(s.memoryBank.claims).filter(([id]) => id.startsWith('claim-0-')))
  s.relationships.entities = { [relationshipId('person', 'slack:T1:U0')]: s.relationships.entities[relationshipId('person', 'slack:T1:U0')] }
  return s
 }, w.env)
 publishRelationships(w.home, w.env, now)
 const { reflectionHash } = await import('../lib/reflection.mjs')
 const original = readState(w.home, w.env).memoryBank.claims['claim-0-0']
 const hash = reflectionHash(JSON.stringify(original)); const path = `mind/memory/archive/claims/claim-0-0-${hash}.json`
 fs.mkdirSync(join(w.home, 'mind/memory/archive/claims'), { recursive: true }); writeFileSync(join(w.home, path), '{broken')
 updateState(w.home, state => { delete state.memoryBank.claims['claim-0-0']; state.relationships.entities[relationshipId('person', 'slack:T1:U0')].archived_claims = { 'claim-0-0': { path, hash } }; return state }, w.env)
 const tools = Object.fromEntries(allTools({ ...w, orca: fakeOrca(), clock: () => now }).map(t => [t.name, t.handler]))
 const read = fs.readFileSync; let reads = 0
 fs.readFileSync = (path, ...args) => { if (/mind\/(memory\/archive\/claims|relationships)\//.test(String(path).replaceAll('\\', '/'))) reads++; return read(path, ...args) }
 syncBuiltinESMExports()
 try {
  const result = tools.memory_update({ claims: [fact('unrelated', 'chat:other')] })
  assert.equal(reads, 0); assert.equal(result.relationships.unchanged, true)
  const changed = tools.memory_update({ claims: [{ ...fact('claim-0-1', 'slack:T1:U0', 'New cited observation.'), date: '2026-12-05', source: '[chat:fixture 2026-12-05]' }] })
  assert.ok(reads > 0); assert.ok(changed.relationships.writtenCount > 0)
 } finally { fs.readFileSync = read; syncBuiltinESMExports() }
})
test('approval text identifies its capped evidence preview and points to complete pages', async () => {
 const { fakeOrca, fakeSession } = await import('./helpers.mjs'); const { allTools } = await import('../lib/tools/index.mjs')
 const w = fakeWorld(); seed(w); const chat = fakeSession(w)
 const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca: fakeOrca(), clock: () => now }).map(t => [t.name, t.handler]))
 const result = await tools.relationship_control({ item: 7, operation: 'correct', id: relationshipId('person', 'slack:T1:U0'), label: 'Owner label', aliases: [] })
 assert.match(result.context, /capped at 3 citations and 8192 bytes/)
 assert.match(result.context, /page_path/); assert.match(result.context, /complete record/)
})

test('an update preserves repair pointers through an unavailable supersession chain', async () => {
 const { updateRelationships } = await import('../lib/relationships.mjs')
 const w = fakeWorld(); seed(w)
 const id = relationshipId('person', 'slack:T1:U0')
 updateState(w.home, s => {
  s.memoryBank.claims['claim-0-0'].supersededBy = 'claim-0-1'
  s.memoryBank.claims['claim-0-1'].supersedes = ['claim-0-0']
  s.relationships.entities[id].claim_ids = ['claim-0-0', 'claim-0-37', 'claim-0-38', 'claim-0-39']
  return s
 }, w.env)
 updateMemory(w.home, { claims: [] }, w.env, now)
 const slot = readState(w.home, w.env).relationships.entities[id].archived_claims['claim-0-1']
 assert.ok(slot)
 const path = join(w.home, slot.path); const saved = readFileSync(path, 'utf8'); unlinkSync(path)
 updateRelationships(w.home, { entities: [{ kind: 'person', ref: 'slack:T1:U0', label: 'Example person', claim_ids: ['claim-0-39'] }] }, w.env, now)
 assert.ok(readState(w.home, w.env).relationships.entities[id].archived_claims['claim-0-1'])
 writeFileSync(path, saved); publishRelationships(w.home, w.env, now)
 assert.ok(evidence(w, id).some(c => c.id === 'claim-0-1'))
})
