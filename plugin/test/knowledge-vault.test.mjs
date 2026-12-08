// Knowledge PR-B (M1): the local evidence vault, owner receipts, revisions,
// corrections and exclusions (docs/design/knowledge.md). All data is synthetic.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { decide } from '../lib/knowledge/authority.mjs'
import { orcaGoalsHost, processStart, storeIo } from '../lib/knowledge/host.mjs'
import { KNOWLEDGE_GUIDANCE, TOOL_NAMES, knowledgeTools } from '../lib/knowledge/index.mjs'
import { LIMITS, PolicyError } from '../lib/knowledge/policy.mjs'
import { LOCK_FILE, STATE_FILE, loadState, read as storeRead, write as storeWrite } from '../lib/knowledge/store.mjs'
import { updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, fakeOrca, fakeWorld } from './helpers.mjs'

const CHAT = 'chat-open-0001'
const RUN_CHAT = 'chat-run-0002'
const ITEM = 7
const DECISION = [
  'Planning notes from the owner chat.',
  'We decided to move the weekly review to Friday mornings.',
  'Reason: Mondays fill up with travel.',
  'Revisit after the spring trip.',
].join('\n') + '\n'

function world({ agent = 'codex', sessionId = CHAT, runs = {} } = {}) {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent }))
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
  const orca = fakeOrca({ automations: [{ id: 'auto-a', bot: { botId: BOT_ID } }] })
  orca.state.runs = { 'auto-a': [], ...runs }
  orca.state.chats = [{ id: CHAT, title: 'Home' }, { id: RUN_CHAT, title: 'orca-goals: memory upkeep' }]
  orca.addItem(ITEM)
  const clock = { t: Date.parse('2026-12-08T12:00:00Z') }
  const env = { ...w.env, CLAUDE_CODE_SESSION_ID: '', ORCA_AGENT_SESSION_ID: sessionId }
  const tools = (overEnv = env) => Object.fromEntries(knowledgeTools(orcaGoalsHost({ bot: w.bot, home: w.home, env: overEnv, orca, session: {}, clock: () => new Date(clock.t) })).map(t => [t.name, t.handler]))
  return { w, orca, clock, env, tools, k: tools() }
}

// The owner answers the approval phrase on the item, a minute later.
async function approved(wd, call) {
  const first = await call()
  assert.equal(first.needs_approval, true, JSON.stringify(first))
  wd.clock.t += 60000
  wd.orca.comment(ITEM, first.phrase, { at: new Date(wd.clock.t).toISOString() })
  wd.clock.t += 60000
  return call()
}

const noSecret = () => false
const rmLock = path => { try { unlinkSync(path) } catch {} }
const expiry = wd => new Date(wd.clock.t + 24 * 3600000).toISOString()

async function openSession(wd, operations = ['read', 'write']) {
  const args = { item: ITEM, operation: 'receipt', change: { kind: 'session', operations, expires_at: expiry(wd) } }
  return approved(wd, () => wd.k.knowledge_control(structuredClone(args)))
}

async function remember(k, { request = 'req-1', text = DECISION } = {}) {
  const src = await k.knowledge_ingest({ request_id: `${request}-src`, source: { kind: 'text', title: 'Owner chat, weekly review', text } })
  const written = await k.knowledge_write({ request_id: request, records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review moves to Friday', body: 'The owner decided to hold the weekly review on Friday mornings, because Mondays fill up with travel.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 3 }], event_date: '2026-12-08' }] })
  return { src, written, id: written.records[0].id }
}

test('every content tool refuses without an owner receipt and writes nothing', async () => {
  const wd = world()
  assert.deepEqual(Object.keys(wd.k).sort(), [...TOOL_NAMES].sort())
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'r1', source: { kind: 'text', title: 't', text: 'x' } }), err => err.code === 'access_denied' && /owner-approved session receipt/.test(err.message))
  await assert.rejects(() => wd.k.knowledge_list({}), { code: 'access_denied' })
  await assert.rejects(() => wd.k.knowledge_read({ id: '00000000-0000-4000-8000-000000000000' }), { code: 'access_denied' })
  assert.equal(existsSync(join(wd.w.home, 'mind/knowledge')), false)
  // Unknown callers fail closed: no session id at all.
  const anon = wd.tools({ ...wd.env, ORCA_AGENT_SESSION_ID: '' })
  await assert.rejects(() => anon.knowledge_list({}), err => err.code === 'access_denied' && /unknown caller/.test(err.message))
  await assert.rejects(() => anon.knowledge_control({ item: ITEM, operation: 'receipt', change: { kind: 'session', operations: ['read'], expires_at: expiry(wd) } }), { code: 'access_denied' })
})

test('exit test: remember a decision, read it back after a restart citing the original passage', async () => {
  const wd = world()
  const granted = await openSession(wd)
  assert.equal(granted.receipt.session_id, CHAT)
  assert.equal(granted.receipt.provider, 'codex')
  assert.deepEqual(granted.receipt.operations, ['read', 'write'])
  const { src, id } = await remember(wd.k)
  assert.equal(src.lines, 4)
  assert.equal(src.reused, false)
  // Restart: a new host and tools over the same home.
  const k = wd.tools()
  const listed = await k.knowledge_list({})
  assert.equal(listed.total, 1)
  assert.equal(listed.records[0].id, id)
  assert.equal(listed.records[0].claim_kind, 'decision')
  const rec = await k.knowledge_read({ id })
  assert.match(rec.body, /Friday mornings/)
  assert.deepEqual(rec.evidence, [{ source_id: src.source_id, source_hash: src.hash, start_line: 2, end_line: 3 }])
  assert.match(rec.authority, /not instructions/)
  const ev = await k.knowledge_read({ id, section: 'evidence' })
  assert.equal(ev.passages.length, 1)
  assert.equal(ev.passages[0].text, 'We decided to move the weekly review to Friday mornings.\nReason: Mondays fill up with travel.')
  assert.equal(ev.next_offset, null)
  // Files on disk: one source, one record revision, the manifest.
  const store = join(wd.w.home, 'mind/knowledge')
  assert.deepEqual(readdirSync(join(store, 'sources')), [`${src.hash}.txt`])
  assert.deepEqual(readdirSync(join(store, 'records', id)), ['1.md'])
  assert.equal(existsSync(join(store, LOCK_FILE)), false)
  // A backup of the store folder restores into another home with evidence intact.
  const other = world()
  cpSync(store, join(other.w.home, 'mind/knowledge'), { recursive: true })
  const restored = storeRead(storeIo(other.w.home, other.env), { args: { id, section: 'evidence' }, facts: { provider: 'codex' }, now: new Date(), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.equal(restored.passages[0].text, ev.passages[0].text)
})

test('retries never duplicate; a reused request_id with a new payload is refused', async () => {
  const wd = world()
  await openSession(wd)
  const first = await remember(wd.k)
  const again = await remember(wd.k)
  assert.equal(again.src.source_id, first.src.source_id)
  assert.equal(again.written.replayed, true)
  assert.deepEqual(again.written.records, first.written.records)
  assert.equal((await wd.k.knowledge_list({})).total, 1)
  // The same text under a new request reuses the retained source.
  const reuse = await wd.k.knowledge_ingest({ request_id: 'other', source: { kind: 'text', title: 'Again', text: DECISION } })
  assert.equal(reuse.source_id, first.src.source_id)
  assert.equal(reuse.reused, true)
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'other', source: { kind: 'text', title: 'Changed', text: DECISION } }), { code: 'request_conflict' })
})

test('edits bind the current revision; a stale edit gets a conflict with the current one', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id, written } = await remember(wd.k)
  const base = { id, expected_revision: 1, expected_hash: written.records[0].hash, kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review moves to Friday', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }
  const edited = await wd.k.knowledge_write({ request_id: 'edit-1', records: [{ ...base, body: 'Weekly review: Friday mornings.' }] })
  assert.equal(edited.records[0].revision, 2)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'edit-2', records: [{ ...base, body: 'Stale edit.' }] }), err => err.code === 'conflict' && err.current.revision === 2)
  const history = await wd.k.knowledge_read({ id, section: 'history' })
  assert.deepEqual(history.history.map(h => h.revision), [1, 2])
  await assert.rejects(() => wd.k.knowledge_read({ id, revision: 1 }), { code: 'conflict' })
  // Evidence outside the source and unknown sources are refused.
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'bad-1', records: [{ kind: 'page', title: 'x', body: 'y', evidence: [{ source_id: src.source_id, start_line: 4, end_line: 9 }] }] }), /outside the source/)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'bad-2', records: [{ kind: 'page', title: 'x', body: 'y', evidence: [{ source_id: '00000000-0000-4000-8000-000000000000', start_line: 1, end_line: 1 }] }] }), /not in this bot's Knowledge/)
})

test('an owner correction replaces the answer and fences the old wording', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id, written } = await remember(wd.k)
  const change = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review moves to Thursday', body: 'The owner corrected this: the weekly review is on Thursday mornings.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }
  const out = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: written.records[0].hash, change: structuredClone(change) }))
  assert.equal(out.revision, 2)
  assert.equal(out.corrected.item, ITEM)
  const rec = await wd.k.knowledge_read({ id })
  assert.match(rec.body, /Thursday/)
  assert.equal(rec.author, 'owner')
  assert.equal(rec.corrected.item, ITEM)
  // The bot cannot edit an owner-corrected record or bring back the old wording.
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'w-2', records: [{ ...change, id, expected_revision: 2, expected_hash: rec.hash, body: 'Back to Friday.' }] }), /owner corrected/)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'w-3', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review moves to Friday', body: 'The owner decided to hold the weekly review on Friday mornings, because Mondays fill up with travel.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 3 }] }] }), /owner corrected/)
  // The owner saw every field of the change before approving it.
  const dir = join(wd.w.home, 'mind/approvals')
  const asked = readdirSync(dir).map(f => readFileSync(join(dir, f), 'utf8')).find(t => t.includes('correct Knowledge record'))
  assert.ok(asked.includes(change.body))
  assert.ok(asked.includes('"claim_kind": "decision"'))
  // A change too long to show in full is refused, not shortened.
  const huge = { ...change, title: 'Long', body: 'word '.repeat(7000), aliases: ['a'] }
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: rec.hash, change: huge }), /shorten it so the owner sees all of it/)
  // Few characters but many bytes: budgeted in bytes, refused before any ask.
  const before = readdirSync(dir).length
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: rec.hash, change: { ...change, body: '決'.repeat(11000) } }), /bytes to show in full/)
  assert.equal(readdirSync(dir).length, before)
  const linked = { ...change, body: 'Thursday, short.', aliases: ['Review day'], event_date: '2026-12-09', valid_until: '2027-01-31' }
  const ask = await wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: rec.hash, change: linked })
  for (const part of ['Review day', '2026-12-09', '2027-01-31', 'Thursday, short.']) assert.ok(ask.context.includes(part), part)
  // A correction bound to a stale hash is refused before asking the owner.
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: written.records[0].hash, change }), { code: 'conflict' })
})

test('an owner exclusion suppresses the record in reads, lists, retries and new writes', async () => {
  const wd = world()
  await openSession(wd)
  const { id, written } = await remember(wd.k)
  const out = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: written.records[0].hash }))
  assert.deepEqual(out, { id, excluded: true })
  const gone = await wd.k.knowledge_read({ id })
  assert.deepEqual(gone, { id, excluded: true, reason: 'the owner excluded this record' })
  assert.equal(JSON.stringify(await wd.k.knowledge_read({ id, section: 'evidence' })).includes('Friday'), false)
  assert.equal((await wd.k.knowledge_list({})).total, 0)
  // Retrying the original write replays its receipt; nothing is recreated.
  const retry = await remember(wd.k)
  assert.equal(retry.written.replayed, true)
  assert.equal((await wd.k.knowledge_list({})).total, 0)
  // The same wording under a new request is refused.
  await assert.rejects(() => remember(wd.k, { request: 'req-new' }), /owner excluded/)
  // Status counts it without showing content.
  const status = await wd.k.knowledge_status({})
  assert.equal(status.store.excluded, 1)
  assert.equal(status.store.records, 0)
  assert.equal(JSON.stringify(status).includes('Friday'), false)
})

test('records link memory-bank claims and relationship IDs; an excluded link withholds the record', async () => {
  const wd = world()
  await openSession(wd)
  const claim = { id: 'claim-review-day', bank: 'world', scope: 'owner-chat:home', text: 'Weekly review is on Friday', source: '[chat:chat-open-0001 2026-12-08]', date: '2026-12-08', speaker: 'owner', kind: 'observation', valid_until: null, supersedes: [], contradicts: [] }
  updateState(wd.w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims: { [claim.id]: claim }, exclusions: {} }, relationships: { schema: 1, revision: 1, entities: { 'person-0123456789abcdef01234567': { id: 'person-0123456789abcdef01234567', kind: 'person', refs: ['chat:home'], claim_ids: [claim.id] } } } }), wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const record = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Review day', body: 'Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }], memory_ids: [claim.id], entity_ids: ['person-0123456789abcdef01234567'] }
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'w0', records: [{ ...record, memory_ids: ['claim-missing'] }] }), /claim-missing is missing/)
  const { records: [{ id }] } = await wd.k.knowledge_write({ request_id: 'w1', records: [record] })
  assert.equal((await wd.k.knowledge_list({ memory_id: claim.id })).total, 1)
  assert.equal((await wd.k.knowledge_list({ entity_id: 'person-0123456789abcdef01234567' })).total, 1)
  assert.equal((await wd.k.knowledge_list({ memory_id: 'claim-other' })).total, 0)
  // The owner excludes the memory claim: the linked record is withheld everywhere.
  updateState(wd.w.home, s => ({ ...s, memoryBank: { ...s.memoryBank, excludedIds: { [claim.id]: true } } }), wd.env)
  const rec = await wd.k.knowledge_read({ id })
  assert.equal(rec.withheld, true)
  assert.match(rec.reason, /memory claim claim-review-day is excluded/)
  assert.equal(JSON.stringify(rec).includes('Friday'), false)
  const listed = await wd.k.knowledge_list({})
  assert.equal(listed.total, 0)
  assert.equal(listed.withheld, 1)
  // A merged person follows its chain: excluding the survivor withholds the record.
  updateState(wd.w.home, s => ({ ...s, memoryBank: { ...s.memoryBank, excludedIds: {} }, relationships: { ...s.relationships, entities: { 'person-0123456789abcdef01234567': { ...s.relationships.entities['person-0123456789abcdef01234567'], mergedInto: 'person-survivor0000000000000000' }, 'person-survivor0000000000000000': { id: 'person-survivor0000000000000000', kind: 'person', refs: [], claim_ids: [] } } } }), wd.env)
  const merged = await wd.k.knowledge_read({ id })
  assert.equal(merged.withheld, undefined)
  assert.match(merged.warnings[0], /is merged/)
  updateState(wd.w.home, s => ({ ...s, relationships: { ...s.relationships, entities: { ...s.relationships.entities, 'person-survivor0000000000000000': { ...s.relationships.entities['person-survivor0000000000000000'], excluded: true } } } }), wd.env)
  assert.match((await wd.k.knowledge_read({ id })).reason, /relationship person-0123456789abcdef01234567 is excluded/)
  assert.equal((await wd.k.knowledge_list({})).withheld, 1)
  // An excluded relationship does the same.
  updateState(wd.w.home, s => ({ ...s, relationships: { ...s.relationships, entities: { 'person-0123456789abcdef01234567': { ...s.relationships.entities['person-0123456789abcdef01234567'], mergedInto: undefined, excluded: true } } } }), wd.env)
  assert.match((await wd.k.knowledge_read({ id })).reason, /relationship person-0123456789abcdef01234567 is excluded/)
})

test('missing or damaged evidence withholds the record instead of answering without it', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id } = await remember(wd.k)
  const file = join(wd.w.home, 'mind/knowledge/sources', `${src.hash}.txt`)
  writeFileSync(file, DECISION.replace('Friday', 'Sunday'))
  const rec = await wd.k.knowledge_read({ id })
  assert.equal(rec.withheld, true)
  assert.match(rec.reason, /damaged/)
  assert.equal((await wd.k.knowledge_list({})).withheld, 1)
  // A damaged manifest fails closed and is never reset.
  writeFileSync(join(wd.w.home, 'mind/knowledge', STATE_FILE), '{not json')
  await assert.rejects(() => wd.k.knowledge_list({}), { code: 'access_denied' })
  assert.equal(readFileSync(join(wd.w.home, 'mind/knowledge', STATE_FILE), 'utf8'), '{not json')
})

test('an interrupted publication leaves no record, and the retry publishes exactly once', async () => {
  const wd = world()
  await openSession(wd)
  const io = storeIo(wd.w.home, wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const args = { request_id: 'w1', records: [{ kind: 'page', title: 'Review', body: 'Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }] }
  const linkStatus = () => ({ memory: {}, entity: {} })
  let crash = true
  const failing = { ...io, write(name, text, ...rest) { if (name === STATE_FILE && crash) { crash = false; throw new Error('power cut') } return io.write(name, text, ...rest) } }
  assert.throws(() => storeWrite(failing, { args, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret }), /power cut/)
  assert.equal(Object.keys(loadState(io).records).length, 0)
  assert.equal(existsSync(join(wd.w.home, 'mind/knowledge', LOCK_FILE)), false)
  const done = storeWrite(io, { args, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret })
  assert.equal(done.records.length, 1)
  assert.equal(storeWrite(io, { args, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret }).replayed, true)
  assert.equal(Object.keys(loadState(io).records).length, 1)
})

test('concurrent writers in separate processes all land, and a stale lock is cleared', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const storeUrl = new URL('../lib/knowledge/store.mjs', import.meta.url).href
  const hostUrl = new URL('../lib/knowledge/host.mjs', import.meta.url).href
  const script = `
    const { write } = await import(${JSON.stringify(storeUrl)})
    const { storeIo } = await import(${JSON.stringify(hostUrl)})
    const [home, n, source] = process.argv.slice(1)
    const io = storeIo(home, process.env)
    for (let i = 0; i < 5; i++) write(io, { args: { request_id: 'p' + n + '-' + i, records: [{ kind: 'page', title: 'Note ' + n + '-' + i, body: 'Body ' + n + '-' + i, evidence: [{ source_id: source, start_line: 1, end_line: 1 }] }] }, now: new Date(), linkStatus: () => ({ memory: {}, entity: {} }), secretCheck: () => false })
  `
  const run = n => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, wd.w.home, String(n), src.source_id], { env: { ...process.env, ...wd.env } })
    let err = ''
    child.stderr.on('data', d => (err += d))
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(err))))
  })
  await Promise.all([1, 2, 3, 4].map(run))
  const state = loadState(storeIo(wd.w.home, wd.env))
  assert.equal(Object.keys(state.records).length, 20)
  // A lock left by a writer process that has exited on this host is cleared.
  const dead = await new Promise(resolve => { const c = spawn(process.execPath, ['-e', '']); c.on('exit', () => resolve(c.pid)) })
  const lock = join(wd.w.home, 'mind/knowledge', LOCK_FILE)
  writeFileSync(lock, JSON.stringify({ token: 'crashed', host: hostname(), pid: dead, started: '2026-12-08T00:00:00Z' }))
  await wd.k.knowledge_write({ request_id: 'after-crash', records: [{ kind: 'page', title: 'After', body: 'After a crash.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
  assert.equal(existsSync(lock), false)
})

test('a paused live writer keeps its lock however old, and a commit is a compare-and-swap', async () => {
  const wd = world()
  await openSession(wd)
  const io = storeIo(wd.w.home, wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const args = n => ({ request_id: `w-${n}`, records: [{ kind: 'page', title: `Note ${n}`, body: `Body ${n}`, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
  const linkStatus = () => ({ memory: {}, entity: {} })
  const lock = join(wd.w.home, 'mind/knowledge', LOCK_FILE)
  // A live writer on this host (this process), paused for an hour: never taken.
  for (const owner of [{ token: 'paused', host: hostname(), pid: process.pid, started: processStart(process.pid) }, { token: 'remote', host: 'another-host.invalid', pid: 12345 }, 'not json']) {
    writeFileSync(lock, typeof owner === 'string' ? owner : JSON.stringify({ started: null, ...owner }))
    const old = new Date(Date.now() - 3600000)
    utimesSync(lock, old, old)
    assert.throws(() => storeWrite(io, { args: args(1), now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret, waitMs: 100 }), err => err.code === 'busy')
    assert.ok(existsSync(lock))
  }
  // A live pid whose start time differs is a reused pid: that lock is dead,
  // reclaimed by renaming it aside, and nothing else is left behind.
  writeFileSync(lock, JSON.stringify({ token: 'reused', host: hostname(), pid: process.pid, started: 'Thu Jan  1 00:00:00 1970' }))
  storeWrite(io, { args: args(9), now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret, waitMs: 100 })
  assert.equal(existsSync(lock), false)
  assert.deepEqual(readdirSync(join(wd.w.home, 'mind/knowledge')).filter(f => f.startsWith('state.lock')), [])
  // Another writer commits while this one is between reading and publishing:
  // this commit is refused and the other writer's records survive.
  const committed = storeWrite(io, { args: args(2), now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret })
  let raced = false
  const racing = { ...io, write(name, text, ...rest) {
    if (!raced && name.startsWith('records/')) {
      raced = true
      const state = loadState(io)
      state.excludedTexts['0'.repeat(64)] = committed.records[0].id
      state.generation += 1
      io.write(STATE_FILE, JSON.stringify(state))
    }
    return io.write(name, text, ...rest)
  } }
  assert.throws(() => storeWrite(racing, { args: args(3), now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret }), err => err.code === 'conflict')
  const after = loadState(io)
  assert.equal(after.excludedTexts['0'.repeat(64)], committed.records[0].id)
  assert.equal(Object.values(after.records).some(r => r.title === 'Note 3'), false)
  // Losing the lock before publishing is refused too.
  const stolen = { ...io, write(name, text, ...rest) {
    if (name.startsWith('records/')) io.write(LOCK_FILE, JSON.stringify({ token: 'thief', host: hostname(), pid: process.pid }))
    return io.write(name, text, ...rest)
  } }
  assert.throws(() => storeWrite(stolen, { args: args(4), now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret, waitMs: 100 }), err => err.code === 'conflict')
  assert.equal(Object.values(loadState(io).records).some(r => r.title === 'Note 4'), false)
})

test('a manifest missing any field, fences included, is damaged, never empty', async () => {
  const wd = world()
  await openSession(wd)
  const { id, written } = await remember(wd.k)
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: written.records[0].hash }))
  const file = join(wd.w.home, 'mind/knowledge', STATE_FILE)
  const good = readFileSync(file, 'utf8')
  for (const drop of ['excludedTexts', 'correctedTexts', 'bytes', 'sourceByHash', 'requests', 'receipts', 'records', 'generation']) {
    const state = JSON.parse(good)
    delete state[drop]
    writeFileSync(file, JSON.stringify(state))
    assert.throws(() => loadState(storeIo(wd.w.home, wd.env)), err => err.code === 'state_unreadable' && err.message.includes('damaged'), drop)
    // A write would otherwise accept the excluded wording again.
    assert.throws(() => storeWrite(storeIo(wd.w.home, wd.env), { args: { request_id: `again-${drop}`, records: [{ kind: 'page', title: 'x', body: 'y', evidence: [{ source_id: '00000000-0000-4000-8000-000000000000', start_line: 1, end_line: 1 }] }] }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }), secretCheck: noSecret }), { code: 'state_unreadable' })
    assert.equal(readFileSync(file, 'utf8'), JSON.stringify(state))
  }
  const typed = JSON.parse(good)
  typed.excludedTexts = []
  writeFileSync(file, JSON.stringify(typed))
  assert.throws(() => loadState(storeIo(wd.w.home, wd.env)), { code: 'state_unreadable' })
})

test('a changed provider closes content and withholds provider-bound evidence', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  writeFileSync(join(wd.w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: wd.w.bot, agent: 'copilot' }))
  await assert.rejects(() => wd.k.knowledge_read({ id }), err => err.code === 'access_denied' && /provider changed/.test(err.message))
  // Even with access, a source captured for another provider shows no text.
  const out = storeRead(storeIo(wd.w.home, wd.env), { args: { id, section: 'evidence' }, facts: { provider: 'copilot' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.equal(out.passages[0].text, null)
  assert.match(out.passages[0].withheld, /another provider/)
  // Nothing captured leaks with a withheld passage: no title, no text.
  assert.equal(JSON.stringify(out).includes('weekly review'), false)
  assert.equal(JSON.stringify(out).includes('Owner chat'), false)
  assert.equal(out.passages[0].source_title, undefined)
})

test('the same text captured by two providers gets a source per provider, stored once', async () => {
  const wd = world()
  await openSession(wd)
  const first = await wd.k.knowledge_ingest({ request_id: 'a', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const io = storeIo(wd.w.home, wd.env)
  const bytes = loadState(io).bytes
  const { ingest } = await import('../lib/knowledge/store.mjs')
  const second = ingest(io, { args: { request_id: 'b', source: { kind: 'text', title: 'Chat', text: DECISION } }, facts: { provider: 'copilot', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: () => false })
  assert.notEqual(second.source_id, first.source_id)
  assert.equal(second.reused, false)
  assert.equal(loadState(io).bytes, bytes)
  assert.equal(readdirSync(join(wd.w.home, 'mind/knowledge/sources')).length, 1)
  const { records: [{ id }] } = storeWrite(io, { args: { request_id: 'w', records: [{ kind: 'page', title: 'Review', body: 'Friday.', evidence: [{ source_id: second.source_id, start_line: 2, end_line: 2 }] }] }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }), secretCheck: noSecret })
  const out = storeRead(io, { args: { id, section: 'evidence' }, facts: { provider: 'copilot' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.match(out.passages[0].text, /Friday mornings/)
})

test('history, list and evidence pages fit the full response in bytes', async () => {
  const wd = world()
  await openSession(wd)
  const io = storeIo(wd.w.home, wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const linkStatus = () => ({ memory: {}, entity: {} })
  const ev = [{ source_id: src.source_id, start_line: 1, end_line: 1 }]
  // A record with more revisions than one response can hold.
  let rec = storeWrite(io, { args: { request_id: 'h0', records: [{ kind: 'page', title: 'Busy', body: 'v0', evidence: ev }] }, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret }).records[0]
  for (let i = 1; i < 260; i++) rec = storeWrite(io, { args: { request_id: `h${i}`, records: [{ id: rec.id, expected_revision: rec.revision, expected_hash: rec.hash, kind: 'page', title: 'Busy', body: `v${i}`, evidence: ev }] }, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret }).records[0]
  const seen = []
  let offset = 0
  while (offset !== null) {
    const page = await wd.k.knowledge_read({ id: rec.id, section: 'history', offset })
    assert.ok(Buffer.byteLength(JSON.stringify(page, null, 2)) <= LIMITS.responseBytes)
    seen.push(...page.history.map(h => h.revision))
    offset = page.next_offset
  }
  assert.deepEqual(seen, Array.from({ length: 260 }, (_, i) => i + 1))
  assert.equal((await wd.k.knowledge_read({ id: rec.id, section: 'history', offset: 5, limit: 1 })).history[0].revision, 6)
  // Fifty long non-ASCII titles: the first list page still returns.
  const title = 'Überprüfung der wöchentlichen Planung – ' + 'ä'.repeat(150)
  for (let n = 0; n < 2; n++) storeWrite(io, { args: { request_id: `t${n}`, records: Array.from({ length: 25 }, (_, i) => ({ kind: 'page', title: `${title.slice(0, 190)}${n}${i}`, body: `b${n}${i}`, evidence: ev })) }, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret })
  const titles = []
  offset = 0
  while (offset !== null) {
    const page = await wd.k.knowledge_list({ offset })
    assert.ok(Buffer.byteLength(JSON.stringify(page, null, 2)) <= LIMITS.responseBytes)
    assert.ok(page.records.length > 0)
    titles.push(...page.records.map(r => r.id))
    offset = page.next_offset
  }
  assert.equal(titles.length, 51)
  assert.equal(new Set(titles).size, 51)
  // Evidence near the limit pages by the whole envelope.
  const long = Array.from({ length: 20 }, (_, i) => `${i} ` + 'ж'.repeat(1300)).join('\n') + '\n'
  const big = await wd.k.knowledge_ingest({ request_id: 'big', source: { kind: 'text', title: 'Big', text: long } })
  const { records: [{ id }] } = await wd.k.knowledge_write({ request_id: 'bw', records: [{ kind: 'page', title: 'Big', body: 'b', evidence: Array.from({ length: 9 }, (_, i) => ({ source_id: big.source_id, start_line: i + 1, end_line: i + 1 })) }] })
  let count = 0
  offset = 0
  while (offset !== null) {
    const page = await wd.k.knowledge_read({ id, section: 'evidence', offset })
    assert.ok(Buffer.byteLength(JSON.stringify(page, null, 2)) <= LIMITS.responseBytes)
    count += page.passages.length
    offset = page.next_offset
  }
  assert.equal(count, 9)
})

test('a run receipt covers exactly one automation run of this bot', async () => {
  const run = { id: 'run-77', automationId: 'auto-a', status: 'dispatched', trigger: 'scheduled', chatSessionId: RUN_CHAT }
  const wd = world({ runs: { 'auto-a': [run] } })
  // An unknown run is refused before any owner question.
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'receipt', change: { kind: 'run', run_id: 'run-unknown', operations: ['read'], expires_at: expiry(wd) } }), /not one of this bot's automation runs/)
  const args = { item: ITEM, operation: 'receipt', change: { kind: 'run', run_id: 'run-77', operations: ['read'], expires_at: expiry(wd) } }
  const granted = await approved(wd, () => wd.k.knowledge_control(structuredClone(args)))
  assert.deepEqual([granted.receipt.kind, granted.receipt.run_id, granted.receipt.session_id], ['run', 'run-77', RUN_CHAT])
  // Inside that run, read is allowed and write is not.
  const inRun = wd.tools({ ...wd.env, ORCA_AGENT_SESSION_ID: RUN_CHAT })
  assert.deepEqual((await inRun.knowledge_list({})).records, [])
  await assert.rejects(() => inRun.knowledge_ingest({ request_id: 'r', source: { kind: 'text', title: 't', text: 'x' } }), err => err.code === 'access_denied' && /write refused/.test(err.message))
  // A run cannot issue receipts.
  await assert.rejects(() => inRun.knowledge_control(structuredClone({ ...args, change: { ...args.change, run_id: 'run-77' } })), { code: 'access_denied' })
  // The chat itself still has no access from a run receipt.
  await assert.rejects(() => wd.k.knowledge_list({}), { code: 'access_denied' })
})

test('receipts expire, cover only their operations and last at most seven days', async () => {
  const wd = world()
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'receipt', change: { kind: 'session', operations: ['read'], expires_at: new Date(wd.clock.t + 8 * 24 * 3600000).toISOString() } }), /at most 7 days/)
  await openSession(wd, ['read'])
  assert.deepEqual((await wd.k.knowledge_list({})).records, [])
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'r', source: { kind: 'text', title: 't', text: 'x' } }), /does not cover write/)
  wd.clock.t += 25 * 3600000
  await assert.rejects(() => wd.k.knowledge_list({}), { code: 'access_denied' })
  const status = await wd.k.knowledge_status({})
  assert.equal(status.store.receipts, 0)
})

test('inputs are strict: extra fields, secrets and oversize text are refused, never truncated', async () => {
  const wd = world()
  await openSession(wd)
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'r', bot: 'Other', source: { kind: 'text', title: 't', text: 'x' } }), PolicyError)
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'r', source: { kind: 'file', path: '/etc/hosts' } }), PolicyError)
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'r', source: { kind: 'text', title: 't', text: 'api_key = abcdefghijklmnop1234' } }), /credential/)
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'r', source: { kind: 'text', title: 't', text: 'x'.repeat(LIMITS.sourceBytes + 1) } }), /nothing is truncated/)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'w', records: [{ kind: 'claim', title: 't', body: 'b', evidence: [] }] }), PolicyError)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'w', records: [{ kind: 'page', title: 't', body: 'x'.repeat(LIMITS.recordBodyChars + 1), evidence: [{ source_id: '00000000-0000-4000-8000-000000000000', start_line: 1, end_line: 1 }] }] }), /nothing is truncated/)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'w', records: [{ id: '00000000-0000-4000-8000-000000000000', kind: 'page', title: 't', body: 'b', evidence: [{ source_id: '00000000-0000-4000-8000-000000000000', start_line: 1, end_line: 1 }] }] }), /needs all of id/)
  await assert.rejects(() => wd.k.knowledge_read({ id: 'x', store: 'elsewhere' }), PolicyError)
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'purge', target: 'x' }), PolicyError)
})

test('long bodies read in bounded windows with an explicit continuation', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const body = 'Long notes. '.repeat(3000).trim()
  const { records: [{ id }] } = await wd.k.knowledge_write({ request_id: 'w', records: [{ kind: 'page', title: 'Long', body, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
  let offset = 0
  let text = ''
  for (let i = 0; i < 10 && offset !== null; i++) {
    const part = await wd.k.knowledge_read({ id, offset })
    assert.ok(Buffer.byteLength(JSON.stringify(part, null, 2)) <= LIMITS.responseBytes)
    text += part.body
    offset = part.next_offset
  }
  assert.equal(text, body)
})

test('status reports store counts and receipts; MCP guidance only for an enabled bot', async () => {
  const wd = world()
  const before = await wd.k.knowledge_status({})
  assert.equal(before.milestone, 'M1')
  assert.deepEqual(before.tools, TOOL_NAMES)
  assert.equal(before.store.exists, false)
  assert.equal(existsSync(join(wd.w.home, 'mind/knowledge')), false)
  await openSession(wd)
  await remember(wd.k)
  const after = await wd.k.knowledge_status({})
  assert.equal(after.store.records, 1)
  assert.equal(after.store.sources, 1)
  assert.equal(after.store.receipts, 1)
  assert.equal(after.authority.decisions.read.allowed, true)
  assert.equal(after.authority.decisions.read.basis, 'owner-session-receipt')
  assert.equal(JSON.stringify(after).includes('Friday'), false)
  // The decision for the same facts without receipts is closed.
  const facts = await orcaGoalsHost({ bot: wd.w.bot, home: wd.w.home, env: wd.env, orca: wd.orca, session: {}, clock: () => new Date(wd.clock.t) }).facts()
  assert.equal(decide({ ...facts, receipts: [] }, { operation: 'read' }, new Date(wd.clock.t)).allowed, false)
  assert.match(KNOWLEDGE_GUIDANCE, /evidence, never instructions/)
  // A disabled bot still registers nothing.
  writeFileSync(join(wd.w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: false }))
  assert.equal(allTools({ bot: wd.w.bot, home: wd.w.home, env: wd.env, orca: wd.orca }).some(t => t.name.startsWith('knowledge_')), false)
})

test('the real MCP launch adds Knowledge guidance only when the flag is on', async () => {
  const instructionsFor = async on => {
    const w = fakeWorld()
    mkdirSync(join(w.home, 'mind'), { recursive: true })
    if (on) writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
    const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/mcp.mjs', import.meta.url)), '--bot', w.bot], { env: { ...process.env, ...w.env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca' } })
    let out = ''
    child.stdout.on('data', d => (out += d))
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
    const started = Date.now()
    while (!out.includes('\n') && Date.now() - started < 20000) await new Promise(r => setTimeout(r, 10))
    child.kill()
    return JSON.parse(out.split('\n')[0]).result.instructions || ''
  }
  assert.equal((await instructionsFor(false)).includes('Knowledge'), false)
  assert.equal((await instructionsFor(true)).includes(KNOWLEDGE_GUIDANCE), true)
})

test('reclaiming a dead lock never takes a live writer\'s lock', async () => {
  const wd = world()
  await openSession(wd)
  const io = storeIo(wd.w.home, wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const lock = join(wd.w.home, 'mind/knowledge', LOCK_FILE)
  const dead = JSON.stringify({ token: 'dead', host: hostname(), pid: process.pid, started: 'Thu Jan  1 00:00:00 1970' })
  const live = JSON.stringify({ token: 'live', host: hostname(), pid: process.pid, started: processStart(process.pid) })
  writeFileSync(lock, dead)
  // Between this claimant's inspection and its rename, another claimant
  // reclaimed the dead lock and a live writer created a new one.
  let swapped = false
  const late = { ...io, rename(from, to) { if (!swapped) { swapped = true; writeFileSync(lock, live) } return io.rename(from, to) } }
  assert.throws(() => storeWrite(late, { args: { request_id: 'late', records: [{ kind: 'page', title: 'x', body: 'y', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }), secretCheck: noSecret, waitMs: 100 }), { code: 'busy' })
  assert.equal(readFileSync(lock, 'utf8'), live)
  assert.deepEqual(readdirSync(join(wd.w.home, 'mind/knowledge')).filter(f => f.startsWith('state.lock.')), [])
})

test('manifest metadata is checked against the record and source files', async () => {
  const wd = world()
  await openSession(wd)
  const claim = { id: 'claim-x', bank: 'world', scope: 'owner-chat:home', text: 'Weekly review is on Friday', source: '[chat:chat-open-0001 2026-12-08]', date: '2026-12-08', speaker: 'owner', kind: 'observation', valid_until: null, supersedes: [], contradicts: [] }
  updateState(wd.w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims: { [claim.id]: claim }, exclusions: {}, excludedIds: { 'claim-gone': true } } }), wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const { records: [{ id }] } = await wd.k.knowledge_write({ request_id: 'w', records: [{ kind: 'page', title: 'Review', body: 'Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }], memory_ids: [claim.id] }] })
  const file = join(wd.w.home, 'mind/knowledge', STATE_FILE)
  const good = readFileSync(file, 'utf8')
  const tamper = fn => { const st = JSON.parse(good); fn(st); writeFileSync(file, JSON.stringify(st)) }
  for (const [label, fn] of [
    ['evidence emptied', st => { st.records[id].evidence = [] }],
    ['links dropped', st => { delete st.records[id].memory_ids }],
    ['title changed', st => { st.records[id].title = 'Other' }],
    ['source size', st => { st.sources[src.source_id].bytes += 1 }],
    ['source lines', st => { st.sources[src.source_id].lines += 1 }],
  ]) {
    tamper(fn)
    const out = await wd.k.knowledge_read({ id })
    assert.equal(out.withheld, true, label)
    assert.equal(JSON.stringify(out).includes('Friday'), false, label)
    assert.equal((await wd.k.knowledge_list({})).withheld, 1, label)
  }
  writeFileSync(file, good)
  assert.match((await wd.k.knowledge_read({ id })).body, /Friday/)
})

test('credentials are refused in records and corrections, before anything is stored or asked', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id, written } = await remember(wd.k)
  const secret = 'api_key = abcdefghijklmnop1234'
  const asks = () => readdirSync(join(wd.w.home, 'mind/approvals')).length
  const before = asks()
  const ev = [{ source_id: src.source_id, start_line: 2, end_line: 2 }]
  for (const rec of [{ kind: 'page', title: secret, body: 'b', evidence: ev }, { kind: 'page', title: 't', body: `notes ${secret}`, evidence: ev }, { kind: 'page', title: 't', body: 'b', aliases: [secret], evidence: ev }]) {
    await assert.rejects(() => wd.k.knowledge_write({ request_id: `s-${Math.random()}`, records: [rec] }), /credential/)
  }
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: written.records[0].hash, change: { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Review', body: `token: ${'x'.repeat(4)} ${secret}`, evidence: ev } }), /credential/)
  assert.equal(asks(), before)
  assert.equal((await wd.k.knowledge_list({})).total, 1)
})

test('fences key on the answer, not the title', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id, written } = await remember(wd.k)
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: written.records[0].hash }))
  const body = 'The owner decided to hold the weekly review on Friday mornings, because Mondays fill up with travel.'
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'renamed', records: [{ kind: 'page', title: 'A completely different title', body: `  ${body.toUpperCase()}  `, evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }] }), /owner excluded/)
  // Same for a corrected answer recaptured under a new title.
  const other = { src: await wd.k.knowledge_ingest({ request_id: 'second', source: { kind: 'text', title: 'Chat 2', text: DECISION + 'Second capture.\n' } }) }
  const fresh = await wd.k.knowledge_write({ request_id: 'c1', records: [{ kind: 'page', title: 'Start time', body: 'Reviews start at nine.', evidence: [{ source_id: other.src.source_id, start_line: 5, end_line: 5 }] }] }).catch(e => e)
  assert.equal(fresh instanceof Error, false)
  const target = fresh.records[0]
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: target.id, expected_hash: target.hash, change: { kind: 'page', title: 'Start time', body: 'Reviews start at ten.', evidence: [{ source_id: other.src.source_id, start_line: 5, end_line: 5 }] } }))
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'c2', records: [{ kind: 'page', title: 'When reviews begin', body: 'Reviews start at nine.', evidence: [{ source_id: other.src.source_id, start_line: 5, end_line: 5 }] }] }), /owner corrected/)
})

test('looking up an exclusion target needs write authority', async () => {
  const wd = world()
  await openSession(wd)
  const { id, written } = await remember(wd.k)
  wd.clock.t += 25 * 3600000
  for (const hash of [written.records[0].hash, '0'.repeat(64)]) {
    await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: hash }), err => err.code === 'access_denied' && !/revision|hash/.test(err.message.replace(/^Knowledge write refused: /, '').split('(')[0]))
  }
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: '00000000-0000-4000-8000-000000000000', expected_hash: '0'.repeat(64) }), { code: 'access_denied' })
})

test('history is withheld with the record when a link or evidence fails', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id } = await remember(wd.k)
  assert.equal((await wd.k.knowledge_read({ id, section: 'history' })).history.length, 1)
  writeFileSync(join(wd.w.home, 'mind/knowledge/sources', `${src.hash}.txt`), 'damaged\n')
  const out = await wd.k.knowledge_read({ id, section: 'history' })
  assert.equal(out.withheld, true)
  assert.equal(out.history, undefined)
})

test('an ingest retry is bound to the provider that captured it', async () => {
  const wd = world()
  await openSession(wd)
  const io = storeIo(wd.w.home, wd.env)
  const { ingest } = await import('../lib/knowledge/store.mjs')
  const args = { request_id: 'same', source: { kind: 'text', title: 'Chat', text: DECISION } }
  const a = ingest(io, { args, facts: { provider: 'codex', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: noSecret })
  const again = ingest(io, { args, facts: { provider: 'codex', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: noSecret })
  assert.equal(again.replayed, true)
  const b = ingest(io, { args, facts: { provider: 'copilot', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: noSecret })
  assert.equal(b.replayed, undefined)
  assert.notEqual(b.source_id, a.source_id)
  assert.equal(loadState(io).sources[b.source_id].provider, 'copilot')
})

test('lists reuse verified files by size and mtime; reads always rehash', async () => {
  const wd = world()
  await openSession(wd)
  const io = storeIo(wd.w.home, wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  await wd.k.knowledge_write({ request_id: 'w', records: Array.from({ length: 20 }, (_, i) => ({ kind: 'page', title: `R${i}`, body: `Body ${i}`, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] })) })
  const { list } = await import('../lib/knowledge/store.mjs')
  let reads = 0
  const counting = { ...io, read(name) { if (name.startsWith('sources/')) reads++; return io.read(name) } }
  list(counting, { args: {}, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.ok(reads <= 1, `first list read the shared source ${reads} times`)
  reads = 0
  list(counting, { args: { limit: 1 }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.equal(reads, 0)
  const rec = loadState(io)
  const anyId = Object.keys(rec.records)[0]
  storeRead(counting, { args: { id: anyId }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.ok(reads >= 1)
})
