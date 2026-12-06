import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca } from './helpers.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { localDate } from '../lib/paths.mjs'
import { normalizeResearchSource, reuseResearch } from '../lib/research.mjs'
const now = new Date('2026-12-06T04:30:00Z'), account = 'reader@example.com'
function world(count = 120) {
 const w = fakeWorld(), orca = fakeOrca()
 mkdirSync(join(w.home, 'goals/project'), { recursive: true })
 const doc = `---\ntitle: Read project updates\nkind: project\nresearch_sources: ${JSON.stringify(JSON.stringify([{ service: 'gmail', resource: 'gmail:thread:fixture', account }]))}\n---\nRead the source without taking action.\n`
 writeFileSync(join(w.home, 'goals/project/GOAL.md'), doc)
 writeFileSync(join(w.home, 'goals/project/notes.md'), '# Owner notes\n')
 updateState(w.home, s => ({ ...s, goals: { project: { status: 'active', kind: 'project', item: 7, files: true, checkpointRevision: 3 } } }), w.env)
 const offsets = []; let unavailable = false
 orca.call = async args => {
  if (args.join(' ') === 'bot connectors') return { bot: w.bot, services: [{ source: 'google', signedIn: true, actsAs: 'owner' }] }
  const offset = args.includes('--offset') ? Number(args[args.indexOf('--offset') + 1]) : 0
  offsets.push(offset)
  if (unavailable) throw Object.assign(new Error('Source access unavailable'), { code: 'scope_denied' })
  return { account, messages: Array.from({ length: Math.min(100, count - offset) }, (_, i) => ({ ref: `gmail:msg:record${offset + i}`, body: `Project update ${offset + i}`, at: '2026-12-05T10:00:00Z' })), nextOffset: offset + 100 < count ? offset + 100 : null }
 }
 const tools = () => Object.fromEntries(allTools({ ...w, orca, clock: () => now }).map(t => [t.name, t.handler]))
 return { ...w, orca, offsets, tools, t: tools(), deny: () => { unavailable = true } }
}
const outcome = (batch, citations) => ({ batch, slug: 'project', status: 'brief', summary: 'Reviewed the complete selected source.', brief: '# Project research\nThe source has a useful update.', next_question: 'What should be checked next?', evidence: citations.map(citation => ({ citation, text: 'A retrieved project update.' })) })
test('Study resumes a scoped source and only accepts a brief after the whole collection completes', async () => {
 const w = world(), batch = w.t.research_begin({}).batch
 const args = { batch, slug: 'project', source: 0 }
 const first = await w.t.research_source_read(args)
 assert.equal(first.status, 'partial'); assert.equal(first.can_continue, true)
 assert.throws(() => w.t.research_write(outcome(batch, [first.records[0].citation])), /source unavailable or incomplete/)
 const last = await w.t.research_source_read({ ...args, next: true })
 assert.equal(last.status, 'complete'); assert.equal(last.total_records, 120); assert.equal(last.can_continue, false)
 assert.deepEqual(w.offsets, [0, 100])
 assert.equal(w.t.research_write(outcome(batch, [first.records[0].citation, last.records.at(-1).citation])).status, 'brief')
})
test('a fresh session cannot call a remainder complete and denied access clears prior source authorization', async () => {
 const w = world(), batch = w.t.research_begin({}).batch, args = { batch, slug: 'project', source: 0 }
 await assert.rejects(w.t.research_source_read({ ...args, next: true }), /no continuation/)
 const first = await w.t.research_source_read(args)
 w.deny()
 const denied = await w.t.research_source_read({ ...args, next: true })
 assert.notEqual(denied.status, 'complete'); assert.equal(denied.can_continue, false)
 assert.throws(() => w.t.research_write(outcome(batch, [first.records[0].citation])), /source unavailable or incomplete/)
})
test('the source continuation budget is bounded without pretending an unread tail is complete', async () => {
 const w = world(1200), batch = w.t.research_begin({}).batch, args = { batch, slug: 'project', source: 0 }
 let result = await w.t.research_source_read(args)
 for (let i = 1; i < 10; i++) result = await w.t.research_source_read({ ...args, next: true })
 assert.equal(result.status, 'partial'); assert.equal(result.total_records, 1000)
 await assert.rejects(w.t.research_source_read({ ...args, next: true }), /source session budget/)
 assert.throws(() => w.t.research_write(outcome(batch, [result.records[0].citation])), /source unavailable or incomplete/)
 assert.equal(w.offsets.length, 10)
})
test('parallel selected sources reserve the shared character budget before reading', async () => {
 const w = world()
 const sources = Array.from({ length: 5 }, (_, i) => ({ service: 'gmail', resource: `gmail:thread:fixture${i}`, account }))
 const path = join(w.home, 'goals/project/GOAL.md')
 writeFileSync(path, `---\ntitle: Read project updates\nkind: project\nresearch_sources: ${JSON.stringify(JSON.stringify(sources))}\n---\nRead only.\n`)
 w.orca.call = async args => args.join(' ') === 'bot connectors' ? { bot: w.bot, services: [{ source: 'google', signedIn: true, actsAs: 'owner' }] } : { account, messages: Array.from({ length: 100 }, (_, i) => ({ ref: `gmail:msg:record${i}`, body: 'x'.repeat(1000) })), nextOffset: null }
 const batch = w.t.research_begin({}).batch
 const results = await Promise.allSettled(sources.map((_, source) => w.t.research_source_read({ batch, slug: 'project', source })))
 assert.equal(results.filter(r => r.status === 'fulfilled').length, 4)
 assert.match(results.find(r => r.status === 'rejected').reason.message, /source session budget/)
 assert.ok(results.filter(r => r.status === 'fulfilled').reduce((n, r) => n + r.value.characters, 0) <= 256000)
})
test('opaque document ranges can continue without pretending unknown coverage is complete', async () => {
 const w = world(), path = join(w.home, 'goals/project/GOAL.md')
 const scopes = [{ service: 'docs', resource: 'example-document', account }]
 writeFileSync(path, `---\ntitle: Read project updates\nkind: project\nresearch_sources: ${JSON.stringify(JSON.stringify(scopes))}\n---\nRead only.\n`)
 const offsets = []
 w.orca.call = async args => {
  if (args.join(' ') === 'bot connectors') return { bot: w.bot, services: [{ source: 'google', signedIn: true, actsAs: 'owner' }] }
  const offset = args.includes('--offset') ? Number(args[args.indexOf('--offset') + 1]) : 0
  offsets.push(offset)
  return { account, text: `Document range ${offset}`, nextOffset: offset < 4 ? offset + 1 : null }
 }
 const batch = w.t.research_begin({}).batch, args = { batch, slug: 'project', source: 0 }
 const first = await w.t.research_source_read(args)
 assert.equal(first.can_continue, true)
 const last = await w.t.research_source_read({ ...args, next: true })
 assert.deepEqual(offsets, [0, 1, 2, 3, 4]); assert.equal(last.total_records, 5)
 assert.notEqual(last.status, 'complete'); assert.doesNotMatch(last.reason || '', /source changed/)
 assert.throws(() => w.t.research_write(outcome(batch, [last.records[0].citation])), /source unavailable or incomplete/)
})

test('an unchanged multi-read research source quiet-skips after probing the complete chain', async () => {
 const w = world(), batch = w.t.research_begin({}).batch, args = { batch, slug: 'project', source: 0 }
 const first = await w.t.research_source_read(args)
 const last = await w.t.research_source_read({ ...args, next: true })
 w.t.research_write({ ...outcome(batch, [first.records[0].citation, last.records.at(-1).citation]), valid_until: '2026-12-10' })
 const tomorrow = new Date(now.getTime() + 86400000)
 await reuseResearch(w.home, w.env, tomorrow, { bot: w.bot, orca: w.orca })
 assert.deepEqual(w.offsets, [0, 100, 0, 100])
 assert.equal(readState(w.home, w.env).research.records.project.day, localDate(tomorrow))
 const originalCall = w.orca.call
 w.orca.call = async args => {
  const result = await originalCall(args)
  if (result.messages && w.offsets.at(-1) === 100) result.messages.at(-1).body = 'New evidence only on the last page.'
  return result
 }
 await reuseResearch(w.home, w.env, new Date(tomorrow.getTime() + 86400000), { bot: w.bot, orca: w.orca })
 assert.equal(readState(w.home, w.env).research.records.project.day, localDate(tomorrow), 'a changed tail must remain due')
})

for (const shape of ['truncated', 'oversized', 'ranged']) test(`unchanged ${shape} source keeps its blocked outcome quiet`, async () => {
 const w = world()
 const scope = shape === 'oversized' ? { service: 'gmail', resource: 'gmail:thread:fixture', account } : { service: 'docs', resource: 'example-document', account }
 writeFileSync(join(w.home, 'goals/project/GOAL.md'), `---\ntitle: Read project updates\nkind: project\nresearch_sources: ${JSON.stringify(JSON.stringify([scope]))}\n---\nRead only.\n`)
 w.orca.call = async args => {
  if (args.join(' ') === 'bot connectors') return { bot: w.bot, services: [{ source: 'google', signedIn: true, actsAs: 'owner' }] }
  const offset = args.includes('--offset') ? Number(args[args.indexOf('--offset') + 1]) : 0
  if (shape === 'oversized') return { account, messages: [{ ref: 'gmail:msg:large', body: 'x'.repeat(70000) }], nextOffset: null }
  return { account, text: `Document range ${offset}`, limited: true, nextOffset: shape === 'ranged' && offset < 4 ? offset + 1 : null }
 }
 const batch = w.t.research_begin({}).batch, args = { batch, slug: 'project', source: 0 }
 let result = await w.t.research_source_read(args)
 while (result.can_continue) result = await w.t.research_source_read({ ...args, next: true })
 assert.notEqual(result.status, 'complete')
 w.t.research_write({ batch, slug: 'project', status: 'blocked', summary: 'Source remains incomplete.' })
 const tomorrow = new Date(now.getTime() + 86400000)
 await reuseResearch(w.home, w.env, tomorrow, { bot: w.bot, orca: w.orca })
 assert.equal(readState(w.home, w.env).research.records.project.day, localDate(tomorrow))
 assert.equal(readState(w.home, w.env).research.records.project.status, 'blocked')
})
for (const code of ['timeout', 'rate_limited']) test(`a ${code} continuation retains its cursor and earlier citations`, async () => {
 const w = world(), batch = w.t.research_begin({}).batch, args = { batch, slug: 'project', source: 0 }
 const first = await w.t.research_source_read(args), originalCall = w.orca.call
 const normalized = normalizeResearchSource({ records: [], status: 'unavailable', reason: code, scopeHash: null, nextCursor: 100 }, { scopeHash: 'selected-scope', observations: [['first-record', 'first-hash']], citations: [first.records[0].citation], nextCursor: 100 })
 assert.equal(normalized.scopeHash, 'selected-scope'); assert.equal(normalized.nextCursor, 100)
 assert.deepEqual(normalized.citations, [first.records[0].citation])
 let fail = true
 w.orca.call = async argv => {
  if (argv[0] !== 'bot' && fail) { fail = false; throw Object.assign(new Error('Temporary read failure'), { code }) }
  return originalCall(argv)
 }
 const retry = await w.t.research_source_read({ ...args, next: true })
 assert.equal(retry.reason, code); assert.equal(retry.can_continue, true)
 const last = await w.t.research_source_read({ ...args, next: true })
 assert.equal(last.status, 'complete'); assert.equal(last.total_records, 120)
 assert.equal(w.t.research_write(outcome(batch, [first.records[0].citation, last.records.at(-1).citation])).status, 'brief')
})

test('a depleted session preserves an ordinary unread record instead of omitting it', async () => {
 const w = world(), batch = w.t.research_begin({}).batch, args = { batch, slug: 'project', source: 0 }
 let reads = 0, bodySize = 900
 w.orca.call = async argv => {
  if (argv.join(' ') === 'bot connectors') return { bot: w.bot, services: [{ source: 'google', signedIn: true, actsAs: 'owner' }] }
  reads++
  return { account, messages: Array.from({ length: 100 }, (_, i) => ({ ref: `gmail:msg:ordinary${i}`, body: 'x'.repeat(bodySize) })), nextOffset: 100 }
 }
 let spent = 0, prior
 do { prior = await w.t.research_source_read(args); spent += prior.characters } while (256000 - spent >= 64000)
 assert.equal(prior.omitted.length, 0)
 bodySize = 60000
 assert.ok(256000 - spent < bodySize, 'the next ordinary record exceeds only the depleted allowance')
 const before = reads, stopped = await w.t.research_source_read({ ...args, next: true })
 assert.equal(reads, before, 'a depleted budget does not fetch and discard another ordinary record')
 assert.equal(stopped.can_continue, false); assert.equal(stopped.status, 'partial')
 assert.match(stopped.reason, /continue next session/)
 assert.deepEqual(stopped.nextCursor, prior.nextCursor)
 assert.equal(stopped.omitted.length, 0)
 assert.throws(() => w.t.research_write(outcome(batch, [prior.records[0].citation])), /source unavailable or incomplete/)
})

test('unknown completeness from an earlier page survives a later complete remainder',()=>{
 const first=normalizeResearchSource({status:'partial',reason:'page budget',unknownCompleteness:true,scopeHash:'fixture',records:[{id:'one',contentHash:'a'}],nextCursor:100})
 const last=normalizeResearchSource({status:'partial',reason:'resumed remainder only',scopeHash:'fixture',records:[{id:'two',contentHash:'b'}],nextCursor:null},first)
 assert.notEqual(last.status,'complete');assert.equal(last.unknownCompleteness,true)
})
test('ranged observations of the same source id remain distinct',()=>{
 const chain=normalizeResearchSource({status:'unknown',records:[{id:'file',range:{offset:0},contentHash:'a'},{id:'file',range:{offset:100},contentHash:'b'}],nextCursor:null})
 assert.equal(chain.observations.length,2);assert.equal(chain.changed,false)
})
test('an unconvertible legacy fingerprint causes one verification run, then quiet reuse',async()=>{
 const w=world(2), batch=w.t.research_begin({}).batch
 const source=await w.t.research_source_read({batch,slug:'project',source:0})
 w.t.research_write({...outcome(batch,source.records.map(r=>r.citation)),valid_until:'2026-12-10'})
 updateState(w.home,s=>({...s,research:{...s.research,records:{...s.research.records,project:{...s.research.records.project,sourceFingerprints:{0:'legacy-format'}}}}}),w.env)
 const tomorrow=new Date(now.getTime()+86400000)
 await reuseResearch(w.home,w.env,tomorrow,{bot:w.bot,orca:w.orca})
 assert.notEqual(readState(w.home,w.env).research.records.project.day,localDate(tomorrow))
 const t=Object.fromEntries(allTools({...w,clock:()=>tomorrow}).map(t=>[t.name,t.handler])), next=t.research_begin({}).batch
 const again=await t.research_source_read({batch:next,slug:'project',source:0})
 t.research_write({...outcome(next,again.records.map(r=>r.citation)),valid_until:'2026-12-10'})
 const later=new Date(tomorrow.getTime()+86400000)
 await reuseResearch(w.home,w.env,later,{bot:w.bot,orca:w.orca})
 assert.equal(readState(w.home,w.env).research.records.project.day,localDate(later))
})
