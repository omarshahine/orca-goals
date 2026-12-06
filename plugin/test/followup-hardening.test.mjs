import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, fakeSession, withApproval } from './helpers.mjs'
import { collectFromOrca, transcriptIds, readSession } from '../lib/digest.mjs'
import { archiveSources, writeCoverageDigest, consumeCoverageChunk, finishCoverage, compactConsumedDigest } from '../lib/coverage.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { artifactSnapshot } from '../lib/health.mjs'
import { legacyUpkeep } from '../scripts/legacy-upkeep.mjs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { reflectionHash } from '../lib/reflection.mjs'
import { changeTopics } from '../lib/topics.mjs'

test('an early deadline timer permanently stops its lane while its read is still running', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  const orca = { agentRead: () => { reads++; return new Promise(() => {}) } }
  const chats = [1, 2, 3].map(n => ({ id: `chat-000${n}`, lastActivityAt: n }))
  const pending = collectFromOrca(orca, 'one-bot', 0, { chats, deadline: 10, clock: () => 0, concurrency: 1 })
  assert.equal(reads, 1)
  t.mock.timers.tick(10)
  const result = await pending
  assert.equal(reads, 1)
  assert.equal(result.deferred, 3)
  assert.equal(result.unreadFrom, 1)
  assert.equal(result.readCount, 0)
})

test('capacity-discarded sources invalidate collection acknowledgements', () => {
  const w = fakeWorld()
  const sessions = [{ id: 'chat-0001', lastActivityAt: 100, messages: [{ at: 100, role: 'user', text: 'A source that cannot fit.' }] }]
  sessions.collected = [{ chat: 'chat-0001', activity: 100 }]
  archiveSources(w.home, sessions, w.env, 'dream', { now: 100, limits: { maxSources: 0, maxBytes: 0, maxBatches: 16, maxCollections: 4096, keepMs: 1000 } })
  const coverage = readState(w.home, w.env).coverage
  assert.equal(coverage.collections.dream['chat-0001'], undefined)
  assert.equal(coverage.retention.evictedMessages, 1)
})

test('recovery inventories transcript names without parsing their content', t => {
  const w = fakeWorld(); const dir = claudeProjectDir(w.home, w.env)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'chat-0001.jsonl'), 'not JSON\n'.repeat(100000))
  const before=performance.now(); readSession(join(dir,'chat-0001.jsonl'),0)
  const parsed=performance.now()-before;const start=performance.now()
  assert.deepEqual(transcriptIds(w.home, w.env), ['chat-0001'])
  t.diagnostic(`Synthetic 900,000-byte transcript: full parse ${parsed.toFixed(2)} ms; filename inventory ${(performance.now()-start).toFixed(2)} ms (no timing threshold).`)
})

test('memory compacts below the trigger and later small updates avoid another archival pass', () => {
  const w = fakeWorld(); const now = new Date('2026-12-05T12:00:00')
  const fact = n => ({ id: `fact-${n}`, bank: 'world', scope: 'fixture', text: `Cited observation ${n}.`, date: '2026-12-04', source: '[chat:fixture 2026-12-04]', speaker: 'unknown', kind: 'observation', supersedes: [], contradicts: [] })
  const claims = Object.fromEntries(Array.from({ length: 1900 }, (_, n) => { const c = fact(n); return [c.id, c] }))
  updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims, exclusions: {}, excludedTexts: {} } }), w.env)
  updateMemory(w.home, { claims: [fact(1900)] }, w.env, now)
  const compacted = readState(w.home, w.env).memoryBank
  assert.equal(Object.keys(compacted.claims).length, 1700)
  const archives = compacted.archiveRecent
  updateMemory(w.home, { claims: [fact(1901)] }, w.env, now)
  assert.deepEqual(readState(w.home, w.env).memoryBank.archiveRecent, archives)
})

test('archived relationship choices leave live claims eligible for pins', () => {
  const w=fakeWorld();const now=new Date('2026-12-05T12:00:00')
  const fact=(id,date='2026-12-04')=>({id,bank:'world',scope:'fixture',text:`Observation ${id}.`,date,source:`[chat:fixture ${date}]`,speaker:'unknown',kind:'observation',supersedes:[],contradicts:[]})
  const claims=Object.fromEntries(Array.from({length:1901},(_,i)=>{const c=fact(`filler-${i}`);return[c.id,c]}))
  const live=fact('live','2020-01-01');claims.live=live
  const archived_claims={};mkdirSync(join(w.home,'mind/memory/archive/claims'),{recursive:true})
  for(const id of ['archived-a','archived-b']) {
    const c=fact(id);const hash=reflectionHash(JSON.stringify(c));const path=`mind/memory/archive/claims/${id}-${hash}.json`
    writeFileSync(join(w.home,path),JSON.stringify({claim:c}));archived_claims[id]={path,hash}
  }
  updateState(w.home,s=>({...s,memoryBank:{schema:1,revision:1,claims,exclusions:{}},relationships:{schema:1,revision:1,entities:{person:{id:'person',claim_ids:['archived-a','archived-b','live'],archived_claims}}}}),w.env)
  updateMemory(w.home,{claims:[]},w.env,now)
  assert.ok(readState(w.home,w.env).memoryBank.claims.live)
})

test('relationship snapshots ignore unrelated memory-only changes', () => {
  const w = fakeWorld(); const before = artifactSnapshot(w.home, 'relationships', w.env)
  updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims: {} } }), w.env)
  assert.deepEqual(artifactSnapshot(w.home, 'relationships', w.env), before)
})

test('unenrolled bots can disable relationship upkeep with the existing owner approval', async () => {
  const w = fakeWorld(); const chat = fakeSession(w); const orca = fakeOrca(); const now = new Date('2026-12-05T12:00:00')
  const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name,t.handler]))
  await assert.rejects(tools.relationship_control({ item: 7, operation: 'enable' }), /not enrolled/)
  await withApproval(() => tools.relationship_control({ item: 7, operation: 'disable' }), orca, 7, new Date(now.getTime() + 1000).toISOString())
  assert.equal(readState(w.home,w.env).relationshipUpkeep.enabled,false)
  assert.equal(orca.state.automations.length,0)
})

test('empty Study stays stable with an injected precheck clock and preserves owner adoption', async () => {
  const w = fakeWorld(); const orca = fakeOrca()
  mkdirSync(join(w.home,'mind'),{recursive:true});writeFileSync(join(w.home,'mind/VERSION'),'1\n')
  changeTopics(w.home,[],w.env,new Date('2001-01-02T12:00:00'))
  const opts={...w,orca,job:'study',now:new Date('2001-01-02T12:00:00')}
  await runPrecheck(opts)
  const path=join(w.home,'goals/STUDYING.md');const first=readFileSync(path,'utf8')
  await runPrecheck({...opts,now:new Date('2001-01-03T12:00:00')})
  assert.equal(readFileSync(path,'utf8'),first)
  writeFileSync(path,'# Owner adopted this file\n')
  await runPrecheck(opts)
  assert.equal(readFileSync(path,'utf8'),'# Owner adopted this file\n')
})

test('real multi-job collection retains compact provenance after independent consumption', async t => {
  const w = fakeWorld(); const now = new Date('2026-12-05T12:00:00')
  const text = 'Synthetic owner source text. '.repeat(2200)
  const sessions = await collectFromOrca({ agentRead: async () => ({ entries: [{ kind: 'message', role: 'user', text }] }) }, 'one-bot', 0, { chats: [{ id: 'chat-0001', lastActivityAt: now.getTime() }], fullText: true })
  const jobs = ['dream', 'study', 'memory-upkeep', 'relationships']
  let before = 0, after = 0
  for (const job of jobs) {
    const d = writeCoverageDigest(w.home, job, 0, { sessions, env: w.env, now, name: job })
    const path = join(w.home, d.rel)
    before += Buffer.byteLength(readFileSync(path, 'utf8'))
    const batch = readState(w.home, w.env).coverage.batches[d.coverage]
    assert.equal(compactConsumedDigest(w.home, job, batch.id, w.env), false)
    for (const c of batch.chunks) consumeCoverageChunk(w.home, job, batch.id, c.id, w.env)
    finishCoverage(w.home, job, batch.id, w.env)
    const index = readFileSync(path, 'utf8')
    after += Buffer.byteLength(index)
    assert.match(index, /Source JSON/)
    assert.ok(!index.includes(text))
    for (const match of index.matchAll(/\(\.\.\/coverage\/sources\/([a-f0-9]{64})\.json\)/g)) assert.equal(JSON.parse(readFileSync(join(w.home, 'mind/coverage/sources', `${match[1]}.json`), 'utf8')).text, text)
  }
  assert.ok(after < before / 5, `${before} bytes before, ${after} bytes after`)
  t.diagnostic(`Four collected job digests: ${before} bytes before, ${after} bytes after committed consumption.`)
  assert.equal(new Set(Object.values(readState(w.home, w.env).coverage.sources).map(s => s.archive)).size, 1)
})

test('digest compaction preserves an owner edit and independent unconsumed job receipts', () => {
  const w = fakeWorld(); const now = new Date('2026-12-05T12:00:00')
  const sessions = [{ id: 'chat-0001', lastActivityAt: now.getTime(), messages: [{ role: 'user', text: 'Cited input. '.repeat(3000) }] }]
  const first = writeCoverageDigest(w.home, 'dream', 0, { sessions, now, env: w.env, name: 'dream' })
  const second = writeCoverageDigest(w.home, 'study', 0, { sessions, now, env: w.env, name: 'study' })
  const owner = '# Owner edits remain\n'; writeFileSync(join(w.home, first.rel), owner)
  for (const c of readState(w.home, w.env).coverage.batches[first.coverage].chunks) consumeCoverageChunk(w.home, 'dream', first.coverage, c.id, w.env)
  finishCoverage(w.home, 'dream', first.coverage, w.env)
  assert.equal(readFileSync(join(w.home, first.rel), 'utf8'), owner)
  assert.ok(!readState(w.home, w.env).coverage.batches[second.coverage].finished)
  assert.equal(finishCoverage(w.home, 'study', second.coverage, w.env).complete, false)
})

test('legacy cleanup only archives explicitly reviewed unchanged hourly reports', () => {
  const w = fakeWorld(); mkdirSync(join(w.home, 'mind/reports'), { recursive: true })
  const rel = 'mind/reports/2026-12-01-memory-upkeep.md'
  writeFileSync(join(w.home, rel), '# Legacy report\n')
  writeFileSync(join(w.home, 'mind/reports/2026-12-01-dream.md'), '# Other job\n')
  const reviewed = legacyUpkeep(w.home, null, w.env)
  assert.equal(reviewed.length, 1)
  writeFileSync(join(w.home, rel), '# Later owner edit\n')
  assert.throws(() => legacyUpkeep(w.home, reviewed, w.env), /changed/)
  const selected = legacyUpkeep(w.home, null, w.env)
  const moved = legacyUpkeep(w.home, selected, w.env)
  assert.equal(readFileSync(join(w.home, moved[0].archived), 'utf8'), '# Later owner edit\n')
  assert.equal(legacyUpkeep(w.home, null, w.env).length, 0)
})
