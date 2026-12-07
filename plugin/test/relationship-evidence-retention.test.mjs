import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { archiveSources, hasOwnerChatMention } from '../lib/coverage.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { updateRelationships, controlRelationship, readRelationships } from '../lib/relationships.mjs'
import { reflectionTools } from '../lib/tools/reflection.mjs'
import { dreamTools, DREAM_SECTIONS } from '../lib/tools/dream.mjs'

const now = new Date('2026-12-10T12:00:00Z')
const ref = 'owner-chat:fixture:example-person'
const provider = 'slack:workspace:example'
const claim = (id, scope = ref, over = {}) => ({ id, bank: 'world', scope, text: `Observation ${id}.`, date: '2026-12-01', source: '[chat:fixture 2026-12-01]', speaker: 'owner', ...over })
const entity = (r, id, label = 'Example Person') => ({ kind: 'person', ref: r, label, claim_ids: [id] })
function ownerSource(w, text = 'I met Example Person.') {
  archiveSources(w.home, [{ id: 'fixture', messages: [{ at: now.getTime(), role: 'user', provenance: 'human-request', text }] }], w.env)
}

test('missing or corrupt mention archives skip only the unsupported claim', () => {
  for (const mode of ['missing', 'corrupt']) {
    const w = fakeWorld(); ownerSource(w)
    const source = Object.values(readState(w.home, w.env).coverage.sources)[0]
    if (mode === 'missing') updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: { ...s.coverage.sources, [source.id]: { ...source, archive: '0'.repeat(64) } } } }), w.env)
    else writeFileSync(join(w.home, `mind/coverage/sources/${source.archive}.json`), '{bad json')
    updateMemory(w.home, { claims: [claim('bad'), claim('good', provider)] }, w.env, now)
    const result = updateRelationships(w.home, { entities: [entity(ref, 'bad'), entity(provider, 'good')] }, w.env, now)
    assert.equal(result.entities.length, 1)
    assert.equal(result.entities[0].ref, provider)
    assert.match(result.skipped[0].reason, /coverage archive unavailable/)
    ownerSource(w, 'Example Person sent an update.')
    assert.equal(hasOwnerChatMention(w.home, readState(w.home, w.env), 'fixture', 'Example Person'), true, 'one unavailable record cannot hide a later readable mention')
  }
})

test('held citations survive coverage retention and changed labels without aborting other entities', () => {
  for (const retained of [false, true]) {
    const w = fakeWorld(); ownerSource(w)
    updateMemory(w.home, { claims: [claim('held'), claim('other', provider), claim('unseen', ref, { speaker: 'unknown' })] }, w.env, now)
    updateRelationships(w.home, { entities: [entity(ref, 'held')] }, w.env, now)
    if (!retained) updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: {} } }), w.env)
    const result = updateRelationships(w.home, { entities: [{ ...entity(ref, 'held', 'A different display label'), claim_ids: ['held', 'unseen'] }, entity(provider, 'other')] }, w.env, now)
    assert.equal(result.entities.length, 2)
    assert.equal(result.skipped.length, 1)
    assert.equal(result.skipped[0].claim_id, 'unseen')
    assert.deepEqual(readRelationships(w.home, {}, w.env, now).entities.find(e => e.ref === ref).claim_ids, ['held'])
  }
})

test('merged provider refs cannot bypass owner-chat scope admission checks', () => {
  for (const invalid of [
    { speaker: 'unknown' },
    { source: '[chat:another 2026-12-01]' },
    { missingMention: true },
  ]) {
    const w = fakeWorld(); ownerSource(w)
    updateMemory(w.home, { claims: [claim('owner'), claim('provider', provider), claim('new', ref, invalid), claim('unrelated', 'github:user:example')] }, w.env, now)
    updateRelationships(w.home, { entities: [entity(ref, 'owner'), entity(provider, 'provider')] }, w.env, now)
    const entries = readRelationships(w.home, {}, w.env, now).entities
    controlRelationship(w.home, { operation: 'merge', id: entries.find(e => e.ref === ref).id, to: entries.find(e => e.ref === provider).id }, w.env, now, { item: 7, event: 'owner-merge' })
    if (invalid.missingMention) updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: {} } }), w.env)
    const result = updateRelationships(w.home, { entities: [entity(provider, 'new'), entity('github:user:example', 'unrelated')] }, w.env, now)
    assert.equal(result.skipped[0].claim_id, 'new')
    const merged = readRelationships(w.home, {}, w.env, now).entities.find(e => e.ref === provider)
    assert.ok(!merged.claim_ids.includes('new'))
    assert.match(merged.provenance, /owner-approved merge/)
    assert.doesNotMatch(merged.provenance, /separate from provider identities/)
    assert.ok(readRelationships(w.home, {}, w.env, now).entities.some(e => e.ref === 'github:user:example'))
  }
})

test('Dream body text cannot impersonate the dated publication header', () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'dreams/alignment'), { recursive: true })
  writeFileSync(join(w.home, 'dreams/alignment/latest.md'), '# Dream\n\n' + DREAM_SECTIONS.map((s, i) => `## ${s}\n\n- Imported ${i}, copy of 2020-01-01. [chat:fixture 2026-12-01]\n`).join('\n'))
  reflectionTools({ ...w, clock: () => now }).find(t => t.name === 'reflection_update').handler({ target: 'dream', claims: [] })
  const claims = Object.values(readState(w.home, w.env).reflection.dream.claims)
  assert.equal(claims.length, 5)
  assert.ok(claims.every(c => c.valid_until === '2026-12-24'))
})

test('fresh Dream import expiry follows its publication date rather than legacy source-date migration', () => {
  const w = fakeWorld(); let day = now
  const context = { ...w, clock: () => day }
  const dream = dreamTools(context).find(t => t.name === 'dream_write').handler
  const reflect = reflectionTools(context).find(t => t.name === 'reflection_update').handler
  dream({ markdown: '# Dream\n\n' + DREAM_SECTIONS.map((s, i) => `## ${s}\n\n- Imported ${i}. [chat:fixture 2026-12-01]\n`).join('\n') })
  reflect({ target: 'dream', claims: [] })
  const claims = Object.values(readState(w.home, w.env).reflection.dream.claims)
  assert.ok(claims.every(c => c.valid_until === '2026-12-24'))
  day = new Date('2026-12-16T12:00:00Z')
  reflect({ target: 'dream', claims: [] })
  assert.equal(Object.keys(readState(w.home, w.env).reflection.dream.claims).length, 5)
  day = new Date('2026-12-25T12:00:00Z')
  assert.equal(reflect({ target: 'dream', claims: [] }).delta.expired.length, 5)
})
