import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { DREAM_SECTIONS } from '../lib/tools/dream.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { sourceCurrent } from '../lib/inbox.mjs'
import { collectWork, workEvidence } from '../lib/work.mjs'
import { readSession } from '../lib/digest.mjs'
import { reflectionHash, writeReflection } from '../lib/reflection.mjs'
import { updateState, readState } from '../lib/state.mjs'
import { fakeWorld, fakeOrca, fakeSession } from './helpers.mjs'

function world() {
  const w = fakeWorld(); const chat = fakeSession(w); const orca = fakeOrca(); orca.addItem(7)
  let now = new Date('2026-12-05T10:00:00')
  const tools = () => Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
  return { ...w, orca, tools, setTime: value => { now = new Date(value) } }
}
const fact = (over = {}) => ({ text: 'Prefers concise updates.', date: '2026-12-04', source: '[chat:fixture 2026-12-04]', speaker: 'owner', ...over })

test('structured reflection deduplicates semantic claims and preserves source dates without rewriting the portrait', () => {
  const w = world(); const t = w.tools()
  const first = t.reflection_update({ target: 'user', claims: [fact()] })
  const before = readFileSync(join(w.home, 'USER.md'), 'utf8')
  const second = w.tools().reflection_update({ target: 'user', claims: [fact({ id: 'another-id', date: '2026-12-05', source: '[chat:confirmation 2026-12-05]' })] })
  assert.equal(second.unchanged, true)
  assert.equal(readFileSync(join(w.home, 'USER.md'), 'utf8'), before)
  assert.match(before, /2026-12-04/)
  assert.equal(first.delta.added.length, 1)
  assert.equal(Object.keys(readState(w.home, w.env).reflection.user.claims).length, 1)
})

test('owner corrections survive both structured and legacy Markdown updates', () => {
  const w = world(); const t = w.tools()
  t.user_update({ markdown: '# Owner\n\nShared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.\n\n- Prefers tea. [chat:old 2026-12-01]\n' })
  const corrected = '# Owner\n\nOwner correction: prefers coffee.\n'
  writeFileSync(join(w.home, 'USER.md'), corrected)
  const result = t.reflection_update({ target: 'user', claims: [fact()] })
  assert.equal(result.conflict, true)
  assert.equal(readFileSync(join(w.home, 'USER.md'), 'utf8'), corrected)
  assert.equal(t.user_update({ markdown: '# Owner\n\nShared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.\n\n- Prefers tea. [chat:old 2026-12-01]\n' }).conflict, true)
})

test('an applied skill can receive a new same-name proposal bound to its live content', () => {
  const w = world(); const t = w.tools()
  const args = { kind: 'skill', name: 'fixture-review', description: 'Review fixture outcomes.', markdown: '# Fixture\n\nRead the fixture.\n', evidence: ['2026-12-03 Reviewed fixtures [run:first 2026-12-03]', '2026-12-04 Reviewed fixtures again [run:second 2026-12-04]'] }
  t.proposal_write(args)
  mkdirSync(join(w.home, 'skills/fixture-review'))
  writeFileSync(join(w.home, 'skills/fixture-review/SKILL.md'), readFileSync(join(w.home, 'proposals/skills/fixture-review/SKILL.md')))
  t.proposal_decide({ path: 'proposals/skills/fixture-review', decision: 'applied', owner_words: 'Owner applied it.' })
  const result = t.proposal_write({ ...args, markdown: '# Fixture\n\nRead and verify the fixture.\n' })
  assert.ok(result.written)
  const record = readState(w.home, w.env).proposals['skills/fixture-review']
  assert.equal(record.status, 'proposed')
  assert.ok(record.baseHash)
  assert.equal(record.history[0].status, 'applied')
})

test('provisional expiry and correction supersession preserve evidence under a bounded portrait', () => {
  const w = world(); const t = w.tools()
  t.reflection_update({ target: 'user', claims: [fact({ id: 'guess', kind: 'provisional', valid_until: '2026-12-05' }), fact({ id: 'correct', text: 'Prefers full source links.', kind: 'correction' })] })
  assert.throws(() => t.reflection_update({ target: 'user', claims: [fact({ text: 'Hide links.', supersedes: ['correct'] })] }), /inference cannot erase/)
  w.setTime('2026-12-06T10:00:00')
  const result = w.tools().reflection_update({ target: 'user', claims: [], max_chars: 1000 })
  assert.deepEqual(result.delta.expired, ['guess'])
  assert.doesNotMatch(readFileSync(join(w.home, 'USER.md'), 'utf8'), /Prefers concise/)
  assert.match(readFileSync(join(w.home, 'mind/reflection/user.md'), 'utf8'), /expired 2026-12-05/)
  assert.ok(readFileSync(join(w.home, 'USER.md'), 'utf8').length <= 1000)
  assert.throws(() => t.reflection_update({ target: 'user', claims: [fact({ date: '2026-02-30' })] }), /claims\[0\].date/)
  assert.throws(() => t.reflection_update({ target: 'user', claims: [], expected_revision: 0 }), /stale/)
})

test('owner-requested manual copy accepts a conflict candidate and stable dreams leave archives alone', () => {
  const w = world(); const t = w.tools()
  t.reflection_update({ target: 'user', claims: [fact()] })
  writeFileSync(join(w.home, 'USER.md'), '# Owner correction\n')
  const conflict = t.reflection_update({ target: 'user', claims: [] })
  writeFileSync(join(w.home, 'USER.md'), readFileSync(join(w.home, conflict.proposed)))
  assert.equal(t.reflection_update({ target: 'user', claims: [] }).unchanged, true)
  assert.ok(t.reflection_update({ target: 'user', claims: [fact({ text: 'Likes fixture examples.' })] }).written)
  t.reflection_update({ target: 'dream', claims: [fact()] })
  const first = readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8')
  w.setTime('2026-12-06T10:00:00')
  assert.equal(w.tools().reflection_update({ target: 'dream', claims: [] }).unchanged, true)
  assert.equal(readFileSync(join(w.home, 'dreams/alignment/latest.md'), 'utf8'), first)
})

test('autonomous dated work supports two-day proposals while prompts and undated observations do not', () => {
  const w = world(); const at = d => new Date(`2026-12-0${d}T10:00:00`).getTime()
  const sessions = [{ id: 'automated-fixture', messages: [
    { role: 'user', at: at(3), text: 'Please build the fixture.' },
    { role: 'assistant', at: at(3), text: 'Built and verified fixture A.' },
    { role: 'assistant', at: at(4), text: 'Built and verified fixture B.' },
    { role: 'assistant', text: 'Completed an untimed fixture.' },
  ] }]
  const entries = collectWork(w.home, sessions, w.env, new Date('2026-12-05T10:00:00'))
  assert.equal(entries.length, 3)
  const dated = entries.filter(e => e.date)
  const t = w.tools(); const records = t.work_read({}).entries
  assert.equal(records.length, 3)
  const args = { kind: 'skill', name: 'work-fixture', description: 'Repeat fixture verification.', markdown: '# Work\n\nVerify fixture outcomes.', work_ids: dated.map(e => e.id) }
  assert.ok(t.proposal_write(args).written)
  assert.throws(() => t.proposal_write({ ...args, name: 'undated', work_ids: [dated[0].id, entries.find(e => !e.date).id] }), /dated recent/)
  collectWork(w.home, sessions, w.env, new Date('2026-12-06T10:00:00'))
  assert.equal(Object.keys(readState(w.home, w.env).workEvidence).length, 3)
  const sameDay = collectWork(w.home, [{ id: 'same-day', messages: [{ role: 'assistant', at: at(4), text: 'Tested another fixture.' }] }], w.env, new Date('2026-12-05T10:00:00')).filter(e => e.date === '2026-12-04')
  assert.throws(() => t.proposal_write({ ...args, name: 'one-day', work_ids: sameDay.map(e => e.id) }), /two different days/)
})

test('tool-result collection redacts outputs and arguments and retains autonomous sessions', () => {
  const w = world(); const path = join(w.root, 'fixture.jsonl')
  writeFileSync(path, [
    { type: 'custom-title', customTitle: 'orca-goals: skill-review run fixture' },
    { type: 'assistant', timestamp: '2026-12-03T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'a', name: 'fixture_test', input: { private: 'ARGUMENT_SENTINEL' } }] } },
    { type: 'user', timestamp: '2026-12-03T10:01:00Z', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'OUTPUT_SENTINEL' }] } },
    { type: 'assistant', timestamp: '2026-12-03T10:02:00Z', message: { content: 'Verified fixture results.' } },
  ].map(x => JSON.stringify(x)).join('\n'))
  const session = readSession(path, 0, { fullText: true, includeToolOutcomes: true })
  const records = collectWork(w.home, [session], w.env, new Date('2026-12-05T10:00:00'))
  assert.equal(records.length, 2)
  assert.match(JSON.stringify(records), /fixture_test returned/)
  assert.doesNotMatch(JSON.stringify(records), /ARGUMENT_SENTINEL|OUTPUT_SENTINEL/)
  const tool = records.find(e => e.provenance === 'tool-outcome')
  assert.throws(() => workEvidence(w.home, [tool.id, tool.id], w.env, new Date('2026-12-05T10:00:00')), /tool-return metadata/)
})

test('memory-removal suggestions stay deduplicated across sessions, days and a rejection', () => {
  const w = world(); const report = () => w.tools().run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed a stale fact.', forget: ['A synthetic stale fact.'] })
  assert.equal(report().forget.length, 1)
  const entry = Object.values(readState(w.home, w.env).inbox).find(e => e.kind === 'forget')
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...entry, status: 'rejected' } } }), w.env)
  w.setTime('2026-12-06T10:00:00')
  assert.equal(report().forget.length, 0)
  assert.equal(Object.values(readState(w.home, w.env).inbox).filter(e => e.kind === 'forget').length, 1)
  assert.equal(w.tools().run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Different fact.', forget: ['A materially different stale fact.'] }).forget.length, 1)
})

test('a saved reflection write intent repairs a crash without overwriting a later owner edit', () => {
  const w = world(); const before = '# Before\n'; const after = '# After\n'
  writeFileSync(join(w.home, 'USER.md'), before)
  updateState(w.home, s => ({ ...s, reflectionFiles: { user: { hash: reflectionHash(before), intent: { before: reflectionHash(before), after: reflectionHash(after), body: after, revision: null } } } }), w.env)
  assert.equal(writeReflection(w.home, 'user', after, w.env).unchanged, true)
  assert.equal(readFileSync(join(w.home, 'USER.md'), 'utf8'), after)
  updateState(w.home, s => ({ ...s, reflectionFiles: { user: { hash: reflectionHash(before), intent: { before: reflectionHash(before), after: reflectionHash(after), body: after, revision: null } } } }), w.env)
  writeFileSync(join(w.home, 'USER.md'), '# Owner changed it\n')
  assert.equal(writeReflection(w.home, 'user', after, w.env).conflict, true)
  assert.equal(readFileSync(join(w.home, 'USER.md'), 'utf8'), '# Owner changed it\n')
})

test('live skill edits invalidate a pending replacement and applied requires the reviewed payload', () => {
  const w = world(); const t = w.tools()
  const args = { kind: 'skill', name: 'example', description: 'Review fixture.', markdown: '# Fixture\n\nVerify fixture.', evidence: ['2026-12-03 Tested fixture [run:a]', '2026-12-04 Tested fixture again [run:b]'] }
  const proposed = t.proposal_write(args)
  writeFileSync(join(w.home, 'skills/example/SKILL.md'), '# Owner edited this skill.\n')
  const s = readState(w.home, w.env)
  assert.equal(sourceCurrent(w.home, s, s.inbox[proposed.decision], w.env, new Date('2026-12-05T10:00:00')), false)
  assert.throws(() => t.proposal_decide({ path: 'proposals/skills/example', decision: 'applied', owner_words: 'Use it.' }), /exact reviewed/)
  assert.equal(readFileSync(join(w.home, 'skills/example/SKILL.md'), 'utf8'), '# Owner edited this skill.\n')
})

test('work retention bounds busy days without crowding out earlier workdays', () => {
  const w = world(); const now = new Date('2026-12-05T10:00:00')
  const messages = Array.from({ length: 500 }, (_, i) => ({ role: 'assistant', at: now.getTime(), text: `Tested fixture ${i}.` }))
  messages.push({ role: 'assistant', at: now.getTime() - 86400000, text: 'Tested yesterday fixture.' })
  const entries = collectWork(w.home, [{ id: 'busy', messages }], w.env, now)
  assert.equal(entries.length, 33)
  assert.ok(entries.some(e => e.date === '2026-12-04'))
  assert.equal(collectWork(w.home, [], w.env, new Date(now.getTime() + 31 * 86400000)).length, 0)
})

test('a compact portrait keeps omitted claims in linked detail and exact legacy repeats do not write a new archive', () => {
  const w = world(); const t = w.tools()
  const result = t.reflection_update({ target: 'user', max_chars: 1000, claims: Array.from({ length: 10 }, (_, i) => fact({ id: `claim-${i}`, text: `Fixture ${i}: ${'Evidence detail. '.repeat(15)}` })) })
  assert.ok(result.omitted > 0)
  assert.ok(readFileSync(join(w.home, 'USER.md'), 'utf8').length <= 1000)
  assert.match(readFileSync(join(w.home, result.detail), 'utf8'), /Fixture 9:/)
  const md = DREAM_SECTIONS.map(s => `## ${s}\n\n- None.\n`).join('\n')
  t.dream_write({ markdown: md })
  const before = statSync(join(w.home, 'dreams/alignment/latest.md')).mtimeMs
  w.setTime('2026-12-06T10:00:00')
  assert.equal(w.tools().dream_write({ markdown: md }).unchanged, true)
  assert.equal(statSync(join(w.home, 'dreams/alignment/latest.md')).mtimeMs, before)
  assert.equal(existsSync(join(w.home, 'dreams/alignment/2026-12-06.md')), false)
})

test('weekly precheck through work_read produces a same-name live-skill revision from two autonomous workdays', async () => {
  const w = world(); const transcript = fakeSession(w, { title: 'orca-goals: fixture automation run 1' })
  writeFileSync(transcript.file, [
    { type: 'custom-title', customTitle: 'orca-goals: fixture automation run 1' },
    { type: 'user', timestamp: '2026-12-03T10:00:00Z', message: { content: 'Build the synthetic fixture.' } },
    { type: 'assistant', timestamp: '2026-12-03T10:01:00Z', message: { content: 'Built and verified the synthetic fixture.' } },
    { type: 'assistant', timestamp: '2026-12-04T10:01:00Z', message: { content: 'Built and verified the second synthetic fixture.' } },
  ].map(x => JSON.stringify(x)).join('\n'))
  const checked = await runPrecheck({ ...w, job: 'skill-review', now: new Date('2026-12-05T10:00:00') })
  assert.equal(checked.run, true)
  const t = w.tools()
  const entries = t.work_read({}).entries
  assert.equal(entries.length, 2)
  const args = { kind: 'skill', name: 'example', description: 'Verify synthetic fixtures.', markdown: '# Fixture\n\nVerify the synthetic fixture.', work_ids: entries.map(e => e.id) }
  t.proposal_write(args)
  writeFileSync(join(w.home, 'skills/example/SKILL.md'), readFileSync(join(w.home, 'proposals/skills/example/SKILL.md')))
  t.proposal_decide({ path: 'proposals/skills/example', decision: 'applied', owner_words: 'Apply the reviewed fixture skill.' })
  const applied = readFileSync(join(w.home, 'skills/example/SKILL.md'), 'utf8')
  t.proposal_write({ ...args, markdown: '# Fixture\n\nVerify and record the synthetic fixture.' })
  const rec = readState(w.home, w.env).proposals['skills/example']
  assert.equal(rec.status, 'proposed')
  assert.equal(rec.baseHash, reflectionHash(applied))
  assert.equal(rec.history[0].owner_words, 'Apply the reviewed fixture skill.')
  assert.equal(readFileSync(join(w.home, 'skills/example/SKILL.md'), 'utf8'), applied)
})
