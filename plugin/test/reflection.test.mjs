import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { botCommandLine, exactBotCommandLine, forgetFactIssue, HOST } from '../lib/platform.mjs'
import { test } from 'node:test'
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { dreamForgetEnabled } from '../lib/enroll-settings.mjs'
import { findOrca } from '../lib/orca.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { DREAM_SECTIONS } from '../lib/tools/dream.mjs'
import { jobHealth } from '../lib/health.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { archiveSources, cachedSession, prepareCoverage } from '../lib/coverage.mjs'
import { sourceCurrent } from '../lib/inbox.mjs'
import { collectWork, workEvidence } from '../lib/work.mjs'
import { readSession } from '../lib/digest.mjs'
import { reflectionHash, writeReflection } from '../lib/reflection.mjs'
import { updateState, readState } from '../lib/state.mjs'
import { BOT_ID, fakeWorld, fakeOrca, fakeSession, approveProposal, saveFixtureSettings } from './helpers.mjs'

function world({ dreamForgetCommands = false } = {}) {
  const w = fakeWorld()
  if (dreamForgetCommands) {
    saveFixtureSettings(w)
    updateState(w.home, s => ({ ...s, dreamForgetCommands }), w.env)
  }
  const chat = fakeSession(w); const orca = fakeOrca(); orca.addItem(7)
  let now = new Date('2026-12-05T10:00:00')
  const clock = () => now
  const tools = () => {
    const t = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock }).map(t => [t.name, t.handler]))
    return { ...t, proposal_decide: args => approveProposal(t.proposal_decide, orca, args, clock) }
  }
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
  assert.ok(result.written)
  assert.match(readFileSync(join(w.home, 'USER.md'), 'utf8'), /Owner correction: prefers coffee/)
  assert.ok(t.user_update({ markdown: '# Owner\n\nShared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.\n\n- Prefers tea. [chat:old 2026-12-01]\n' }).written)
  assert.match(readFileSync(join(w.home, 'USER.md'), 'utf8'), /Owner correction: prefers coffee/)
  assert.doesNotMatch(readFileSync(join(w.home, 'USER.md'), 'utf8'), /Prefers tea/)
  assert.ok(t.user_update({ markdown: readFileSync(join(w.home, 'USER.md'), 'utf8') }).written)
  assert.throws(() => t.user_update({ markdown: readFileSync(join(w.home, 'USER.md'), 'utf8') + 'Invented uncited inference.\n' }), /Uncited/)
  assert.ok(t.run_report({ job: 'dream', status: 'ok', summary: 'Owner correction retained.', no_change: true }).report)
})

test('an applied skill can receive a new same-name proposal bound to its live content', async () => {
  const w = world(); const t = w.tools()
  const args = { kind: 'skill', name: 'fixture-review', description: 'Review fixture outcomes.', markdown: '# Fixture\n\nRead the fixture.\n', evidence: ['2026-12-03 Reviewed fixtures [run:first 2026-12-03]', '2026-12-04 Reviewed fixtures again [run:second 2026-12-04]'] }
  t.proposal_write(args)
  mkdirSync(join(w.home, 'skills/fixture-review'))
  writeFileSync(join(w.home, 'skills/fixture-review/SKILL.md'), readFileSync(join(w.home, 'proposals/skills/fixture-review/SKILL.md')))
  await t.proposal_decide({ path: 'proposals/skills/fixture-review', decision: 'applied' })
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

test('owner edits become a durable correction baseline and stable dreams leave archives alone', () => {
  const w = world(); const t = w.tools()
  t.reflection_update({ target: 'user', claims: [fact()] })
  writeFileSync(join(w.home, 'USER.md'), '# Owner correction\n')
  t.reflection_update({ target: 'user', claims: [] })
  assert.match(readFileSync(join(w.home, 'USER.md'), 'utf8'), /Owner correction/)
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
    { type: 'custom-title', customTitle: 'Fixture validation run 1' },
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

test('memory-removal suggestions go back to the bot, deduplicated, and never become owner decisions', () => {
  const w = world({ dreamForgetCommands: true }); const report = forget => w.tools().run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed a stale fact.', forget })
  const first = report(['A synthetic stale fact.', ' A synthetic stale fact. '])
  assert.equal(first.forget.length, 1)
  assert.equal(first.forget[0], exactBotCommandLine(['bot', 'memory', 'forget', '--fact', 'A synthetic stale fact.', '--bot', BOT_ID]))
  w.setTime('2026-12-06T10:00:00')
  assert.equal(report(['A materially different stale fact.']).forget.length, 1)
  assert.equal(Object.values(readState(w.home, w.env).inbox || {}).filter(e => e.kind === 'forget').length, 0)
})

test('a saved reflection write intent repairs a crash without overwriting a later owner edit', () => {
  const w = world(); const before = '# Before\n'; const after = '# After\n'
  writeFileSync(join(w.home, 'USER.md'), before)
  updateState(w.home, s => ({ ...s, reflectionFiles: { user: { hash: reflectionHash(before), intent: { before: reflectionHash(before), after: reflectionHash(after), body: after, revision: null } } } }), w.env)
  assert.equal(writeReflection(w.home, 'user', after, w.env).unchanged, true)
  assert.equal(readFileSync(join(w.home, 'USER.md'), 'utf8'), after)
  updateState(w.home, s => ({ ...s, reflectionFiles: { user: { hash: reflectionHash(before), intent: { before: reflectionHash(before), after: reflectionHash(after), body: after, revision: null } } } }), w.env)
  writeFileSync(join(w.home, 'USER.md'), '# Owner changed it\n')
  assert.ok(writeReflection(w.home, 'user', after, w.env).written)
  assert.match(readFileSync(join(w.home, 'USER.md'), 'utf8'), /Owner changed it/)
})

test('live skill edits invalidate a pending replacement and applied requires the reviewed payload', async () => {
  const w = world(); const t = w.tools()
  const args = { kind: 'skill', name: 'example', description: 'Review fixture.', markdown: '# Fixture\n\nVerify fixture.', evidence: ['2026-12-03 Tested fixture [run:a]', '2026-12-04 Tested fixture again [run:b]'] }
  const proposed = t.proposal_write(args)
  writeFileSync(join(w.home, 'skills/example/SKILL.md'), '# Owner edited this skill.\n')
  const s = readState(w.home, w.env)
  assert.equal(sourceCurrent(w.home, s, s.inbox[proposed.decision], w.env, new Date('2026-12-05T10:00:00')), false)
  await assert.rejects(t.proposal_decide({ path: 'proposals/skills/example', decision: 'applied' }), /exact reviewed/)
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
  await t.proposal_decide({ path: 'proposals/skills/example', decision: 'applied' })
  const applied = readFileSync(join(w.home, 'skills/example/SKILL.md'), 'utf8')
  t.proposal_write({ ...args, markdown: '# Fixture\n\nVerify and record the synthetic fixture.' })
  const rec = readState(w.home, w.env).proposals['skills/example']
  assert.equal(rec.status, 'proposed')
  assert.equal(rec.baseHash, reflectionHash(applied))
  assert.equal(rec.history[0].owner_words, 'Approve')
  assert.equal(readFileSync(join(w.home, 'skills/example/SKILL.md'), 'utf8'), applied)
})

test('pre-PR reflection files without hashes upgrade and continue on subsequent nights', () => {
  const w = world(); const t = w.tools()
  const user = '# Owner\n\nShared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.\n\n- Earlier preference. [chat:old 2026-12-01]\n'
  const dream = DREAM_SECTIONS.map(s => `## ${s}\n\n- Earlier insight. [chat:old 2026-12-01]\n`).join('\n')
  // These are the actual pre-PR Markdown layouts, with no reflectionFiles state.
  writeFileSync(join(w.home, 'USER.md'), user)
  mkdirSync(join(w.home, 'dreams/alignment'), { recursive: true })
  writeFileSync(join(w.home, 'dreams/alignment/latest.md'), '<!-- orca-goals: copy of 2026-12-04.md -->\n' + dream)
  assert.equal(readState(w.home, w.env).reflectionFiles, undefined)
  for (const day of [5, 6]) {
    w.setTime(`2026-12-0${day}T10:00:00`)
    assert.ok(t.user_update({ markdown: user.replace('Earlier preference.', `Preference ${day}.`) }).written)
    assert.ok(t.dream_write({ markdown: dream.replaceAll('Earlier insight.', `Insight ${day}.`) }).written)
    assert.ok(t.run_report({ job: 'dream', status: 'ok', summary: 'Updated reflection.' }).report)
  }
})

test('weekly-only transport evidence never enters Dream or Study coverage or cache views', () => {
  const w = world(); const at = Date.parse('2026-12-04T12:00:00Z')
  const sessions = [
    { id: 'own-run', title: 'orca-goals: dream run 4', lastActivityAt: at, messages: [{ at, role: 'user', text: 'Run the dream job' }, { at, role: 'assistant', text: 'Completed fixture review.' }] },
    { id: 'home', title: 'Home', lastActivityAt: at, messages: [{ at, role: 'assistant', text: 'Tool metadata', provenance: 'tool-outcome' }, { at, role: 'user', text: 'A genuine request.' }] },
  ]
  archiveSources(w.home, sessions, w.env, 'skill-review', { now: at })
  for (const job of ['dream', 'study']) {
    const batch = prepareCoverage(w.home, job, { sinceMs: 0, env: w.env, now: at })
    const ids = new Set(batch.chunks.flatMap(c => (c.ranges || [c]).map(r => r.source)))
    const selected = [...ids].map(id => readState(w.home, w.env).coverage.sources[id])
    assert.equal(selected.length, 1)
    assert.equal(selected[0].provenance, 'human-request')
    assert.equal(cachedSession(w.home, 'own-run', `orca:${at}`, 0, w.env, job).messages.length, 0)
    assert.equal(cachedSession(w.home, 'home', `orca:${at}`, 0, w.env, job).messages.length, 1)
  }
  assert.equal(cachedSession(w.home, 'home', `orca:${at}`, 0, w.env, 'skill-review').messages.length, 1)
})

test('claim cap archives complete oldest records, expired claims prune and explicit reassertion renews', () => {
  const w = world(); const t = w.tools()
  const claims = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`c${i}`, { ...fact({ id: `c${i}`, text: `Fixture ${i}.` }), evidence: [] }]))
  updateState(w.home, s => ({ ...s, reflection: { user: { rev: 1, created: '2026-12-04', max_chars: 1000, claims } } }), w.env)
  const added = t.reflection_update({ target: 'user', claims: [fact({ id: 'new', text: 'Newest fixture.' })] })
  assert.equal(Object.keys(readState(w.home, w.env).reflection.user.claims).length, 1000)
  assert.equal(added.delta.archived.length, 1)
  const path = join(w.home, 'mind/reflection/archive/user')
  const archived = JSON.parse(readFileSync(join(path, readdirSync(path)[0]), 'utf8'))
  assert.ok(archived.text && archived.source && archived.id)
  t.reflection_update({ target: 'dream', claims: [fact({ id: 'temporary', kind: 'provisional', valid_until: '2026-12-05' })] })
  w.setTime('2026-12-06T10:00:00')
  w.tools().reflection_update({ target: 'dream', claims: [] })
  assert.equal(readState(w.home, w.env).reflection.dream.claims.temporary, undefined)
  w.tools().reflection_update({ target: 'dream', claims: [fact({ id: 'temporary', kind: 'provisional', valid_until: '2026-12-05' })] })
  const renewed = readState(w.home, w.env).reflection.dream.claims.temporary
  assert.ok(renewed.valid_until > '2026-12-06')
  assert.equal(renewed.expiredAt, undefined)
})

test('empty weekly review quiet-skips and undated work follows dated work', async () => {
  const w = world()
  assert.equal((await runPrecheck({ ...w, job: 'skill-review', now: new Date('2026-12-05T10:00:00') })).run, false)
  collectWork(w.home, [{ id: 'fixture', messages: [{ role: 'assistant', text: 'Completed undated work.' }, { role: 'assistant', at: Date.parse('2026-12-04T10:00:00'), text: 'Completed dated work.' }] }], w.env, new Date('2026-12-05T10:00:00'))
  const t = w.tools()
  const entries = t.work_read({}).entries
  t.run_report({ job: 'skill-review', status: 'ok', summary: 'No repeated work warranted a skill.', no_change: true })
  assert.equal((await runPrecheck({ ...w, job: 'skill-review', now: new Date('2026-12-05T10:00:00') })).run, false, 'already reviewed work stays quiet')
  assert.ok(entries[0].date)
  assert.equal(entries[1].date, null)
})

test('legacy starter framing migrates to neutral wording and still updates on night two', () => {
  const w = world(); const t = w.tools()
  const legacy = '# Owner\n\nShared core: `~/.orca-goals/USER-CORE.md`. Only Fixture Owner edits it. This file never contradicts it.\n\n- Prefers fixtures. [chat:fixture 2026-12-04]\n'
  writeFileSync(join(w.home, 'USER.md'), legacy)
  for (const day of [5, 6]) {
    w.setTime(`2026-12-0${day}T10:00:00`)
    assert.ok(t.user_update({ markdown: legacy.replace('Prefers fixtures.', `Prefers fixture ${day}.`) }).written)
    const text = readFileSync(join(w.home, 'USER.md'), 'utf8')
    assert.match(text, /Only the owner edits it/)
    assert.doesNotMatch(text, /Only Fixture Owner/)
    assert.match(text, new RegExp(`Prefers fixture ${day}`))
  }
})

test('claim-cap archival preserves oldest owner corrections and reports an all-correction overflow in health', () => {
  const w = world(); const t = w.tools()
  const seeded = correctionOnly => Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`c${i}`, { ...fact({ id: `c${i}`, text: `Fixture ${i}.`, date: i === 0 ? '2026-11-01' : '2026-12-01', kind: correctionOnly || i === 0 ? 'correction' : 'observation', section: DREAM_SECTIONS[0] }), evidence: [] }]))
  updateState(w.home, s => ({ ...s, reflection: { user: { rev: 1, created: '2026-12-04', max_chars: 1000, claims: seeded(false) } } }), w.env)
  t.reflection_update({ target: 'user', claims: [fact({ id: 'new', text: 'A new fixture.' })] })
  assert.equal(readState(w.home, w.env).reflection.user.claims.c0.kind, 'correction')
  assert.match(readFileSync(join(w.home, 'USER.md'), 'utf8'), /Fixture 0/)
  updateState(w.home, s => ({ ...s, reflection: { dream: { rev: 1, created: '2026-12-04', max_chars: 1000, claims: seeded(true) } } }), w.env)
  const result = t.reflection_update({ target: 'dream', claims: [fact({ id: 'extra', text: 'An extra owner correction.', kind: 'correction' })] })
  assert.match(result.warning, /retained in full/)
  assert.equal(Object.keys(readState(w.home, w.env).reflection.dream.claims).length, 1001)
  t.run_report({ job: 'dream', status: 'ok', summary: 'Reviewed corrections.', no_change: true })
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'blocked')
})

test('maintenance transcripts do not become repeated work while goal execution remains eligible', () => {
  const w = world(); const message = { role: 'assistant', at: Date.parse('2026-12-04T12:00:00Z'), text: 'Completed fixture housekeeping.' }
  const entries = collectWork(w.home, ['dream', 'study', 'skill-review', 'inbox-delivery', 'goal-checkin'].map(name => ({ id: name, title: `orca-goals: ${name} run 1`, messages: [message] })), w.env, new Date('2026-12-05T10:00:00'))
  assert.equal(entries.length, 1)
  assert.match(entries[0].source, /goal-checkin/)
})

test('maintenance reports cannot establish workdays or defeat the weekly quiet skip, including old ledger entries', async () => {
  const w = world()
  mkdirSync(join(w.home, 'mind/reports'), { recursive: true })
  for (const job of ['dream', 'study', 'inbox-delivery', 'skill-review']) for (const day of ['03', '04']) {
    writeFileSync(join(w.home, `mind/reports/2026-12-${day}-${job}.md`), `# Run\n\n- status: ok\n- no_change: false\n\n## Summary\n\nCompleted ${job} maintenance.\n`)
  }
  const legacy = ['03', '04'].map(day => ({ id: `old-${day}`, date: `2026-12-${day}`, source: `[report:mind/reports/2026-12-${day}-dream.md 2026-12-${day}]`, summary: 'Completed reflection.', provenance: 'reported-outcome', observedAt: Date.parse('2026-12-05T10:00:00') }))
  updateState(w.home, s => ({ ...s, workEvidence: Object.fromEntries(legacy.map(e => [e.id, e])) }), w.env)
  assert.throws(() => workEvidence(w.home, legacy.map(e => e.id), w.env, new Date('2026-12-05T10:00:00')), /dated recent outcome/)
  assert.deepEqual(w.tools().work_read({}).entries, [])
  assert.equal((await runPrecheck({ ...w, job: 'skill-review', now: new Date('2026-12-05T10:00:00') })).run, false)
  writeFileSync(join(w.home, 'mind/reports/2026-12-04-goal-checkin--fixture.md'), '# Run\n\n## Summary\n\nVerified synthetic project progress.\n')
  assert.equal(w.tools().work_read({}).entries.length, 1)
})

test('superseded corrections archive before active corrections at the claim cap', () => {
  const w = world()
  const claims = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`c${i}`, { ...fact({ id: `c${i}`, text: `Owner correction ${i}.`, kind: 'correction', section: DREAM_SECTIONS[0] }), evidence: [], ...(i === 0 ? { supersededBy: 'c1' } : {}) }]))
  updateState(w.home, s => ({ ...s, reflection: { user: { rev: 1, created: '2026-12-04', max_chars: 1000, claims } } }), w.env)
  const result = w.tools().reflection_update({ target: 'user', claims: [fact({ id: 'new-correction', text: 'Newest correction.', kind: 'correction' })] })
  const ledger = readState(w.home, w.env).reflection.user
  assert.deepEqual(result.delta.archived, ['c0'])
  assert.equal(Object.keys(ledger.claims).length, 1000)
  assert.equal(ledger.capacityWarning, false)
  assert.equal(ledger.claims.c1.kind, 'correction')
})

test('2100 weekly tool outcomes cannot evict unread Dream or Study owner evidence', () => {
  const w = world(); const before = Date.parse('2026-12-03T10:00:00Z'); const after = before + 86400000
  archiveSources(w.home, [{ id: 'owner-chat', title: 'Home', messages: [{ at: before, role: 'user', text: 'An unread owner learning request.' }] }], w.env, 'dream', { now: after })
  const ownerId = Object.keys(readState(w.home, w.env).coverage.sources)[0]
  const sessions = [{ id: 'coding-run', title: 'Fixture build', messages: Array.from({ length: 2100 }, (_, i) => ({ at: after + i, role: 'assistant', provenance: 'tool-outcome', text: `Tool fixture-${i} returned (output omitted).` })) }]
  collectWork(w.home, sessions, w.env, new Date(after))
  archiveSources(w.home, sessions, w.env, 'skill-review', { now: after + 5000 })
  const state = readState(w.home, w.env)
  assert.ok(state.coverage.sources[ownerId])
  assert.equal(Object.keys(state.coverage.sources).length, 1)
  assert.ok(Object.keys(state.workEvidence).length > 0)
  assert.ok(!state.coverage.retention?.evictedMessages)
  for (const job of ['dream', 'study']) assert.ok(prepareCoverage(w.home, job, { sinceMs: 0, env: w.env, now: after + 5000 }).chunks.some(c => (c.ranges || [c]).some(r => r.source === ownerId)))
})

test('identical Dream payload with retained local corrections leaves the file and dated archives unchanged', () => {
  const w = world(); const t = w.tools()
  const md = DREAM_SECTIONS.map(s => `## ${s}\n\n- A cited fixture. [chat:fixture 2026-12-04]\n`).join('\n')
  t.dream_write({ markdown: md })
  const path = join(w.home, 'dreams/alignment/latest.md')
  writeFileSync(path, readFileSync(path, 'utf8') + '\nA retained local correction.\n')
  t.dream_write({ markdown: md })
  const content = readFileSync(path, 'utf8'); const modified = statSync(path).mtimeMs
  w.setTime('2026-12-06T10:00:00')
  const result = w.tools().dream_write({ markdown: md })
  assert.equal(result.unchanged, true)
  assert.equal(readFileSync(path, 'utf8'), content)
  assert.equal(statSync(path).mtimeMs, modified)
  assert.equal(existsSync(join(w.home, 'dreams/alignment/2026-12-06.md')), false)
})

test('restating a superseded claim without an id reports the supersession rather than silently succeeding', () => {
  const w = world(); const t = w.tools()
  const original = t.reflection_update({ target: 'user', claims: [fact()] }).delta.added[0]
  t.reflection_update({ target: 'user', claims: [fact({ id: 'replacement', text: 'Prefers detailed updates.', kind: 'correction', supersedes: [original] })] })
  const revision = readState(w.home, w.env).reflection.user.rev
  assert.throws(() => t.reflection_update({ target: 'user', claims: [fact()] }), /was superseded by replacement/)
  assert.equal(readState(w.home, w.env).reflection.user.rev, revision)
})

test('first structured upgrade imports every cited pre-PR USER claim and archives the complete portrait', () => {
  const w = world()
  const original = '# Existing owner\n\nShared core: `~/.orca-goals/USER-CORE.md`. Only Fixture Owner edits it. This file never contradicts it.\n\n## Preferences\n\n- 2026-12-01 Prefers fixture tables. [chat:legacy-one 2026-12-01]\n- 2026-12-02 Prefers explicit source links. [chat:legacy-two 2026-12-02] [item:7]\n'
  writeFileSync(join(w.home, 'USER.md'), original)
  w.tools().reflection_update({ target: 'user', claims: [fact()] })
  const current = readFileSync(join(w.home, 'USER.md'), 'utf8')
  for (const text of ['Prefers fixture tables.', 'Prefers explicit source links.', '[chat:legacy-one 2026-12-01]', '[chat:legacy-two 2026-12-02]', '[item:7]']) assert.ok(current.includes(text), text)
  const ledger = readState(w.home, w.env).reflection.user
  assert.ok(Object.values(ledger.claims).some(c => c.text === 'Prefers fixture tables.'))
  assert.equal(readFileSync(join(w.home, `mind/reflection/archive/user-documents/${reflectionHash(original)}.md`), 'utf8'), original)
})

test('Markdown updates import new claims into an existing structured USER ledger before rendering', () => {
  const w = world(); const t = w.tools()
  t.reflection_update({ target: 'user', claims: [fact()] })
  const markdown = '# Owner\n\nShared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.\n\n- 2026-12-03 Needs fixture A. [chat:markdown-a 2026-12-03]\n- 2026-12-04 Needs fixture B. [chat:markdown-b 2026-12-04]\n'
  t.user_update({ markdown })
  t.reflection_update({ target: 'user', claims: [] })
  const current = readFileSync(join(w.home, 'USER.md'), 'utf8')
  assert.match(current, /Needs fixture A.*\[chat:markdown-a 2026-12-03\]/)
  assert.match(current, /Needs fixture B.*\[chat:markdown-b 2026-12-04\]/)
  assert.equal(Object.values(readState(w.home, w.env).reflection.user.claims).filter(c => c.text.startsWith('Needs fixture')).length, 2)
})

test('a forced USER shrink archives every removed claim with its complete citations', () => {
  const w = world(); const t = w.tools()
  t.reflection_update({ target: 'user', claims: Array.from({ length: 12 }, (_, i) => fact({ id: `shrink-${i}`, text: `Fixture ${i}: ${'Detailed evidence. '.repeat(12)}` })) })
  const before = readFileSync(join(w.home, 'USER.md'), 'utf8')
  t.reflection_update({ target: 'user', claims: [], max_chars: 1000 })
  const after = readFileSync(join(w.home, 'USER.md'), 'utf8')
  assert.ok(after.length < before.length)
  const archive = readFileSync(join(w.home, `mind/reflection/archive/user-documents/${reflectionHash(before)}.md`), 'utf8')
  assert.equal(archive, before)
  for (const line of before.split('\n').filter(line => /\[chat:/.test(line) && !after.includes(line))) assert.ok(archive.includes(line))
})

test('expired reflection claims archive even behind older superseded claims',()=>{
 const w=world(), claim=(id,extra)=>({...fact({id}),kind:'observation',evidence:[],history:[],...extra})
 updateState(w.home,s=>({...s,reflection:{dream:{rev:1,created:'2026-12-01',max_chars:8000,recentArchived:[],capacityWarning:false,claims:{old:claim('old',{date:'2026-12-01',supersededBy:'replacement'}),expired:claim('expired',{valid_until:'2026-12-03'})}}}}),w.env)
 w.tools().reflection_update({target:'dream',claims:[]})
 const ledger=readState(w.home,w.env).reflection.dream
 assert.equal(ledger.claims.expired,undefined);assert.ok(ledger.claims.old)
 assert.ok(ledger.recentArchived.some(c=>c.id==='expired'))
})
test('superseded reflection text cannot resurface under a different id',()=>{
 const w=world(), t=w.tools()
 t.reflection_update({target:'user',claims:[fact({id:'old'})]})
 t.reflection_update({target:'user',claims:[fact({id:'replacement',text:'Prefers detailed updates.',kind:'correction',supersedes:['old']})]})
 assert.throws(()=>t.reflection_update({target:'user',claims:[fact({id:'another-id'})]}),/superseded/)
})
test('introducing a false capacity warning does not increment a legacy reflection revision',()=>{
 const w=world(),t=w.tools();t.reflection_update({target:'dream',claims:[fact({id:'one'})]})
 updateState(w.home,s=>{delete s.reflection.dream.capacityWarning;return s},w.env)
 const rev=readState(w.home,w.env).reflection.dream.rev
 t.reflection_update({target:'dream',claims:[]})
 assert.equal(readState(w.home,w.env).reflection.dream.rev,rev)
})


test('Dream forget commands use the configured CLI and preserve exact shell arguments', { skip: HOST.platform === 'win32' }, () => {
  const w = world({ dreamForgetCommands: true })
  const cli = join(w.root, 'configured cli')
  writeFileSync(cli, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)))\n`)
  chmodSync(cli, 0o755)
  const fact = 'A synthetic "fact" with apostrophe\'s, $HOME, `echo wrong` and spaces.'
  const result = w.tools().run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Synthetic review.', forget: [fact] })
  const args = JSON.parse(execFileSync('/bin/sh', ['-c', result.forget[0]], { env: { PATH: '', ORCA_CLI_COMMAND: cli }, encoding: 'utf8' }))
  assert.deepEqual(args, ['bot', 'memory', 'forget', '--fact', fact, '--bot', BOT_ID])
})

for (const job of ['memory-upkeep', 'study', 'goal-checkin', 'skill-review', 'inbox-delivery', 'relationships', 'ideas']) {
  test(`${job} lists memory suggestions for Dream without authorizing removal`, () => {
    const w = world()
    const fact = 'A synthetic stale fact.'
    const result = w.tools().run_report({ job, ...(job === 'goal-checkin' ? { goal: 'example' } : {}), status: 'ok', no_change: true, summary: 'Synthetic review.', forget: [fact] })
    assert.deepEqual(result.forget, [])
    assert.deepEqual(result.forget_suggestions, [fact])
    assert.match(result.forget_note, /queued for the next Dream/)
    assert.match(result.forget_note, /must not change MEMORY.md/)
    const report = readFileSync(join(w.home, result.report), 'utf8')
    assert.match(report, /suggestions only for Dream/)
    assert.ok(report.includes(fact))
    assert.doesNotMatch(report, /bot memory forget/)
  })
}


test('queued suggestions reach a quiet Dream and acknowledge only its received snapshot', async () => {
  const w = world()
  const source = w.tools()
  const args = { job: 'memory-upkeep', status: 'ok', no_change: true, summary: 'Synthetic review.', forget: ['Synthetic stale fact.'] }
  source.run_report(args)
  source.run_report(args)
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, args.forget)
  const precheck = await runPrecheck({ ...w, job: 'dream', now: new Date('2026-12-05T10:00:00') })
  assert.equal(precheck.run, true)
  const session = {}
  const dream = Object.fromEntries(allTools({ ...w, session, clock: () => new Date('2026-12-05T10:00:00') }).map(t => [t.name, t.handler]))
  const context = await dream.run_context({ job: 'dream' })
  assert.deepEqual(context.forget_suggestions, args.forget)
  assert.equal(context.forget_unavailable, undefined)
  assert.doesNotMatch(context.forget_note, /forget_unavailable|bounded command|dropping them/)
  assert.match(context.forget_note, /Include only clearly stale exact facts in run_report forget/)
  assert.match(context.forget_note, /successful Dream report acknowledges this snapshot/)
  source.run_report({ ...args, forget: ['Another synthetic stale fact.'] })
  dream.run_report({ job: 'dream', status: 'failed', summary: 'Synthetic interruption.' })
  assert.equal(readState(w.home, w.env).forgetSuggestions.length, 2)
  dream.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed queued suggestions.' })
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, ['Another synthetic stale fact.'])
  source.run_report(args)
  dream.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Continuation without another context read.' })
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, ['Another synthetic stale fact.', 'Synthetic stale fact.'])
  const next = Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  assert.deepEqual((await next.run_context({ job: 'dream' })).forget_suggestions, ['Another synthetic stale fact.', 'Synthetic stale fact.'])
  next.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed queued suggestion.', forget: ['Another synthetic stale fact.'] })
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, [])
  assert.equal(Object.values(readState(w.home, w.env).inbox || {}).filter(e => e.kind === 'forget').length, 0)
})

for (const mode of ['full', 'oversized']) {
  test(`${mode} suggestions do not block report progress and record warnings`, () => {
    const w = world()
    const queued = Array.from({ length: mode === 'full' ? 128 : 0 }, (_, i) => `Synthetic fact ${i}.`)
    updateState(w.home, s => ({ ...s, forgetSuggestions: queued, pendingActivity: { ...s.pendingActivity, study: 1234 } }), w.env)
    const dropped = mode === 'full' ? 'Overflow synthetic fact.' : 'x'.repeat(4001)
    const valid = mode === 'full' ? queued[0] : 'Valid synthetic fact.'
    archiveSources(w.home, [{ id: 'suggestion-fixture', title: 'Synthetic study input', lastActivityAt: 1234, messages: [{ role: 'user', at: 1234, text: 'Synthetic input to consume.' }] }], w.env)
    const batch = prepareCoverage(w.home, 'study', { sinceMs: 0, env: w.env })
    assert.ok(batch.chunks.length)
    const tools = w.tools()
    for (const chunk of batch.chunks) {
      tools.digest_read({ job: 'study', batch: batch.id, chunk: chunk.id })
      tools.digest_consume({ job: 'study', batch: batch.id, chunk: chunk.id })
    }
    const result = tools.run_report({ job: 'study', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Synthetic successful review.', forget: [dropped, valid] })
    assert.deepEqual(result.forget_suggestions, [valid])
    assert.deepEqual(result.forget_dropped, [{ fact: dropped, index: 1, reason: mode === 'full' ? 'Dream suggestion queue is full' : 'fact exceeds 4000 UTF-8 bytes' }])
    assert.match(result.forget_warnings[0], /Do not retry the report/)
    const state = readState(w.home, w.env)
    assert.equal(state.watermarks.study, 1234)
    assert.equal(state.pendingActivity.study, undefined)
    for (const chunk of batch.chunks) assert.ok(state.coverage.jobs.study.offsets[chunk.source] >= chunk.to)
    assert.equal(state.health.study.status, 'no_change')
    assert.deepEqual(state.forgetSuggestions, mode === 'full' ? queued : [valid])
    const report = readFileSync(join(w.home, result.report), 'utf8')
    assert.match(report, /## Memory suggestion warnings/)
    assert.match(report, mode === 'full' ? /queue is full/ : /exceeds 4000 UTF-8 bytes/)
    assert.doesNotMatch(report, /Coverage commit failed|status: failed/)
  })
}

test('Windows forget transport preserves quotes, Unicode, newlines and shell metacharacters exactly', () => {
  const w = world({ dreamForgetCommands: true })
  const cli = join(w.root, 'configured cli')
  const preload = join(w.root, 'capture.cjs')
  writeFileSync(preload, `const fs = require('node:fs'); const exists = fs.existsSync; fs.existsSync = path => path === ${JSON.stringify(cli)} || exists(path); require('node:module').syncBuiltinESMExports(); require('node:child_process').spawnSync = (bin, args) => { process.stdout.write(JSON.stringify({ bin, args })); return { status: 0 }; };`)
  const fact = "The owner prefers \"tea\" and apostrophe's.\nUnicode: 茶; $HOME; backtick: `; slash: \\."
  const expected = ['bot', 'memory', 'forget', '--fact', fact, '--bot', BOT_ID]
  const saved = HOST.platform
  let command
  try {
    HOST.platform = 'win32'
    command = w.tools().run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Synthetic review.', forget: [fact] }).forget[0]
    assert.equal(command, exactBotCommandLine(expected))
  } finally { HOST.platform = saved }
  // Decode PowerShell single-quoted literals, then exercise the actual Node
  // bootstrap on every host, capturing the exact native spawn boundary.
  const tokens = command.match(/'(?:[^']|'')*'|[^\s]+/g).map(token => token.startsWith("'") ? token.slice(1, -1).replace(/''/g, "'") : token)
  assert.equal(tokens[0], '&')
  assert.equal(tokens[2], '-e')
  for (const arg of tokens.slice(2)) assert.doesNotMatch(arg, /["\r\n]/)
  const actual = JSON.parse(execFileSync(process.execPath, ['--require', preload, ...tokens.slice(2)], { env: { PATH: '', ORCA_CLI_COMMAND: cli }, encoding: 'utf8' }))
  assert.deepEqual(actual, { bin: cli, args: expected })
})


test('an older Dream snapshot cannot acknowledge the same fact queued again after another Dream reviewed it', async () => {
  const w = world()
  const make = () => Object.fromEntries(allTools({ ...w }).map(t => [t.name, t.handler]))
  const source = make(), first = make(), older = make()
  const report = { job: 'study', status: 'ok', no_change: true, summary: 'Synthetic review.', forget: ['Synthetic stale fact.'] }
  source.run_report(report)
  await first.run_context({ job: 'dream' })
  await older.run_context({ job: 'dream' })
  first.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed snapshot.' })
  source.run_report(report)
  older.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed older snapshot.' })
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, report.forget)
})


for (const extension of ['cmd', 'bat']) {
  test(`Windows forget commands use the native resolver fallback for a configured .${extension} shim`, () => {
    const w = world()
    const local = 'C:\\Synthetic\\AppData\\Local'
    const native = `${local}\\Programs\\orca\\resources\\bin\\orca.exe`
    const shim = `C:\\Synthetic\\orca.${extension}`
    const env = { PATH: '', LOCALAPPDATA: local, ORCA_CLI_COMMAND: shim }
    const expectedBin = findOrca(env, { platform: 'win32', exists: path => path === native })
    assert.equal(expectedBin, native)
    const preload = join(w.root, 'capture-shim.cjs')
    writeFileSync(preload, `const fs = require('node:fs'); const exists = fs.existsSync; fs.existsSync = path => path === ${JSON.stringify(native)} || exists(path); require('node:module').syncBuiltinESMExports(); require('node:child_process').spawnSync = (bin, args) => { process.stdout.write(JSON.stringify({ bin, args })); return { status: 0 }; };`)
    const args = ['bot', 'memory', 'forget', '--fact', 'The owner prefers "tea".\nSynthetic second line.', '--bot', BOT_ID]
    const command = exactBotCommandLine(args, process.execPath, 'powershell')
    const tokens = command.match(/'(?:[^']|'')*'|[^\s]+/g).map(token => token.startsWith("'") ? token.slice(1, -1).replace(/''/g, "'") : token)
    const actual = JSON.parse(execFileSync(process.execPath, ['--require', preload, ...tokens.slice(2)], { env, encoding: 'utf8' }))
    assert.deepEqual(actual, { bin: expectedBin, args })
  })
}


test('Dream bounds direct facts by UTF-8 bytes before generating commands', () => {
  const w = world({ dreamForgetCommands: true }), tools = w.tools()
  for (const fact of ['x'.repeat(4001), '茶'.repeat(1334)]) assert.throws(() => tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Review.', forget: [fact] }), /4000 UTF-8 bytes/)
  const result = tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Review.', forget: ['x'.repeat(4000)] })
  assert.equal(result.forget.length, 1)
  assert.ok(exactBotCommandLine(['bot', 'memory', 'forget', '--fact', 'x'.repeat(4000), '--bot', BOT_ID], process.execPath, 'powershell').length < 32767)
})

test('Dream returns shell and readable exact facts with review acknowledgement timing', async () => {
  const w = world({ dreamForgetCommands: true }), source = w.tools(), dream = w.tools()
  source.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Review.', forget: ['Synthetic stale fact.'] })
  await dream.run_context({ job: 'dream' })
  const fact = 'Synthetic "quoted" fact.\nSecond line.'
  const result = dream.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Review.', forget: [fact] })
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, [])
  assert.deepEqual(result.forget_facts, [fact])
  assert.equal(result.forget_shell, HOST.platform === 'win32' ? 'powershell' : 'bash')
  assert.match(result.forget_note, /acknowledges review.*before these commands run/)
  assert.match(result.forget_note, /commands remain in the Markdown report/)
  const report = readFileSync(join(w.home, result.report), 'utf8')
  assert.ok(report.includes(JSON.stringify(fact)))
  assert.ok(report.includes(`Command (${result.forget_shell})`))
})

for (const status of ['failed', 'blocked']) test(`Dream ${status} report prohibits executing returned commands`, () => {
  const w = world({ dreamForgetCommands: true })
  const result = w.tools().run_report({ job: 'dream', status, summary: 'Review incomplete.', forget: ['Synthetic stale fact.'] })
  assert.match(result.forget_note, /do not execute these commands: complete a successful Dream review first/)
})

test('suggestion queue deduplicates trimmed identity while retaining first exact fact and token', () => {
  const w = world(), tools = w.tools()
  const report = forget => tools.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Review.', forget })
  report([' Synthetic stale fact. '])
  const token = readState(w.home, w.env).forgetSuggestionTokens[' Synthetic stale fact. ']
  const result = report(['Synthetic stale fact.'])
  assert.deepEqual(result.forget_suggestions, [' Synthetic stale fact. '])
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, [' Synthetic stale fact. '])
  assert.equal(readState(w.home, w.env).forgetSuggestionTokens[' Synthetic stale fact. '], token)
})

for (const mode of ['script', 'missing']) test(`Windows native forget diagnostics explain ${mode} executable failure`, () => {
  const w = world(), preload = join(w.root, 'capture-error.cjs')
  writeFileSync(preload, `require('node:child_process').spawnSync = () => ({ error: Object.assign(new Error('synthetic failure'), { code: 'ENOENT' }) });`)
  const command = exactBotCommandLine(['bot', 'memory', 'forget'], process.execPath, 'powershell')
  const tokens = command.match(/'(?:[^']|'')*'|[^\s]+/g).map(token => token.startsWith("'") ? token.slice(1, -1).replace(/''/g, "'") : token)
  assert.throws(() => execFileSync(process.execPath, ['--require', preload, ...tokens.slice(2)], { env: { PATH: '', ORCA_GOALS_ORCA_BIN: mode === 'script' ? 'synthetic.cmd' : 'synthetic.exe' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), error => {
    assert.match(String(error.stderr), mode === 'script' ? /Native CLI required.*ORCA_GOALS_ORCA_BIN/ : /Native CLI could not run \(ENOENT\).*ORCA_GOALS_ORCA_BIN/)
    return true
  })
})


test('queued multibyte facts share the direct Dream UTF-8 byte limit without truncation', async () => {
  const w = world({ dreamForgetCommands: true }), source = w.tools(), dream = w.tools()
  const accepted = '茶'.repeat(1333) + 'x', rejected = '茶'.repeat(1334)
  const result = source.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Review.', forget: [accepted, rejected] })
  assert.deepEqual(result.forget_suggestions, [accepted])
  assert.deepEqual(result.forget_dropped, [{ fact: rejected, index: 2, reason: 'fact exceeds 4000 UTF-8 bytes' }])
  assert.deepEqual((await dream.run_context({ job: 'dream' })).forget_suggestions, [accepted])
  const reviewed = dream.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Review.', forget: [accepted] })
  assert.deepEqual(reviewed.forget_facts, [accepted])
  assert.equal(reviewed.forget[0], exactBotCommandLine(['bot', 'memory', 'forget', '--fact', accepted, '--bot', BOT_ID]))
})

for (const status of ['failed', 'blocked']) test(`oversized ${status} Dream report preserves coverage and session read receipts`, () => {
  const w = world({ dreamForgetCommands: true }), session = {}
  const tools = Object.fromEntries(allTools({ ...w, session }).map(t => [t.name, t.handler]))
  archiveSources(w.home, [{ id: 'rejected-report', title: 'Synthetic Dream input', lastActivityAt: 1234, messages: [{ role: 'user', at: 1234, text: 'Synthetic input to consume.' }] }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  assert.ok(batch.chunks.length)
  for (const chunk of batch.chunks) {
    tools.digest_read({ job: 'dream', batch: batch.id, chunk: chunk.id })
    tools.digest_consume({ job: 'dream', batch: batch.id, chunk: chunk.id })
  }
  const before = structuredClone(readState(w.home, w.env)), readChunks = [...session.readChunks]
  assert.ok(readChunks.length)
  assert.throws(() => tools.run_report({ job: 'dream', status, summary: 'Review incomplete.', forget: ['茶'.repeat(1334)] }), /4000 UTF-8 bytes/)
  assert.deepEqual(readState(w.home, w.env), before)
  assert.deepEqual([...session.readChunks], readChunks)
})


test('JSON escape expansion is bounded before Dream report side effects', () => {
  const w = world({ dreamForgetCommands: true }), tools = w.tools(), fact = '\u0001'.repeat(4000)
  assert.ok(exactBotCommandLine(['bot', 'memory', 'forget', '--fact', fact, '--bot', BOT_ID], process.execPath, 'powershell').length >= 32767)
  const before = readState(w.home, w.env)
  assert.throws(() => tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Review.', forget: [fact] }), /encoded Windows command-line limit/)
  assert.deepEqual(readState(w.home, w.env), before)
  const queued = tools.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Review.', forget: [fact, 'Synthetic valid fact.'] })
  assert.deepEqual(queued.forget_suggestions, ['Synthetic valid fact.'])
  assert.match(queued.forget_dropped[0].reason, /encoded Windows/)
})

test('repeated Dream batch ignores newly supplied oversized facts', () => {
  const w = world({ dreamForgetCommands: true }), session = {}, tools = Object.fromEntries(allTools({ ...w, session }).map(t => [t.name, t.handler]))
  archiveSources(w.home, [{ id: 'repeat-dream', title: 'Synthetic input', lastActivityAt: 1234, messages: [{ role: 'user', at: 1234, text: 'Synthetic input.' }] }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { sinceMs: 0, env: w.env })
  for (const chunk of batch.chunks) {
    tools.digest_read({ job: 'dream', batch: batch.id, chunk: chunk.id })
    tools.digest_consume({ job: 'dream', batch: batch.id, chunk: chunk.id })
  }
  const args = { job: 'dream', status: 'ok', no_change: true, coverage_batch: batch.id, summary: 'Review.' }
  tools.run_report(args)
  const before = readState(w.home, w.env)
  const result = tools.run_report({ ...args, forget: ['茶'.repeat(4000), '\u0001'.repeat(4000)] })
  assert.equal(result.already_reported, true)
  assert.deepEqual(result.forget, [])
  assert.deepEqual(readState(w.home, w.env), before)
})

test('Dream flags legacy uncommandable queue facts and explicitly acknowledges their review', async () => {
  const w = world({ dreamForgetCommands: true }), tools = w.tools(), oversized = '茶'.repeat(4000), expanded = '\u0001'.repeat(4000), valid = 'Synthetic valid fact.'
  updateState(w.home, s => ({ ...s, forgetSuggestions: [oversized, expanded, valid] }), w.env)
  const context = await tools.run_context({ job: 'dream' })
  assert.deepEqual(context.forget_suggestions, [valid])
  assert.deepEqual(context.forget_unavailable.map(entry => entry.fact), [oversized, expanded])
  assert.match(context.forget_unavailable[0].reason, /4000 UTF-8 bytes/)
  assert.match(context.forget_unavailable[1].reason, /encoded Windows/)
  assert.match(context.forget_note, /Facts listed in forget_unavailable/)
  assert.match(context.forget_note, /omit them from run_report forget/)
  tools.run_report({ job: 'dream', status: 'failed', summary: 'Interrupted.' })
  assert.equal(readState(w.home, w.env).forgetSuggestions.length, 3)
  const result = tools.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed unavailable facts separately and dropped them.', forget: [valid] })
  assert.deepEqual(result.forget_facts, [valid])
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, [])
})

test('trim-equivalent arrivals during a held snapshot share its review and generation token', async () => {
  const w = world(), source = w.tools(), dream = w.tools()
  const report = forget => source.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Review.', forget })
  report([' Synthetic stale fact. '])
  const context = await dream.run_context({ job: 'dream' })
  const token = readState(w.home, w.env).forgetSuggestionTokens[' Synthetic stale fact. ']
  report(['Synthetic stale fact.'])
  assert.deepEqual(context.forget_suggestions, [' Synthetic stale fact. '])
  assert.equal(readState(w.home, w.env).forgetSuggestionTokens[' Synthetic stale fact. '], token)
  dream.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed snapshot.' })
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, [])
  report(['Synthetic stale fact.'])
  assert.notEqual(readState(w.home, w.env).forgetSuggestionTokens['Synthetic stale fact.'], token)
})


function acceptedControlFact(bot) {
  const commandLength = fact => exactBotCommandLine(['bot', 'memory', 'forget', '--fact', fact, '--bot', bot], 'node.exe', 'powershell').length
  const baseline = commandLength('')
  const growth = commandLength('\u0001') - baseline
  const count = Math.floor((32767 - 4096 - 512 - baseline) / growth)
  assert.ok(count > 0, 'the resolver URL must leave room for a test fact')
  return '\u0001'.repeat(count)
}

test('encoded fact validation accounts for configured executable and bot lengths', () => {
  const bot = 'fixture', fact = acceptedControlFact(bot)
  assert.equal(forgetFactIssue(fact, bot, 'node.exe'), null)
  const longNode = 'C:\\synthetic\\' + 'x'.repeat(1000) + '\\node.exe'
  assert.match(forgetFactIssue(fact, bot, longNode), /encoded Windows/)
  assert.match(forgetFactIssue(fact, 'x'.repeat(1000), 'node.exe'), /encoded Windows/)
})

test('encoded command validation reserves exactly 4096 characters below the Windows limit', () => {
  const bot = 'fixture', fact = acceptedControlFact(bot)
  const args = ['bot', 'memory', 'forget', '--fact', fact, '--bot', bot]
  const initial = exactBotCommandLine(args, 'node.exe', 'powershell')
  const node = 'node.exe' + 'x'.repeat(32767 - 4096 - 1 - initial.length)
  const command = exactBotCommandLine(args, node, 'powershell')
  assert.equal(command.length, 32767 - 4096 - 1)
  assert.equal(forgetFactIssue(fact, bot, node), null)
  assert.match(forgetFactIssue(fact, bot, node + 'x'), /4096 characters reserved for install-path headroom/)
})

test('accepted encoded facts retain headroom for a longer Windows resolver URL', () => {
  const bot = 'fixture', fact = acceptedControlFact(bot)
  const command = exactBotCommandLine(['bot', 'memory', 'forget', '--fact', fact, '--bot', bot], 'node.exe', 'powershell')
  assert.equal(forgetFactIssue(fact, bot, 'node.exe'), null)
  const tokens = command.match(/'(?:[^']|'')*'|[^\s]+/g).map(token => token.startsWith("'") ? token.slice(1, -1).replace(/''/g, "'") : token)
  const payload = tokens[4]
  const program = Buffer.from(payload, 'base64').toString('utf8')
  const resolver = JSON.stringify(new URL('../lib/orca.mjs', import.meta.url).href)
  assert.ok(program.includes(resolver))
  const relocated = program.replace(resolver, JSON.stringify('file:///C:/Synthetic/Programs/' + 'x'.repeat(resolver.length + 1536) + '/plugin/lib/orca.mjs'))
  const relocatedPayload = Buffer.from(relocated, 'utf8').toString('base64')
  assert.ok(relocatedPayload.length > payload.length)
  assert.ok(command.length + relocatedPayload.length - payload.length < 32767)
})

for (const initial of ['unknown', 'revoked']) test(`Dream stores private notes without commands when Tidy-up state is ${initial}`, async () => {
  const w = world({ dreamForgetCommands: initial === 'revoked' })
  const source = w.tools(), dream = w.tools()
  const fact = 'A synthetic stale fact.'
  writeFileSync(join(w.home, 'MEMORY.md'), fact + '\n')
  source.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Suggested a review.', forget: [fact] })
  const context = await dream.run_context({ job: 'dream' })
  assert.deepEqual(context.forget_suggestions, [fact])
  assert.equal(context.memory_removal_mode, initial === 'unknown' ? 'notes' : 'commands')
  if (initial === 'revoked') updateState(w.home, s => ({ ...s, dreamForgetCommands: false }), w.env)
  const report = dream.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed the suggestion.', forget: [fact] })
  assert.deepEqual(report.forget, [])
  assert.equal(report.forget_shell, undefined)
  const text = readFileSync(join(w.home, report.report), 'utf8')
  assert.match(text, /MEMORY.md review notes/)
  assert.ok(text.includes(JSON.stringify(fact)))
  assert.doesNotMatch(text, /bot memory forget|Command \(/)
  assert.deepEqual(readState(w.home, w.env).forgetSuggestions, [])
  assert.equal(readFileSync(join(w.home, 'MEMORY.md'), 'utf8'), fact + '\n')
  assert.deepEqual(Object.keys(readState(w.home, w.env).inbox || {}), [])
})


for (const change of ['managed bots', 'forget bots', 'malformed list', 'unreadable file']) {
  test(`Dream rechecks the saved profile at report time after a change to ${change}`, async () => {
    const w = world({ dreamForgetCommands: true }), dream = w.tools()
    const file = saveFixtureSettings(w)
    assert.equal((await dream.run_context({ job: 'dream' })).memory_removal_mode, 'commands')
    const changed = {
      'managed bots': { bots: '', dreamForgetBots: w.bot },
      'forget bots': { bots: w.bot, dreamForgetBots: '' },
      'malformed list': { bots: w.bot, dreamForgetBots: [w.bot] },
    }
    if (change === 'unreadable file') writeFileSync(file, '{')
    else saveFixtureSettings(w, changed[change])
    assert.equal(readState(w.home, w.env).dreamForgetCommands, true, 'worker has not applied the change')
    const result = dream.run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Reviewed a fixture.', forget: ['A synthetic stale fact.'] })
    assert.deepEqual(result.forget, [])
    const text = readFileSync(join(w.home, result.report), 'utf8')
    assert.match(text, /MEMORY.md review notes/)
    assert.doesNotMatch(text, /bot memory forget|Command \(/)
  })
}

test('Dream resolves a renamed bot by its home ID and rejects the former name', () => {
  const w = fakeWorld()
  const consent = { dreamForgetCommands: true }
  saveFixtureSettings(w)
  assert.equal(dreamForgetEnabled(w.home, w.env, consent), true)
  const metadata = join(w.home, 'bot.json')
  writeFileSync(metadata, JSON.stringify({ id: BOT_ID, name: 'Renamed bot' }))
  assert.equal(dreamForgetEnabled(w.home, w.env, consent), false)
  saveFixtureSettings(w, { bots: 'Renamed bot', dreamForgetBots: 'Renamed bot' })
  assert.equal(dreamForgetEnabled(w.home, w.env, consent), true)
  saveFixtureSettings(w, { bots: 'Renamed bot', dreamForgetBots: ['Renamed bot'] })
  assert.equal(dreamForgetEnabled(w.home, w.env, consent), false)
})
