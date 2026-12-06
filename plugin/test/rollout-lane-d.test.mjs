import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca } from './helpers.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { DREAM_SECTIONS } from '../lib/tools/dream.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { readRelationships, updateRelationships } from '../lib/relationships.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { archiveSources } from '../lib/coverage.mjs'
import { readState } from '../lib/state.mjs'

const now = new Date('2026-12-05T12:00:00Z')
const claim = (scope, id = 'named') => ({ id, bank: 'world', scope, text: 'The chat names Example Person as a colleague.', date: '2026-12-04', source: '[chat:fixture 2026-12-04]', speaker: 'unknown' })

test('first structured dream delta imports the complete prior dream, including undated citations and long bodies', () => {
  const w = fakeWorld()
  const tools = Object.fromEntries(allTools({ ...w, orca: fakeOrca(), clock: () => now }).map(t => [t.name, t.handler]))
  const lines = DREAM_SECTIONS.map((s, i) => `## ${s}\n\n- Original ${i}: ${'Evidence detail. '.repeat(30)} [item:7]\n- Another ${i}. [chat:fixture 2026-12-04]`)
  tools.dream_write({ markdown: '# Original dream\n\n' + lines.join('\n\n') })
  tools.reflection_update({ target: 'dream', max_chars: 1000, claims: [{ text: 'A new observation.', date: '2026-12-04', source: '[chat:new 2026-12-04]', speaker: 'unknown' }] })
  const body = readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8')
  assert.ok(body.length <= 1000)
  const detail = readFileSync(join(w.home, 'mind/reflection/dream.md'), 'utf8')
  for (const section of lines) for (const line of section.split('\n').filter(l => l.startsWith('- '))) assert.ok(detail.includes(line.replace(/^- /, '').replace(/ \[(?:item|chat):.*$/, '').trim()), 'prior claim retained in detail')
  const ledger = readState(w.home, w.env).reflection.dream
  assert.equal(Object.keys(ledger.claims).length, 11)
  tools.reflection_update({ target: 'dream', claims: [] })
  assert.equal(readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8'), body)
})

test('owner-chat names produce low-confidence cited pages without joining provider identities', () => {
  const w = fakeWorld(); const refs = ['owner-chat:fixture:example-person', 'owner-chat:other:example-person', 'slack:workspace:example']
  archiveSources(w.home, ['fixture', 'other'].map(id => ({ id, messages: [{ role: 'user', at: now.getTime(), text: 'I met Example Person.', provenance: 'human-request' }] })), w.env)
  updateMemory(w.home, { claims: refs.map((r, i) => ({ ...claim(r, `claim-${i}`), speaker: 'owner', source: `[chat:${i === 1 ? 'other' : 'fixture'} 2026-12-04]` })) }, w.env, now)
  updateRelationships(w.home, { entities: refs.map((ref, i) => ({ kind: 'person', ref, label: 'Example Person', claim_ids: [`claim-${i}`] })) }, w.env, now)
  const entries = readRelationships(w.home, {}, w.env, now).entities
  assert.equal(entries.length, 3)
  for (const e of entries.filter(e => e.ref.startsWith('owner-chat:'))) {
    assert.equal(e.confidence, 'low')
    assert.equal(e.evidence[0].uncertain, true)
    assert.match(readFileSync(join(w.home, `mind/relationships/people/${e.id}.md`), 'utf8'), /Confidence: low.*Owner-chat name mention/)
    assert.ok(e.evidence[0].source.includes(`chat:${e.ref.split(':')[1]}`))
  }
})

test('relationship precheck skips chatter but keeps lowercase owner-named people', async () => {
  for (const [provenance, text, expected] of [['agent-mail', 'Worker completed.', false], ['human-request', 'thanks', false], ['human-request', 'meeting with alex tomorrow', true]]) {
    const w = fakeWorld(); mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), '1.1.0')
    archiveSources(w.home, [{ id: 'fixture', archiveTime: now.getTime(), messages: [{ role: 'user', at: now.getTime(), provenance, text }] }], w.env)
    const result = await runPrecheck({ ...w, job: 'relationships', orca: fakeOrca({ chats: [{ id: 'fixture', lastActivityAt: now.getTime() }] }), now })
    assert.equal(result.run, expected, provenance + ': ' + text)
  }
})

test('owner-chat identity rejects a citation from another chat or a non-chat source', () => {
  for (const source of ['[chat:another 2026-12-04]', '[item:7]']) {
    const w = fakeWorld(); const ref = 'owner-chat:fixture:example-person'
    updateMemory(w.home, { claims: [{ ...claim(ref), source }] }, w.env, now)
    const result = updateRelationships(w.home, { entities: [{ kind: 'person', ref, label: 'Example Person', claim_ids: ['named'] }] }, w.env, now)
    assert.match(result.skipped[0].reason, /same chat/)
    assert.equal(readRelationships(w.home, {}, w.env, now).entities.length, 0)
  }
})

test('scheduled upkeep skips new activity with no readable input while explicit manual review remains available', async () => {
  for (const job of ['memory-upkeep', 'relationships', 'ideas']) {
    const w = fakeWorld(); mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), '1.1.0')
    const orca = fakeOrca({ chats: [{ id: 'fixture', lastActivityAt: now.getTime() }] })
    const result = await runPrecheck({ ...w, job, orca, now })
    assert.equal(result.run, false, job)
    assert.equal(result.reason, 'no job input', job)
    assert.equal((await runPrecheck({ ...w, job, orca, now, force: true })).run, true, 'manual review remains available')
  }
})
