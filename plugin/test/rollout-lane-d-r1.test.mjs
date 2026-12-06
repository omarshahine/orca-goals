import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca } from './helpers.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { DREAM_SECTIONS } from '../lib/tools/dream.mjs'
import { reflectionHash } from '../lib/reflection.mjs'
import { archiveSources, hasPendingCoverage } from '../lib/coverage.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { jobHealth } from '../lib/health.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { updateRelationships } from '../lib/relationships.mjs'

const now = new Date('2026-12-05T12:00:00Z')
function enrolled() {
  const w = fakeWorld(); mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), '1.1.0')
  return w
}
const tools = (w, clock) => Object.fromEntries(allTools({ ...w, orca: fakeOrca(), clock }).map(t => [t.name, t.handler]))

test('successive Dream imports obey the projection budget, expire, and retain complete evidence', () => {
  const w = fakeWorld(); let day = new Date('2026-12-01T12:00:00Z'); const t = tools(w, () => day)
  let original
  for (let i = 0; i < 5; i++) {
    day = new Date(`2026-12-0${i + 1}T12:00:00Z`)
    const body = '# Dream\n\n' + DREAM_SECTIONS.map((s, j) => `## ${s}\n\n- Night ${i}, section ${j}: ${'Dated supporting evidence. '.repeat(12)} [chat:fixture 2026-12-01]\n`).join('\n')
    t.dream_write({ markdown: body })
    if (!i) original = readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8')
    t.reflection_update({ target: 'dream', claims: [], max_chars: 1000 })
    assert.ok(readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8').length <= 1000, `night ${i}`)
    assert.match(readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8'), new RegExp(`Night ${i}, section 0`), 'the current import takes priority over earlier nights')
  }
  assert.equal(readFileSync(join(w.home, `mind/reflection/archive/dream-documents/${reflectionHash(original)}.md`), 'utf8'), original)
  assert.match(readFileSync(join(w.home, 'mind/reflection/dream.md'), 'utf8'), /Night 0, section 0/)
  const ids = Object.keys(readState(w.home, w.env).reflection.dream.claims)
  assert.equal(ids.length, 25)
  day = new Date('2026-12-22T12:00:00Z')
  const expired = t.reflection_update({ target: 'dream', claims: [] })
  assert.equal(expired.delta.expired.length, 25)
  assert.equal(Object.keys(readState(w.home, w.env).reflection.dream.claims).length, 0)
  assert.match(readFileSync(join(w.home, 'mind/reflection/dream.md'), 'utf8'), /expired/)
  t.reflection_update({ target: 'dream', claims: [] })
  assert.equal(Object.keys(readState(w.home, w.env).reflection.dream.claims).length, 0, 'expired generated content cannot reimport itself')
})

test('Dream checkpoint does not mark owner additions as generated imports', () => {
  const w = fakeWorld(); const t = tools(w, () => now)
  t.reflection_update({ target: 'dream', claims: [] })
  const path = join(w.home, 'dreams/alignment/latest.md')
  writeFileSync(path, readFileSync(path, 'utf8') + '\nOwner local note.\n')
  t.reflection_update({ target: 'dream', claims: [] })
  const actual = readFileSync(path, 'utf8')
  assert.match(actual, /Owner local note/)
  assert.notEqual(readState(w.home, w.env).reflectionImports.dream, reflectionHash(actual))
})

test('previously unbounded Dream imports acquire expiry without losing their archive', () => {
  const w = fakeWorld(); const t = tools(w, () => new Date('2026-12-22T12:00:00Z'))
  updateState(w.home, s => ({ ...s, reflection: { dream: { rev: 1, created: '2026-12-01', max_chars: 1000, claims: { old: { id: 'old', text: 'An older imported observation.', date: '2026-12-01', source: '[item:7]', speaker: 'unknown (imported Markdown)', kind: 'observation', section: DREAM_SECTIONS[0], valid_until: null, legacyLine: '- An older imported observation. [item:7]', evidence: [{ date: '2026-12-01', source: '[item:7]', speaker: 'unknown (imported Markdown)' }], history: [] } } } } }), w.env)
  assert.deepEqual(t.reflection_update({ target: 'dream', claims: [] }).delta.expired, ['old'])
  const state = readState(w.home, w.env)
  assert.equal(state.reflection.dream.claims.old, undefined)
  const archived = state.reflection.dream.recentArchived.find(c => c.id === 'old')
  assert.match(readFileSync(join(w.home, archived.path), 'utf8'), /An older imported observation/)
})

test('Relationships acknowledges chatter and exposes a human mention buried in the next batch', async () => {
  const w = enrolled()
  const messages = Array.from({ length: 400 }, (_, i) => ({ role: 'user', at: now.getTime() - 500 + i, provenance: i === 200 ? 'human-request' : 'agent-mail', text: i === 200 ? 'I met Example Person today.' : 'Automated status. '.repeat(150) }))
  // Simulate an existing cache from before agent mail stopped being admitted.
  // The regression must keep exercising old backlog after collector upgrades.
  archiveSources(w.home, [{ id: 'fixture', messages: messages.map(m => ({ ...m, provenance: 'human-request' })) }], w.env)
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: Object.fromEntries(Object.entries(s.coverage.sources).map(([id, source]) => [id, { ...source, provenance: source.order === 200 ? 'human-request' : 'agent-mail' }])) } }), w.env)
  const orca = fakeOrca({ chats: [{ id: 'fixture', lastActivityAt: now.getTime() }] })
  const first = await runPrecheck({ ...w, job: 'relationships', orca, now })
  assert.equal(first.run, false)
  assert.equal(readState(w.home, w.env).coverage.jobs.relationships.pending, null)
  const second = await runPrecheck({ ...w, job: 'relationships', orca, now })
  assert.equal(second.run, true)
  assert.match(readFileSync(second.digest.path, 'utf8'), /I met Example Person/)
})

test('chatter-only Relationships clears backlog health and its collection watermark', async () => {
  const w = enrolled()
  archiveSources(w.home, [{ id: 'fixture', messages: [{ role: 'user', at: now.getTime(), provenance: 'agent-mail', text: 'Automated status.' }, { role: 'user', at: now.getTime() + 1, provenance: 'human-request', text: 'thanks' }] }], w.env)
  const orca = fakeOrca({ chats: [{ id: 'fixture', lastActivityAt: now.getTime() + 1 }] })
  assert.equal((await runPrecheck({ ...w, job: 'relationships', orca, now })).run, false)
  assert.equal(hasPendingCoverage(w.home, 'relationships', w.env), false)
  assert.notEqual(jobHealth(w.home, 'relationships', null, w.env).status, 'unread_backlog')
  assert.equal(readState(w.home, w.env).watermarks.relationships, now.getTime() + 1)
})

test('a partial human message cannot be classified quiet from its greeting prefix', async () => {
  const w = enrolled()
  archiveSources(w.home, [{ id: 'fixture', messages: [{ role: 'user', at: now.getTime(), provenance: 'human-request', text: 'thanks' + ' '.repeat(70000) + 'I met Example Person.' }] }], w.env)
  const orca = fakeOrca({ chats: [{ id: 'fixture', lastActivityAt: now.getTime() }] })
  assert.equal((await runPrecheck({ ...w, job: 'relationships', orca, now })).run, true)
})

test('empty-input upkeep advances watermarks and avoids repeating the collection', async () => {
  for (const job of ['ideas', 'relationships', 'memory-upkeep']) {
    const w = enrolled(); const orca = fakeOrca({ chats: [{ id: 'fixture', lastActivityAt: now.getTime() }] })
    assert.equal((await runPrecheck({ ...w, job, orca, now })).reason, 'no job input')
    assert.equal(readState(w.home, w.env).watermarks[job], now.getTime(), job)
    assert.equal(readState(w.home, w.env).coverage.jobs[job].pending, null)
    assert.equal((await runPrecheck({ ...w, job, orca, now })).reason, 'no new activity')
  }
})

test('owner-chat identity requires owner speech, a human-request name mention, and accepts colon chat ids', () => {
  for (const [speaker, role, provenance, text, accepted] of [
    ['unknown', 'user', 'human-request', 'I met Example Person.', false],
    ['bot', 'assistant', 'bot-response', 'I met Example Person.', false],
    ['owner', 'assistant', 'bot-response', 'I met Example Person.', false],
    ['owner', 'user', 'external-source', 'I met Example Person.', false],
    ['owner', 'user', 'agent-mail', 'I met Example Person.', false],
    ['owner', 'user', 'human-request', 'Unrelated owner message.', false],
    ['owner', 'user', 'human-request', 'I met Example Person.', true],
  ]) {
    const w = fakeWorld(); const chat = 'orca:fixture'; const ref = `owner-chat:${chat}:example-person`
    archiveSources(w.home, [{ id: chat, messages: [{ at: now.getTime(), role, provenance, text }] }], w.env)
    updateMemory(w.home, { claims: [{ id: 'named', bank: 'world', scope: ref, text: 'Example Person was mentioned.', date: '2026-12-04', source: `[chat:${chat} 2026-12-04]`, speaker }] }, w.env, now)
    const apply = () => updateRelationships(w.home, { entities: [{ kind: 'person', ref, label: 'Example Person', claim_ids: ['named'] }] }, w.env, now)
    if (accepted) assert.equal(apply().entities.length, 1)
    else { const result = apply(); assert.equal(result.entities.length, 0); assert.match(result.skipped[0].reason, /owner-declared speech|human-request/, `${speaker}/${provenance}`) }
  }
})

test('empty Skill review instructions bind run_context before reading work', () => {
  const text = readFileSync(new URL('../templates/jobs/skill-review.md', import.meta.url), 'utf8')
  const context = text.indexOf('Call `run_context`')
  assert.ok(context >= 0)
  assert.ok(text.indexOf('call `work_read`') > context)
})
