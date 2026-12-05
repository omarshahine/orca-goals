import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { updateMemory, searchMemory, explainMemory, publishMemory } from '../lib/memory.mjs'
const now = new Date('2026-12-05T12:00:00Z')
const claim = (id = 'tea', extra = {}) => ({ id, bank: 'world', text: 'Tea is preferred.', scope: 'chat:fixture', source: '[chat:fixture 2026-12-04]', date: '2026-12-04', speaker: 'unknown', kind: 'observation', ...extra })
test('memory deltas survive restart, retain omitted claims and reject stale writers', () => {
 const w = fakeWorld(); const before = ['MEMORY.md', 'SOUL.md', 'AGENTS.md', 'CLAUDE.md', 'skills/example/SKILL.md'].map(p => readFileSync(join(w.home, p), 'utf8'))
 assert.equal(updateMemory(w.home, { claims: [claim()], expected_revision: 0 }, w.env, now).revision, 1)
 assert.equal(updateMemory(w.home, { claims: [claim()], expected_revision: 1 }, w.env, now).revision, 1)
 updateMemory(w.home, { claims: [claim('coffee', { text: 'Coffee is available.' })], expected_revision: 1 }, w.env, now)
 assert.throws(() => updateMemory(w.home, { claims: [], expected_revision: 1 }, w.env, now), /stale/)
 assert.equal(searchMemory(w.home, {}, w.env, now).claims.length, 2)
 assert.deepEqual(['MEMORY.md', 'SOUL.md', 'AGENTS.md', 'CLAUDE.md', 'skills/example/SKILL.md'].map(p => readFileSync(join(w.home, p), 'utf8')), before)
})
test('scope-aware supersession and expiry preserve explainable history', () => {
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 assert.throws(() => updateMemory(w.home, { claims: [claim('new', { scope: 'other', supersedes: ['tea'] })] }, w.env, now), /scope/)
 updateMemory(w.home, { claims: [claim('new', { text: 'Coffee is preferred.', supersedes: ['tea'], valid_until: '2026-12-06' })] }, w.env, now)
 assert.equal(searchMemory(w.home, {}, w.env, now).claims.length, 1)
 assert.equal(searchMemory(w.home, {}, w.env, new Date('2026-12-07T12:00:00Z')).claims.length, 0)
 assert.equal(explainMemory(w.home, 'tea', w.env, now).claim.supersededBy, 'new')
})
test('conflicting claims remain uncertain and role envelopes never authenticate speakers', () => {
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim('one', { role: 'user', speaker: 'unknown', contradicts: [] }), claim('two', { text: 'Tea is disliked.', contradicts: ['one'] })] }, w.env, now)
 const found = searchMemory(w.home, {}, w.env, now).claims
 assert.equal(found.length, 2); assert.ok(found.every(c => c.uncertain)); assert.equal(found[0].speaker, 'unknown')
 assert.throws(() => updateMemory(w.home, { claims: [claim('owner', { kind: 'correction', speaker: 'owner' })] }, w.env, now), /owner approval/)
})
test('authenticated exclusion hides projections and retrieval and blocks resurrection', () => {
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 updateMemory(w.home, { exclude: 'tea' }, w.env, now, { item: 7, event: 'owner-event' })
 assert.equal(searchMemory(w.home, {}, w.env, now).claims.length, 0)
 assert.throws(() => updateMemory(w.home, { claims: [claim('new-id')] }, w.env, now), /excluded/)
 assert.doesNotMatch(readFileSync(join(w.home, 'mind/memory/world.md'), 'utf8'), /Tea is preferred/)
 assert.equal(explainMemory(w.home, 'tea', w.env, now).excluded, true)
})
test('owner-modified bank projections are preserved with separate proposed output', () => {
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 writeFileSync(join(w.home, 'mind/memory/world.md'), 'Owner edited this file.\n')
 const result = updateMemory(w.home, { claims: [claim('coffee', { text: 'Coffee is available.' })] }, w.env, now)
 assert.equal(readFileSync(join(w.home, 'mind/memory/world.md'), 'utf8'), 'Owner edited this file.\n')
 assert.ok(result.conflicts.includes('world'))
 assert.match(readFileSync(join(w.home, 'mind/memory/proposed/world.md'), 'utf8'), /Coffee/)
 publishMemory(w.home, w.env, now)
 assert.equal(searchMemory(w.home, {}, w.env, now).claims.length, 2)
})

test('owner controls require a bound answer and enrollment honors the per-bot off switch', async () => {
 const { allTools } = await import('../lib/tools/index.mjs')
 const { fakeOrca, fakeSession, BOT_ID } = await import('./helpers.mjs')
 const { plan } = await import('../lib/enroll.mjs')
 const { fileURLToPath } = await import('node:url')
 const { readState, updateState } = await import('../lib/state.mjs')
 const w = fakeWorld(); const chat = fakeSession(w); const orca = fakeOrca()
 const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
 const preview = () => plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
 assert.ok((await preview()).steps.some(s => s.job === 'memory-upkeep' && s.args))
 tools.memory_update({ claims: [claim()] })
 const request = await tools.memory_control({ item: 7, operation: 'exclude', id: 'tea' })
 assert.equal(request.needs_approval, true)
 assert.equal(tools.memory_search({}).claims.length, 1)
 orca.comment(7, request.phrase, { at: new Date(now.getTime() + 1000).toISOString() })
 await tools.memory_control({ item: 7, operation: 'exclude', id: 'tea' })
 assert.equal(tools.memory_search({}).claims.length, 0)
 updateState(w.home, s => ({ ...s, memoryUpkeep: { enabled: false }, jobSettings: { dream: { agent: 'claude', model: 'fixture-model', effort: 'high' } } }), w.env)
 const enable = await tools.memory_control({ item: 7, operation: 'enable' })
 const ask = orca.comment(7, enable.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(now.getTime() + 1000).toISOString() })
 ask.data.ask = { context: enable.context, questions: [{ prompt: enable.question, options: enable.options.map(label => ({ label })) }] }
 const answer = orca.comment(7, 'Approve', { at: new Date(now.getTime() + 2000).toISOString() }); answer.data.answers = ask.id
 await tools.memory_control({ item: 7, operation: 'enable' })
 assert.equal(readState(w.home, w.env).memoryUpkeep.enabled, true)
 assert.equal((await tools.memory_control({ item: 7, operation: 'enable' })).enabled, true)
 assert.equal(orca.state.automations.find(a => a.name === 'orca-goals: memory-upkeep').model, 'fixture-model')
 assert.equal(orca.state.automations.filter(a => a.name === 'orca-goals: memory-upkeep').length, 1)
 assert.match(orca.state.automations.find(a => a.name === 'orca-goals: memory-upkeep').rrule, /FREQ=HOURLY/)
 const disable = await tools.memory_control({ item: 7, operation: 'disable' })
 orca.comment(7, disable.phrase, { at: new Date(now.getTime() + 3000).toISOString() })
 await tools.memory_control({ item: 7, operation: 'disable' })
 assert.equal(readState(w.home, w.env).memoryUpkeep.enabled, false)
 assert.equal(orca.state.automations.filter(a => a.name === 'orca-goals: memory-upkeep').length, 0)
 assert.ok(!(await preview()).steps.some(s => s.job === 'memory-upkeep' && s.args))
})

test('hourly signals consolidate once and unchanged input skips using independent receipts', async () => {
 const { runPrecheck } = await import('../lib/precheck.mjs')
 const { allTools } = await import('../lib/tools/index.mjs')
 const { fakeOrca } = await import('./helpers.mjs')
 const { writeState, emptyState } = await import('../lib/state.mjs')
 const { claudeProjectDir } = await import('../lib/paths.mjs')
 const { mkdirSync } = await import('node:fs')
 const w = fakeWorld(); const orca = fakeOrca({ chats: [{ id: 'fixture-chat', title: 'Home', lastActivityAt: now.getTime() - 1000 }] })
 const opts = { ...w, orca, job: 'memory-upkeep', now }
 assert.equal((await runPrecheck(opts)).run, false)
 const { mkdirSync: mkdir } = await import('node:fs')
 mkdir(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'legacy-runtime')
 writeState(w.home, { ...emptyState() }, w.env)
 const dir = claudeProjectDir(w.home, w.env); mkdirSync(dir, { recursive: true })
 writeFileSync(join(dir, 'fixture-chat.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date(now.getTime() - 1000).toISOString(), message: { role: 'user', content: 'Please remember the synthetic preference.' } }) + '\n')
 const first = await runPrecheck(opts); assert.equal(first.run, true)
 const tools = Object.fromEntries(allTools({ ...w, orca, clock: () => now }).map(t => [t.name, t.handler]))
 const batch = tools.digest_read({ job: 'memory-upkeep' })
 for (const chunk of batch.chunks) { tools.digest_read({ job: 'memory-upkeep', batch: batch.id, chunk: chunk.id }); tools.digest_consume({ job: 'memory-upkeep', batch: batch.id, chunk: chunk.id }) }
 await tools.run_report({ job: 'memory-upkeep', status: 'ok', no_change: true, summary: 'Reviewed source evidence.', coverage_batch: batch.id })
 assert.equal((await runPrecheck({ ...opts, now: new Date(now.getTime() + 3600000) })).run, false)
})

test('concurrent writers and restart produce one claim revision', async () => {
 const { spawn } = await import('node:child_process')
 const w = fakeWorld()
 const module = new URL('../lib/memory.mjs', import.meta.url).href
 const code = `import { updateMemory } from ${JSON.stringify(module)}; try { updateMemory(process.argv[1], { claims: [${JSON.stringify(claim())}], expected_revision: 0 }, JSON.parse(process.argv[2]), new Date('2026-12-05T12:00:00Z')); } catch(e) { if (/stale/.test(e.message)) process.exitCode=2; else throw e; }`
 const run = () => new Promise((resolve, reject) => { const child = spawn(process.execPath, ['--input-type=module', '-e', code, w.home, JSON.stringify(w.env)], { stdio: ['ignore', 'ignore', 'pipe'] }); let stderr = ''; child.stderr.on('data', b => { stderr += b }); child.on('error', reject); child.on('close', exit => { if (![0, 2].includes(exit)) reject(new Error(stderr)); else resolve(exit) }) })
 assert.deepEqual((await Promise.all([run(), run()])).sort(), [0, 2])
 assert.equal(searchMemory(w.home, {}, w.env, now).revision, 1)
 assert.equal(updateMemory(w.home, { claims: [claim()], expected_revision: 1 }, w.env, now).revision, 1)
})

test('native upkeep discovery is honest and never calls a memory mutation', async () => {
 const { discoverNativeMemory } = await import('../lib/memory.mjs')
 const result = await discoverNativeMemory({ commandSchema: async () => ({ commands: [{ command: 'bot memory forget' }] }), call: () => { throw new Error('must never mutate') } })
 assert.equal(result.status, 'unknown'); assert.equal(result.discovered, true)
 assert.deepEqual(result.commands, ['bot memory forget'])
})

test('an expired publication lease is recovered without changing claim revision', async () => {
 const { updateState } = await import('../lib/state.mjs')
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 updateState(w.home, s => ({ ...s, memoryPublishing: { token: 'crashed-publisher', until: 0 } }), w.env)
 assert.deepEqual(publishMemory(w.home, w.env, now).conflicts, [])
 assert.equal(searchMemory(w.home, {}, w.env, now).revision, 1)
})

test('an owner correction replaces only its cited scope and inference cannot undo it', async () => {
 const { allTools } = await import('../lib/tools/index.mjs')
 const { fakeOrca, fakeSession, BOT_ID } = await import('./helpers.mjs')
 const w = fakeWorld(); const chat = fakeSession(w); const orca = fakeOrca()
 const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 tools.memory_update({ claims: [claim(), claim('other', { scope: 'chat:another', text: 'Another scoped observation.' })] })
 const args = { operation: 'correct', id: 'tea', item: 7, claim: claim('corrected', { text: 'Coffee is preferred.', date: '2026-12-05', source: '[item:7]' }) }
 const first = await tools.memory_control(args)
 const ask = orca.comment(7, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(now.getTime() + 1000).toISOString() })
 ask.data.ask = { context: first.context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
 const answer = orca.comment(7, 'Approve', { at: new Date(now.getTime() + 2000).toISOString() }); answer.data.answers = ask.id
 await tools.memory_control(args)
 assert.equal(tools.memory_get({ id: 'tea' }).claim, null)
 assert.equal(tools.memory_get({ id: 'corrected' }).claim.kind, 'correction')
 assert.equal(tools.memory_search({}).claims.length, 2)
 assert.throws(() => tools.memory_update({ claims: [claim('infer', { text: 'Tea again.', supersedes: ['corrected'] })] }), /owner approval/)
})

test('runtime upgrade adds default upkeep once, preserves custom cadence, pause and explicit off', async () => {
 const { reconcileMemoryUpkeep } = await import('../lib/enroll.mjs')
 const { fakeOrca, BOT_ID } = await import('./helpers.mjs')
 const { updateState } = await import('../lib/state.mjs')
 const { mkdirSync } = await import('node:fs')
 for (const profile of ['legacy', 'paused', 'off', 'custom']) {
  const w = fakeWorld(); mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'legacy-runtime')
  updateState(w.home, s => ({ ...s, nodePath: process.execPath, paused: profile === 'paused', ...(profile === 'off' ? { memoryUpkeep: { enabled: false } } : {}) }), w.env)
  const custom = { id: 'custom-upkeep', name: 'orca-goals: memory-upkeep', bot: { botId: BOT_ID }, rrule: 'FREQ=HOURLY;BYMINUTE=42', enabled: false }
  const orca = fakeOrca({ automations: profile === 'custom' ? [custom] : [] })
  await reconcileMemoryUpkeep({ ...w, orca }); await reconcileMemoryUpkeep({ ...w, orca })
  assert.equal(orca.state.automations.length, profile === 'off' ? 0 : 1)
  if (profile === 'off') {
   const { runPrecheck } = await import('../lib/precheck.mjs')
   assert.match((await runPrecheck({ ...w, orca, job: 'memory-upkeep', now, force: true })).reason, /switched off/)
  }
  if (profile === 'paused') assert.equal(orca.state.automations[0].enabled, false)
  if (profile === 'custom') assert.deepEqual(orca.state.automations[0], custom)
 }
})

test('inference cannot resurrect corrected-away text or weaken an owner correction', () => {
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 updateMemory(w.home, { claims: [claim('fix', { text: 'Coffee is preferred.', kind: 'correction', speaker: 'owner', supersedes: ['tea'] })] }, w.env, now, { item: 7, event: 'owner-event' })
 for (const incoming of [claim('tea', { date: '2026-12-05', source: '[item:8]' }), claim('alias'), claim('attack', { text: 'Tea again.', contradicts: ['fix'] })]) assert.throws(() => updateMemory(w.home, { claims: [incoming] }, w.env, now), /correction|superseded/)
 const found = searchMemory(w.home, {}, w.env, now).claims
 assert.deepEqual(found.map(c => c.id), ['fix']); assert.ok(!found[0].uncertain)
})

test('exclusion blocks the same canonical text across banks, scopes and aliases', () => {
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 updateMemory(w.home, { exclude: 'tea' }, w.env, now, { item: 7, event: 'owner-event' })
 for (const extra of [{ scope: 'chat:other' }, { bank: 'opinions' }, { text: '  TEA   is preferred... ' }]) assert.throws(() => updateMemory(w.home, { claims: [claim('alias', extra)] }, w.env, now), /excluded/)
})

test('publication recovers a written intent even after the bank revision advances', async () => {
 const { updateState, readState } = await import('../lib/state.mjs')
 const { reflectionHash } = await import('../lib/reflection.mjs')
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 const path = join(w.home, 'mind/memory/world.md'); const before = readFileSync(path, 'utf8'); const written = before + '\nInterrupted generated publication.\n'
 updateState(w.home, s => ({ ...s, memoryViews: { ...s.memoryViews, world: { ...s.memoryViews.world, intent: { before: reflectionHash(before), after: reflectionHash(written), body: written, revision: s.memoryBank.revision } } } }), w.env)
 writeFileSync(path, written)
 updateState(w.home, s => ({ ...s, memoryBank: { ...s.memoryBank, revision: s.memoryBank.revision + 1 } }), w.env)
 assert.deepEqual(publishMemory(w.home, w.env, now).conflicts, [])
 assert.doesNotMatch(readFileSync(path, 'utf8'), /Interrupted generated publication/)
 assert.equal(readState(w.home, w.env).memoryViews.world.intent, null)
})

test('one-bank ledger update completes an upkeep report without no_change', async () => {
 const { recordPrecheck, artifactSnapshot } = await import('../lib/health.mjs')
 const { allTools } = await import('../lib/tools/index.mjs')
 const w = fakeWorld(); updateMemory(w.home, { claims: [] }, w.env, now)
 recordPrecheck(w.home, 'memory-upkeep', null, { started: now.getTime(), status: 'awaiting_report', artifacts: artifactSnapshot(w.home, 'memory-upkeep') }, w.env)
 const tools = Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
 tools.memory_update({ claims: [claim()] })
 writeFileSync(join(w.home, 'mind/memory/experience.md'), 'Unchanged protected local view.\n')
 recordPrecheck(w.home, 'memory-upkeep', null, { started: now.getTime(), status: 'awaiting_report', artifacts: artifactSnapshot(w.home, 'memory-upkeep') }, w.env)
 tools.memory_update({ claims: [claim('two', { text: 'Another world fact.' })] })
 const result = await tools.run_report({ job: 'memory-upkeep', status: 'ok', summary: 'Updated one bank.' })
 assert.ok(result)
 const { readState } = await import('../lib/state.mjs')
 assert.equal(readState(w.home, w.env).health['memory-upkeep'].status, 'ok')
})

test('a failed projection refresh reports health without breaking a quiet precheck', async () => {
 const { runPrecheck } = await import('../lib/precheck.mjs')
 const { jobHealth } = await import('../lib/health.mjs')
 const { fakeOrca } = await import('./helpers.mjs')
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 writeFileSync(join(w.home, 'mind/VERSION'), 'fixture-runtime')
 writeFileSync(join(w.home, 'mind/memory/world.md'), 'Locally edited view.\n')
 writeFileSync(join(w.home, 'mind/memory/proposed'), 'Blocks a proposal directory.\n')
 const result = await runPrecheck({ ...w, orca: fakeOrca(), job: 'memory-upkeep', now })
 assert.equal(result.run, false)
 const health = jobHealth(w.home, 'memory-upkeep', null, w.env, now.getTime())
 assert.equal(health.status, 'source_failure'); assert.match(health.reason, /Memory view refresh failed/)
})

test('a projection failure after commit returns the durable revision and a warning', async () => {
 const { readState } = await import('../lib/state.mjs')
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 writeFileSync(join(w.home, 'mind/memory/world.md'), 'Locally edited view.\n')
 writeFileSync(join(w.home, 'mind/memory/proposed'), 'Blocks candidate writes.\n')
 const result = updateMemory(w.home, { claims: [claim('two', { text: 'Another fact.' })], expected_revision: 1 }, w.env, now)
 assert.equal(result.revision, 2); assert.match(result.warning, /publication|refresh/i)
 assert.equal(readState(w.home, w.env).memoryBank.revision, 2)
 assert.match(readState(w.home, w.env).memoryPublicationError, /refresh failed/)
})

test('manual reconciliation preserves a custom upkeep cadence', async () => {
 const { plan, apply } = await import('../lib/enroll.mjs')
 const { fakeOrca } = await import('./helpers.mjs')
 const { fileURLToPath } = await import('node:url')
 const w = fakeWorld(); const orca = fakeOrca(); const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
 const reconcile = async () => apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { orca, pluginRoot, env: w.env })
 await reconcile()
 orca.state.automations.find(a => a.name === 'orca-goals: memory-upkeep').rrule = 'FREQ=HOURLY;BYMINUTE=42'
 await reconcile()
 assert.equal(orca.state.automations.find(a => a.name === 'orca-goals: memory-upkeep').rrule, 'FREQ=HOURLY;BYMINUTE=42')
})

test('tool reconciliation uses saved plugin agentModels instead of a stale applied launch', async () => {
 const { plan, apply } = await import('../lib/enroll.mjs')
 const { fakeOrca, BOT_ID } = await import('./helpers.mjs')
 const { fileURLToPath } = await import('node:url')
 const { updateState } = await import('../lib/state.mjs')
 const { allTools } = await import('../lib/tools/index.mjs')
 const w = fakeWorld(); const orca = fakeOrca(); const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
 writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
 const p = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath, settings: { agentModels: 'codex=fixture-codex:high' } })
 await apply(p, { orca, pluginRoot, env: w.env })
 orca.state.automations = orca.state.automations.filter(a => a.name !== 'orca-goals: memory-upkeep')
 updateState(w.home, s => ({ ...s, memoryUpkeep: { enabled: true }, jobSettings: { ...s.jobSettings, 'memory-upkeep': { agent: 'codex', model: 'stale-model', effort: 'low' } } }), w.env)
 const tools = Object.fromEntries(allTools({ ...w, orca }).map(t => [t.name, t.handler]))
 assert.equal((await tools.memory_control({ operation: 'enable', item: 7 })).enabled, true)
 const created = orca.state.automations.find(a => a.name === 'orca-goals: memory-upkeep')
 assert.equal(created.model, 'fixture-codex'); assert.equal(created.effort, 'high')
})

for (const operation of ['correct', 'exclude']) test(`${operation} approval survives unrelated upkeep writes but rejects a changed target`, async () => {
 const { allTools } = await import('../lib/tools/index.mjs')
 const { fakeOrca, fakeSession, BOT_ID } = await import('./helpers.mjs')
 for (const targetChanges of [false, true]) {
  const w = fakeWorld(); const chat = fakeSession(w); const orca = fakeOrca()
  const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
  tools.memory_update({ claims: [claim()] })
  const args = { operation, id: 'tea', item: 7, ...(operation === 'correct' ? { claim: claim('fixed', { text: 'Coffee is preferred.', date: '2026-12-05', source: '[item:7]' }) } : {}) }
  const first = await tools.memory_control(args)
  const ask = orca.comment(7, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(now.getTime() + 1000).toISOString() })
  ask.data.ask = { context: first.context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
  tools.memory_update({ claims: [targetChanges ? claim('tea', { text: 'Target changed while the ask waited.', date: '2026-12-05', source: '[item:8]' }) : claim('unrelated', { text: 'An unrelated upkeep fact.' })] })
  const answer = orca.comment(7, 'Approve', { at: new Date(now.getTime() + 2000).toISOString() }); answer.data.answers = ask.id
  const result = await tools.memory_control(args)
  if (targetChanges) {
   assert.equal(result.needs_approval, true); assert.notEqual(result.phrase, first.phrase)
   assert.match(result.context, /Target changed while the ask waited/)
   assert.equal(tools.memory_get({ id: 'tea' }).claim.text, 'Target changed while the ask waited.')
  } else {
   assert.equal(result.needs_approval, undefined)
   assert.equal(tools.memory_get({ id: 'tea' }).claim, null)
   if (operation === 'correct') assert.equal(tools.memory_get({ id: 'fixed' }).claim.text, 'Coffee is preferred.')
  }
 }
})

test('default enable and failed disable retries reconcile without new approvals and clear setup warnings', async () => {
 const { allTools } = await import('../lib/tools/index.mjs')
 const { fakeOrca, fakeSession } = await import('./helpers.mjs')
 const { updateState, readState } = await import('../lib/state.mjs')
 const w = fakeWorld(); const chat = fakeSession(w); const orca = fakeOrca()
 const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 updateState(w.home, s => ({ ...s, memoryUpkeepError: 'Old setup error' }), w.env)
 assert.equal((await tools.memory_control({ operation: 'enable', item: 7 })).enabled, true)
 assert.equal(readState(w.home, w.env).memoryUpkeepError, null)
 const first = await tools.memory_control({ operation: 'disable', item: 7 })
 orca.comment(7, first.phrase, { at: new Date(now.getTime() + 1000).toISOString() })
 const call = orca.call; let fail = true
 orca.call = async args => { if (args[0] === 'automations' && args[1] === 'remove' && fail) { fail = false; throw new Error('Synthetic removal failure') } return call(args) }
 await assert.rejects(tools.memory_control({ operation: 'disable', item: 7 }), /Synthetic removal/)
 assert.equal(readState(w.home, w.env).memoryUpkeep.enabled, false)
 assert.equal((await tools.memory_control({ operation: 'disable', item: 7 })).enabled, false)
 assert.equal(orca.state.automations.length, 0)
})

test('upkeep creation honors its configured node path when no runtime node is recorded', async () => {
 const { allTools } = await import('../lib/tools/index.mjs')
 const { fakeOrca } = await import('./helpers.mjs')
 const { updateState } = await import('../lib/state.mjs')
 const { chmodSync } = await import('node:fs')
 const w = fakeWorld(); const orca = fakeOrca(); const nodePath = join(w.root, 'configured-node.exe')
 writeFileSync(nodePath, 'Synthetic executable fixture, never executed.\n'); chmodSync(nodePath, 0o755)
 updateState(w.home, s => ({ ...s, upkeepSettings: { nodePath } }), w.env)
 const tools = Object.fromEntries(allTools({ ...w, orca }).map(t => [t.name, t.handler]))
 assert.equal((await tools.memory_control({ operation: 'enable', item: 7 })).enabled, true)
 assert.ok(orca.state.automations[0].precheck.includes(nodePath))
})

test('a changed target is fenced atomically after an approval has already been obtained', () => {
 const w = fakeWorld(); updateMemory(w.home, { claims: [claim()] }, w.env, now)
 const token = explainMemory(w.home, 'tea', w.env, now).claimToken
 updateMemory(w.home, { claims: [claim('tea', { text: 'New target text.', date: '2026-12-05', source: '[item:8]' })] }, w.env, now)
 assert.throws(() => updateMemory(w.home, { exclude: 'tea', expected_claims: { tea: token } }, w.env, now, { item: 7, event: 'owner-event' }), /target memory claim changed/)
 assert.equal(searchMemory(w.home, {}, w.env, now).claims[0].text, 'New target text.')
})
