import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, fakeSession, BOT_ID } from './helpers.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { relationshipId, updateRelationships, readRelationships, publishRelationships } from '../lib/relationships.mjs'
const now = new Date('2026-12-05T12:00:00Z'); const owner = { item: 7, event: 'owner-event' }
const fact = (id, scope, text = `Observation ${id}.`) => ({ id, bank: 'world', scope, text, date: '2026-12-04', source: '[chat:fixture 2026-12-04]', speaker: 'unknown' })
function files(root) { if (!existsSync(root)) return []; return readdirSync(root, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(root, e.name)) : [join(root, e.name)]) }
function seed(w) {
 const claims = {}; const entities = {}
 for (let i = 0; i < 60; i++) {
  const ref = `slack:T1:U${i}`; const claim_ids = []
  for (let j = 0; j < 40; j++) { const c = fact(`claim-${i}-${j}`, ref); claims[c.id] = c; claim_ids.push(c.id) }
  const id = relationshipId('person', ref); entities[id] = { id, kind: 'person', ref, refs: [ref], label: 'Example person', aliases: [], claim_ids, members: [] }
 }
 updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims, exclusions: {} }, relationships: { schema: 1, revision: 1, entities } }), w.env)
 updateMemory(w.home, { claims: [] }, w.env, now)
}
test('exclude then update never copies excluded claims or history into archives or pages', () => {
 const w = fakeWorld(); const ref = 'slack:T1:U1'; const secret = 'Excluded observation must not be materialized again.'
 updateMemory(w.home, { claims: [fact('hidden', ref, secret), fact('history', ref, secret), fact('safe', ref)] }, w.env, now)
 updateRelationships(w.home, { entities: [{ kind: 'person', ref, label: 'Example person', claim_ids: ['hidden', 'history'] }] }, w.env, now)
 updateMemory(w.home, { claims: [{ ...fact('history', ref, 'Updated non-excluded observation.'), date: '2026-12-05', source: '[chat:fixture 2026-12-05]', valid_until: '2026-12-06' }] }, w.env, now)
 updateMemory(w.home, { exclude: 'hidden' }, w.env, now, owner)
 const later = new Date('2026-12-07T12:00:00Z')
 updateRelationships(w.home, { entities: [{ kind: 'person', ref, label: 'Example person', claim_ids: ['safe'] }] }, w.env, later)
 updateState(w.home, s => { for (let i = 0; i < 2000; i++) s.memoryBank.claims[`extra-${i}`] = fact(`extra-${i}`, 'chat:other'); return s }, w.env)
 updateMemory(w.home, { claims: [] }, w.env, later)
 publishRelationships(w.home, w.env, later)
 for (const path of files(join(w.home, 'mind')).filter(path => path.includes('/archive/') || /\/(relationships|memory)\/.*\.md$/.test(path))) assert.ok(!readFileSync(path, 'utf8').includes(secret), path)
})
test('plain memory writes cannot reuse archived relationship IDs, even with a new citation', () => {
 const w = fakeWorld(); seed(w)
 const entity = Object.values(readState(w.home, w.env).relationships.entities).find(e => Object.keys(e.archived_claims || {}).length)
 const id = Object.keys(entity.archived_claims)[0]
 for (const extra of [{}, { date: '2026-12-05', source: '[chat:new 2026-12-05]' }]) assert.throws(() => updateMemory(w.home, { claims: [{ ...fact(id, entity.ref, 'Different text.'), ...extra }] }, w.env, now), /archived.*ID/i)
 assert.equal(readState(w.home, w.env).memoryBank.claims[id], undefined)
})
test('an owner can exclude a missing archive by bound buttons and repair never restores it', async () => {
 const { allTools } = await import('../lib/tools/index.mjs')
 const w = fakeWorld(); seed(w); const state = readState(w.home, w.env)
 const entity = Object.values(state.relationships.entities).find(e => Object.keys(e.archived_claims || {}).length)
 const id = Object.keys(entity.archived_claims)[0]; const slot = entity.archived_claims[id]
 const saved = readFileSync(join(w.home, slot.path), 'utf8'); const text = JSON.parse(saved).claim.text
 unlinkSync(join(w.home, slot.path))
 const chat = fakeSession(w); const orca = fakeOrca()
 const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
 const args = { item: 7, operation: 'exclude', id }
 const request = await tools.memory_control(args)
 assert.equal(request.needs_approval, true); assert.match(request.context, /unavailable/i)
 const ask = orca.comment(7, request.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(now.getTime() + 1000).toISOString() })
 ask.data.ask = { context: request.context, questions: [{ prompt: request.question, options: request.options.map(label => ({ label })) }] }
 const answer = orca.comment(7, 'Approve', { at: new Date(now.getTime() + 2000).toISOString() }); answer.data.answers = ask.id
 await tools.memory_control(args)
 assert.equal(readState(w.home, w.env).memoryBank.excludedIds[id], true)
 writeFileSync(join(w.home, slot.path), saved)
 publishRelationships(w.home, w.env, now)
 assert.equal(tools.memory_explain({ id }).excluded, true)
 assert.ok(!readRelationships(w.home, { id: entity.id, section: 'evidence', limit: 100, max_bytes: 65536 }, w.env, now).records.some(c => c.id === id))
 assert.throws(() => tools.memory_update({ claims: [fact('new-id', entity.ref, text)] }), /excluded/)
})
test('setup failure reason takes priority over archive warnings without hiding failed reports', async () => {
 const { jobHealth } = await import('../lib/health.mjs'); const w = fakeWorld()
 updateState(w.home, s => ({ ...s, memoryUpkeepError: 'Synthetic setup failure', relationshipUpkeepError: 'Synthetic relationship setup failure', relationshipArchiveErrors: { missing: { id: 'missing', reason: 'missing' } } }), w.env)
 assert.match(jobHealth(w.home, 'memory-upkeep', null, w.env).reason, /setup failure/)
 assert.match(jobHealth(w.home, 'relationships', null, w.env).reason, /relationship setup failure/)
 updateState(w.home, s => ({ ...s, health: { 'memory-upkeep': { status: 'failed', reason: 'Actual run failure' } } }), w.env)
 assert.equal(jobHealth(w.home, 'memory-upkeep', null, w.env).status, 'failed')
})

test('a compacted default-ID fact can be observed again alongside unrelated input', () => {
 const w = fakeWorld(); const { id: omitted, ...original } = fact('unused', 'chat:fixture', 'A recurring observation.')
 updateMemory(w.home, { claims: [{ ...original, valid_until: '2026-12-04' }] }, w.env, now)
 const id = Object.keys(readState(w.home, w.env).memoryBank.claims)[0]
 updateState(w.home, s => { for (let i = 0; i < 1900; i++) s.memoryBank.claims[`filler-${i}`] = fact(`filler-${i}`, 'chat:other'); return s }, w.env)
 updateMemory(w.home, { claims: [] }, w.env, now)
 assert.equal(readState(w.home, w.env).memoryBank.claims[id], undefined)
 assert.ok(files(join(w.home, 'mind/memory/archive/claims')).some(path => path.includes(id)))
 updateMemory(w.home, { claims: [{ ...original, date: '2026-12-05', source: '[chat:fixture 2026-12-05]' }, fact('unrelated', 'chat:other')] }, w.env, now)
 const bank = readState(w.home, w.env).memoryBank
 assert.equal(bank.claims[id].text, original.text)
 assert.equal(bank.claims[id].date, '2026-12-05')
 assert.equal(bank.claims.unrelated.text, 'Observation unrelated.')
})

test('compaction alone neither marks a session memory delta nor shifts an in-flight relationship snapshot', async () => {
 const { allTools }=await import('../lib/tools/index.mjs'); const {artifactSnapshot,completionCheck}=await import('../lib/health.mjs')
 const w=fakeWorld(); const ref='chat:fixture'; const claims={};const ids=[]
 for(let i=0;i<1902;i++){const c=fact(`compact-${i}`,ref);claims[c.id]=c;ids.push(c.id)}
 const id=relationshipId('person',ref)
 updateState(w.home,s=>({...s,memoryBank:{schema:1,revision:1,claims,exclusions:{}},relationships:{schema:1,revision:1,entities:{[id]:{id,kind:'person',ref,refs:[ref],label:'Example person',aliases:[],claim_ids:ids,members:[]}}}}),w.env)
 const artifacts=artifactSnapshot(w.home,'relationships',w.env)
 updateState(w.home,s=>({...s,health:{relationships:{id:'in-flight',status:'awaiting_report',artifactVersion:2,artifacts}}}),w.env)
 const session={}; const tools=Object.fromEntries(allTools({...w,session,clock:()=>now}).map(t=>[t.name,t.handler]))
 const result=tools.memory_update({claims:[]})
 assert.equal(result.changed,true);assert.equal(result.semanticChanged,false)
 assert.equal(session.relationshipMemoryPrecheck,undefined)
 assert.deepEqual(artifactSnapshot(w.home,'relationships',w.env),artifacts)
 assert.equal(completionCheck(w.home,'relationships',null,true,w.env),'no_change')
})

test('an old in-flight relationship snapshot cannot report a format upgrade as a new write',async()=>{
 const {completionCheck}=await import('../lib/health.mjs');const w=fakeWorld()
 updateState(w.home,s=>({...s,relationships:{schema:1,revision:1,entities:{}},health:{relationships:{id:'legacy-precheck',status:'awaiting_report',artifacts:{'mind/relationships/ledger':'old-combined-fingerprint'}}}}),w.env)
 assert.equal(completionCheck(w.home,'relationships',null,true,w.env),'no_change')
 assert.throws(()=>completionCheck(w.home,'relationships',null,false,w.env),/required writes/)
})

test('a detached invocation owns its semantic memory delta without borrowing shared health',async()=>{
 const {allTools}=await import('../lib/tools/index.mjs');const {artifactSnapshot,completionCheck}=await import('../lib/health.mjs')
 const w=fakeWorld();const artifacts=artifactSnapshot(w.home,'relationships',w.env)
 const facts={id:'detached',status:'awaiting_report',artifactVersion:2,artifacts}
 updateState(w.home,s=>({...s,health:{relationships:{...facts,id:'scheduled'}},healthRuns:{detached:facts}}),w.env)
 const session={reportContracts:new Map([['relationships','detached']])}
 const tools=Object.fromEntries(allTools({...w,session,clock:()=>now}).map(t=>[t.name,t.handler]))
 tools.memory_update({claims:[fact('detached-fact','chat:fixture')]})
 assert.equal(session.relationshipMemoryPrecheck,'detached')
 assert.equal(completionCheck(w.home,'relationships',null,false,w.env,facts,session.relationshipMemoryPrecheck),'ok')
 assert.throws(()=>completionCheck(w.home,'relationships',null,false,w.env,readState(w.home,w.env).health.relationships,session.relationshipMemoryPrecheck),/required writes/)
})
