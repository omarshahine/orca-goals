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

test('owner controls require a bound answer and enrollment preserves opt-in', async () => {
 const { allTools } = await import('../lib/tools/index.mjs')
 const { fakeOrca, fakeSession, BOT_ID } = await import('./helpers.mjs')
 const { plan } = await import('../lib/enroll.mjs')
 const { fileURLToPath } = await import('node:url')
 const { readState } = await import('../lib/state.mjs')
 const w = fakeWorld(); const chat = fakeSession(w); const orca = fakeOrca()
 const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
 const preview = () => plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
 assert.ok(!(await preview()).steps.some(s => s.job === 'memory-upkeep' && s.args))
 tools.memory_update({ claims: [claim()] })
 const request = await tools.memory_control({ item: 7, operation: 'exclude', id: 'tea' })
 assert.equal(request.needs_approval, true)
 assert.equal(tools.memory_search({}).claims.length, 1)
 orca.comment(7, request.phrase, { at: new Date(now.getTime() + 1000).toISOString() })
 await tools.memory_control({ item: 7, operation: 'exclude', id: 'tea' })
 assert.equal(tools.memory_search({}).claims.length, 0)
 const enable = await tools.memory_control({ item: 7, operation: 'enable' })
 const ask = orca.comment(7, enable.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(now.getTime() + 1000).toISOString() })
 ask.data.ask = { context: enable.context, questions: [{ prompt: enable.question, options: enable.options.map(label => ({ label })) }] }
 const answer = orca.comment(7, 'Approve', { at: new Date(now.getTime() + 2000).toISOString() }); answer.data.answers = ask.id
 await tools.memory_control({ item: 7, operation: 'enable' })
 assert.equal(readState(w.home, w.env).memoryUpkeep.enabled, true)
 assert.equal(orca.state.automations.filter(a => a.name === 'orca-goals: memory-upkeep').length, 1)
 assert.match(orca.state.automations.find(a => a.name === 'orca-goals: memory-upkeep').rrule, /FREQ=HOURLY/)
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
 writeState(w.home, { ...emptyState(), memoryUpkeep: { enabled: true } }, w.env)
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
