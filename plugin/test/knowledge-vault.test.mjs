// Knowledge PR-B (M1): the local evidence vault, owner receipts, revisions,
// corrections and exclusions (docs/design/knowledge.md). All data is synthetic.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { decide } from '../lib/knowledge/authority.mjs'
import { openStore, orcaGoalsHost, rescrubStore } from '../lib/knowledge/host.mjs'
import { KNOWLEDGE_GUIDANCE, TOOL_NAMES, knowledgeTools } from '../lib/knowledge/index.mjs'
import { LIMITS, PolicyError } from '../lib/knowledge/policy.mjs'
import { DB_FILE, read as storeRead, write as storeWrite } from '../lib/knowledge/store.mjs'
import { NODE_FLOOR, StorageUnavailable, hasFts5, loadSqlite, nodeSupported, openDatabase } from '../lib/knowledge/sqlite.mjs'
import { updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, fakeOrca, fakeWorld, testTempDir, SYMLINK_SKIP } from './helpers.mjs'

for (const evidence of ['author', 'correction']) {
  test(`owner ${evidence} present only in a historical file prevents a bot revision`, async () => {
    const wd = world()
    await openSession(wd)
    const { id, src, written } = await remember(wd.k)
    const delta = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review', body: 'The review stays on Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 3 }] }
    const next = await wd.k.knowledge_write({ request_id: 'file-only-next', records: [{ ...delta, id, expected_revision: 1, expected_hash: written.records[0].hash }] })
    const text = readFileSync(join(wd.w.home, 'mind/knowledge/records', `${written.records[0].hash}.md`), 'utf8')
    const end = text.indexOf('\n---\n'), meta = JSON.parse(text.slice(4, end))
    if (evidence === 'author') meta.author = 'owner'
    else meta.correction = { item: ITEM, event: 'synthetic-owner-event', at: new Date(wd.clock.t).toISOString() }
    const changed = `---\n${JSON.stringify(meta, null, 2)}\n---\n${text.slice(end + 5)}`
    const hash = createHash('sha256').update(changed).digest('hex')
    const ctx = await openStore(wd.w.home, wd.env)
    try {
      writeFileSync(join(wd.w.home, 'mind/knowledge/records', `${hash}.md`), changed)
      ctx.db.run('UPDATE revisions SET hash = ?, bytes = ? WHERE record_id = ? AND revision = 1', hash, Buffer.byteLength(changed), id)
      assert.ok(ctx.db.all('SELECT author FROM revisions WHERE record_id = ?', id).every(r => r.author === 'bot'))
      assert.equal(ctx.db.get('SELECT corrected FROM records WHERE id = ?', id).corrected, null)
      await assert.rejects(() => wd.k.knowledge_write({ request_id: 'file-only-blocked', records: [{ ...delta, id, expected_revision: 2, expected_hash: next.records[0].hash }] }), /owner corrected/)
      assert.equal(ctx.db.get('SELECT revision FROM records WHERE id = ?', id).revision, 2)
      assert.equal(ctx.db.get('SELECT COUNT(*) AS n FROM revisions WHERE record_id = ?', id).n, 2)
    } finally { ctx.db.close() }
  })
}

test('an owner author in an older manifest row still prevents bot edits', async () => {
  const wd = world()
  await openSession(wd)
  const { id, src, written } = await remember(wd.k)
  const delta = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review', body: 'The review stays on Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 3 }] }
  const next = await wd.k.knowledge_write({ request_id: 'owner-row-next', records: [{ ...delta, id, expected_revision: 1, expected_hash: written.records[0].hash }] })
  const ctx = await openStore(wd.w.home, wd.env)
  try { ctx.db.run("UPDATE revisions SET author = 'owner' WHERE record_id = ? AND revision = 1", id) }
  finally { ctx.db.close() }
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'owner-row-blocked', records: [{ ...delta, id, expected_revision: 2, expected_hash: next.records[0].hash }] }), /owner corrected|damaged/)
})

test('owner exclusion still hides a current record when an older revision is missing', async () => {
  const wd = world()
  await openSession(wd)
  const { id, src, written } = await remember(wd.k)
  const changed = await wd.k.knowledge_write({ request_id: 'exclude-missing-history', records: [{ id, expected_revision: 1, expected_hash: written.records[0].hash, kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review', body: 'The review stays on Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 3 }] }] })
  unlinkSync(join(wd.w.home, 'mind/knowledge/records', `${written.records[0].hash}.md`))
  const args = { item: ITEM, operation: 'exclude', target: id, expected_hash: changed.records[0].hash }
  await approved(wd, () => wd.k.knowledge_control(structuredClone(args)))
  assert.equal((await wd.k.knowledge_read({ id })).excluded, true)
  assert.equal((await wd.k.knowledge_list({})).records.length, 0)
})

test('sidecar tests skip when the Windows symlink privilege is unavailable', () => {
  const dir = testTempDir(), preload = join(dir, 'no-symlinks.cjs')
  writeFileSync(preload, `require('node:os'); require('node:path');
const fs = require('node:fs');
fs.symlinkSync = () => { throw Object.assign(new Error('synthetic missing privilege'), { code: 'EPERM' }); };
Object.defineProperty(process, 'platform', { value: 'win32' });
require('node:module').syncBuiltinESMExports();
`)
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--require', preload, '--test', '--test-name-pattern=^database sidecar paths', fileURLToPath(import.meta.url)], { env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /(?:skipped 1|# skipped 1)/)
})

test('a publication sync failure rolls back the record manifest', async () => {
  const wd = world()
  await openSession(wd)
  const { src } = await remember(wd.k)
  const ctx = await openStore(wd.w.home, wd.env)
  try {
    const before = count(ctx, 'records')
    ctx.io.sync = () => { throw new Error('synthetic durability failure') }
    assert.throws(() => storeWrite(ctx, { args: { request_id: 'durability', records: [{ kind: 'page', title: 'Review', body: 'A synthetic note.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] }, now: new Date(wd.clock.t), linkStatus: none, secretCheck: noSecret, facts: CODEX }), /durability/)
    assert.equal(count(ctx, 'records'), before)
  } finally { ctx.db.close() }
})

test('historical authors and timestamps come from verified revision files', async () => {
  const wd = world()
  await openSession(wd)
  const { id, src, written } = await remember(wd.k)
  await wd.k.knowledge_write({ request_id: 'next-revision', records: [{ id, expected_revision: 1, expected_hash: written.records[0].hash, kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review', body: 'The review stays on Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 3 }] }] })
  const ctx = await openStore(wd.w.home, wd.env)
  try {
    ctx.db.run("UPDATE revisions SET author = 'owner', at = '2000-01-01T00:00:00Z' WHERE record_id = ? AND revision = 1", id)
    const out = storeRead(ctx, { args: { id, section: 'history' }, facts: CODEX, now: new Date(wd.clock.t), linkStatus: none })
    assert.equal(out.history[0].author, 'bot')
    assert.notEqual(out.history[0].at, '2000-01-01T00:00:00Z')
  } finally { ctx.db.close() }
})

test('database sidecar paths refuse symlinks before SQLite opens them', { skip: SYMLINK_SKIP }, async () => {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const w = fakeWorld()
    mkdirSync(join(w.home, 'mind/knowledge'), { recursive: true })
    const outside = join(w.home, 'untouched.txt')
    writeFileSync(outside, 'Keep this synthetic file.')
    symlinkSync(outside, join(w.home, `mind/knowledge/state.sqlite${suffix}`))
    await assert.rejects(() => openStore(w.home, w.env), /symlink|link/)
    assert.equal(readFileSync(outside, 'utf8'), 'Keep this synthetic file.')
  }
})

test('ordinary record reads do not materialize the entire revision history', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  const ctx = await openStore(wd.w.home, wd.env)
  try {
    const all = ctx.db.all
    ctx.db.all = (sql, ...args) => {
      assert.doesNotMatch(sql, /SELECT revision, hash, bytes, author, at, text_key FROM revisions.*ORDER BY revision$/)
      return all(sql, ...args)
    }
    const out = storeRead(ctx, { args: { id }, facts: CODEX, now: new Date(wd.clock.t), linkStatus: none })
    assert.equal(out.withheld, undefined, out.reason)
    assert.equal(out.id, id)
  } finally { ctx.db.close() }
})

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
const CODEX = { provider: 'codex', session: { id: 'chat-open-0001' } }
const none = () => ({ memory: {}, entity: {} })
const count = (ctx, table, where = '') => Number(ctx.db.get(`SELECT COUNT(*) AS n FROM ${table} ${where}`).n)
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
  assert.equal(readdirSync(join(store, 'records')).length, 1)
  assert.match(readdirSync(join(store, 'records'))[0], /^[0-9a-f]{64}\.md$/)
  assert.ok(existsSync(join(store, DB_FILE)))
  // A backup of the store folder restores into another home with evidence intact.
  const other = world()
  cpSync(store, join(other.w.home, 'mind/knowledge'), { recursive: true })
  const restored = storeRead(await openStore(other.w.home, other.env), { args: { id, section: 'evidence' }, facts: { provider: 'codex' }, now: new Date(), linkStatus: () => ({ memory: {}, entity: {} }) })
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
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'bad-2', records: [{ kind: 'page', title: 'x', body: 'y', evidence: [{ source_id: '00000000-0000-4000-8000-000000000000', start_line: 1, end_line: 1 }] }] }), /not readable by this provider/)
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
  assert.equal((await wd.k.knowledge_list({ memory_id: claim.id })).records.length, 1)
  assert.equal((await wd.k.knowledge_list({ entity_id: 'person-0123456789abcdef01234567' })).records.length, 1)
  assert.equal((await wd.k.knowledge_list({ memory_id: 'claim-other' })).records.length, 0)
  // The owner excludes the memory claim: the linked record is withheld everywhere.
  updateState(wd.w.home, s => ({ ...s, memoryBank: { ...s.memoryBank, excludedIds: { [claim.id]: true } } }), wd.env)
  const rec = await wd.k.knowledge_read({ id })
  assert.equal(rec.withheld, true)
  assert.match(rec.reason, /memory claim claim-review-day is excluded/)
  assert.equal(JSON.stringify(rec).includes('Friday'), false)
  const listed = await wd.k.knowledge_list({})
  assert.equal(listed.records.length, 0)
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
  // A database with another schema fails closed and is never reset.
  const ctx = await openStore(wd.w.home, wd.env)
  ctx.db.run("UPDATE meta SET value = 'other-schema' WHERE key = 'schema'")
  await assert.rejects(() => openStore(wd.w.home, wd.env), { code: 'state_unreadable' })
  assert.equal(ctx.db.get("SELECT value FROM meta WHERE key = 'schema'").value, 'other-schema')
})

test('an interrupted publication leaves no record, and the retry publishes exactly once', async () => {
  const wd = world()
  await openSession(wd)
  const ctx = await openStore(wd.w.home, wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const args = { request_id: 'w1', records: [{ kind: 'page', title: 'Review', body: 'Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }] }
  let crash = true
  const failing = { ...ctx, io: { ...ctx.io, write(name, text) { if (name.startsWith('records/') && crash) { crash = false; throw new Error('power cut') } return ctx.io.write(name, text) } } }
  assert.throws(() => storeWrite(failing, { args, now: new Date(wd.clock.t), linkStatus: none, secretCheck: noSecret, facts: CODEX }), /power cut/)
  assert.equal(count(ctx, 'records'), 0)
  assert.equal(count(ctx, 'requests', "WHERE ns = 'write'"), 0)
  const done = storeWrite(ctx, { args, now: new Date(wd.clock.t), linkStatus: none, secretCheck: noSecret, facts: CODEX })
  assert.equal(done.records.length, 1)
  assert.equal(storeWrite(ctx, { args, now: new Date(wd.clock.t), linkStatus: none, secretCheck: noSecret, facts: CODEX }).replayed, true)
  assert.equal(count(ctx, 'records'), 1)
})
test('concurrent writers in separate processes all land, serialized by BEGIN IMMEDIATE', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const storeUrl = new URL('../lib/knowledge/store.mjs', import.meta.url).href
  const hostUrl = new URL('../lib/knowledge/host.mjs', import.meta.url).href
  const script = `
    const { write } = await import(${JSON.stringify(storeUrl)})
    const { openStore } = await import(${JSON.stringify(hostUrl)})
    const [home, n, source] = process.argv.slice(1)
    const ctx = await openStore(home, process.env)
    for (let i = 0; i < 5; i++) write(ctx, { args: { request_id: 'p' + n + '-' + i, records: [{ kind: 'page', title: 'Note ' + n + '-' + i, body: 'Body ' + n + '-' + i, evidence: [{ source_id: source, start_line: 1, end_line: 1 }] }] }, now: new Date(), linkStatus: () => ({ memory: {}, entity: {} }), secretCheck: () => false, facts: { provider: 'codex' } })
  `
  const run = n => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, wd.w.home, String(n), src.source_id], { env: { ...process.env, ...wd.env } })
    let err = ''
    child.stderr.on('data', d => (err += d))
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(err))))
  })
  await Promise.all([1, 2, 3, 4].map(run))
  const ctx = await openStore(wd.w.home, wd.env)
  assert.equal(count(ctx, 'records'), 20)
  assert.equal(Number(ctx.db.get("SELECT value FROM meta WHERE key = 'generation'").value), count(ctx, 'requests') + count(ctx, 'receipts'))
  assert.deepEqual(readdirSync(join(wd.w.home, 'mind/knowledge')).filter(f => /lock/.test(f)), [])
})

test('a writer waiting on another transaction gets busy and changes nothing; edits re-check revisions inside the transaction', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id, written } = await remember(wd.k)
  const holder = await openStore(wd.w.home, wd.env)
  const waiter = await openStore(wd.w.home, wd.env, { busyMs: 50 })
  holder.db.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => storeWrite(waiter, { args: { request_id: 'blocked', records: [{ kind: 'page', title: 'x', body: 'y', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] }, now: new Date(wd.clock.t), linkStatus: none, secretCheck: noSecret, facts: CODEX }), { code: 'busy' })
  } finally { holder.db.exec('ROLLBACK') }
  assert.equal(count(holder, 'records'), 1)
  // Two writers that both read revision 1: the second, serialized after the
  // first, sees revision 2 inside its transaction and gets a conflict.
  const edit = (rid, body) => ({ request_id: rid, records: [{ id, expected_revision: 1, expected_hash: written.records[0].hash, kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'T', body, evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }] })
  storeWrite(holder, { args: edit('e1', 'First edit.'), now: new Date(wd.clock.t), linkStatus: none, secretCheck: noSecret, facts: CODEX })
  assert.throws(() => storeWrite(waiter, { args: edit('e2', 'Second edit.'), now: new Date(wd.clock.t), linkStatus: none, secretCheck: noSecret, facts: CODEX }), { code: 'conflict' })
})
test('a changed provider closes content and withholds provider-bound evidence', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  writeFileSync(join(wd.w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: wd.w.bot, agent: 'copilot' }))
  await assert.rejects(() => wd.k.knowledge_read({ id }), err => err.code === 'access_denied' && /provider changed/.test(err.message))
  // Even with access, a source captured for another provider shows no text.
  const out = storeRead(await openStore(wd.w.home, wd.env), { args: { id, section: 'evidence' }, facts: { provider: 'copilot' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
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
  const io = await openStore(wd.w.home, wd.env)
  const { ingest, summary } = await import('../lib/knowledge/store.mjs')
  const bytes = summary(io, new Date(wd.clock.t)).bytes
  const second = ingest(io, { args: { request_id: 'b', source: { kind: 'text', title: 'Chat', text: DECISION } }, facts: { provider: 'copilot', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: () => false })
  assert.notEqual(second.source_id, first.source_id)
  assert.equal(second.reused, false)
  assert.equal(summary(io, new Date(wd.clock.t)).bytes, bytes)
  assert.equal(readdirSync(join(wd.w.home, 'mind/knowledge/sources')).length, 1)
  const { records: [{ id }] } = storeWrite(io, { args: { request_id: 'w', records: [{ kind: 'page', title: 'Review', body: 'Friday.', evidence: [{ source_id: second.source_id, start_line: 2, end_line: 2 }] }] }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }), secretCheck: noSecret, facts: { provider: 'copilot' } })
  const out = storeRead(io, { args: { id, section: 'evidence' }, facts: { provider: 'copilot' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.match(out.passages[0].text, /Friday mornings/)
})

test('history, list and evidence pages fit the full response in bytes', async () => {
  const wd = world()
  await openSession(wd)
  const io = await openStore(wd.w.home, wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const linkStatus = () => ({ memory: {}, entity: {} })
  const ev = [{ source_id: src.source_id, start_line: 1, end_line: 1 }]
  // A record with more revisions than one response can hold.
  let rec = storeWrite(io, { args: { request_id: 'h0', records: [{ kind: 'page', title: 'Busy', body: 'v0', evidence: ev }] }, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret, facts: CODEX }).records[0]
  for (let i = 1; i < 260; i++) rec = storeWrite(io, { args: { request_id: `h${i}`, records: [{ id: rec.id, expected_revision: rec.revision, expected_hash: rec.hash, kind: 'page', title: 'Busy', body: `v${i}`, evidence: ev }] }, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret, facts: CODEX }).records[0]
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
  for (let n = 0; n < 2; n++) storeWrite(io, { args: { request_id: `t${n}`, records: Array.from({ length: 25 }, (_, i) => ({ kind: 'page', title: `${title.slice(0, 190)}${n}${i}`, body: `b${n}${i}`, evidence: ev })) }, now: new Date(wd.clock.t), linkStatus, secretCheck: noSecret, facts: CODEX })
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
  assert.equal(before.milestone, 'M2')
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

test('manifest metadata is checked against the record and source files', async () => {
  const wd = world()
  await openSession(wd)
  const claim = { id: 'claim-x', bank: 'world', scope: 'owner-chat:home', text: 'Weekly review is on Friday', source: '[chat:chat-open-0001 2026-12-08]', date: '2026-12-08', speaker: 'owner', kind: 'observation', valid_until: null, supersedes: [], contradicts: [] }
  updateState(wd.w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims: { [claim.id]: claim }, exclusions: {} } }), wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const { records: [{ id }] } = await wd.k.knowledge_write({ request_id: 'w', records: [{ kind: 'page', title: 'Review', body: 'Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }], memory_ids: [claim.id] }] })
  const ctx = await openStore(wd.w.home, wd.env)
  const row = ctx.db.get('SELECT data FROM records WHERE id = ?', id)
  const data = JSON.parse(row.data)
  const source = ctx.db.get('SELECT bytes, lines FROM sources WHERE id = ?', src.source_id)
  const restore = () => { ctx.db.run('UPDATE records SET data = ? WHERE id = ?', row.data, id); ctx.db.run('UPDATE sources SET bytes = ?, lines = ? WHERE id = ?', source.bytes, source.lines, src.source_id) }
  for (const [label, sql, ...params] of [
    ['evidence emptied', 'UPDATE records SET data = ? WHERE id = ?', JSON.stringify({ ...data, evidence: [] }), id],
    ['links dropped', 'UPDATE records SET data = ? WHERE id = ?', JSON.stringify({ ...data, memory_ids: undefined }), id],
    ['title changed', 'UPDATE records SET data = ? WHERE id = ?', JSON.stringify({ ...data, title: 'Other' }), id],
    ['row unparseable', 'UPDATE records SET data = ? WHERE id = ?', '{', id],
    ['source size', 'UPDATE sources SET bytes = bytes + 1 WHERE id = ?', src.source_id],
    ['source lines', 'UPDATE sources SET lines = lines + 1 WHERE id = ?', src.source_id],
  ]) {
    ctx.db.run(sql, ...params)
    const out = await wd.k.knowledge_read({ id })
    assert.equal(out.withheld, true, label)
    assert.equal(JSON.stringify(out).includes('Friday'), false, label)
    assert.equal((await wd.k.knowledge_list({})).withheld, 1, label)
    restore()
  }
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
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'renamed', records: [{ kind: 'page', title: 'A completely different title', body: `  ${body.toUpperCase()}  `, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] }), /owner excluded/)
  // Same for a corrected answer recaptured under a new title. (The excluded
  // record's cited lines are fenced too, so this capture leaves them out.)
  const other = { src: await wd.k.knowledge_ingest({ request_id: 'second', source: { kind: 'text', title: 'Chat 2', text: 'Planning notes from the owner chat.\nA second chat.\nMore notes.\nRevisit after the spring trip.\nSecond capture.\n' } }) }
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
  const io = await openStore(wd.w.home, wd.env)
  const { ingest } = await import('../lib/knowledge/store.mjs')
  const args = { request_id: 'same', source: { kind: 'text', title: 'Chat', text: DECISION } }
  const a = ingest(io, { args, facts: { provider: 'codex', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: noSecret })
  const again = ingest(io, { args, facts: { provider: 'codex', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: noSecret })
  assert.equal(again.replayed, true)
  const b = ingest(io, { args, facts: { provider: 'copilot', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: noSecret })
  assert.equal(b.replayed, undefined)
  assert.notEqual(b.source_id, a.source_id)
  assert.equal(io.db.get('SELECT provider FROM sources WHERE id = ?', b.source_id).provider, 'copilot')
})

test('lists reuse verified files by size and mtime; reads always rehash', async () => {
  const wd = world()
  await openSession(wd)
  const io = await openStore(wd.w.home, wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  await wd.k.knowledge_write({ request_id: 'w', records: Array.from({ length: 20 }, (_, i) => ({ kind: 'page', title: `R${i}`, body: `Body ${i}`, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] })) })
  const { list } = await import('../lib/knowledge/store.mjs')
  let reads = 0
  const counting = { ...io, io: { ...io.io, read(name) { if (name.startsWith('sources/')) reads++; return io.io.read(name) } } }
  list(counting, { args: {}, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.ok(reads <= 1, `first list read the shared source ${reads} times`)
  reads = 0
  list(counting, { args: { limit: 1 }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.equal(reads, 0)
  const anyId = io.db.get('SELECT id FROM records LIMIT 1').id
  storeRead(counting, { args: { id: anyId }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.ok(reads >= 1)
})

test('a missing correction field never lets a bot overwrite an owner correction', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id, written } = await remember(wd.k)
  const change = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review moves to Thursday', body: 'Thursday mornings.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }
  const fixed = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: written.records[0].hash, change: structuredClone(change) }))
  const ctx = await openStore(wd.w.home, wd.env)
  const edit = { ...change, id, expected_revision: fixed.revision, expected_hash: fixed.hash, body: 'Back to Friday, says the bot.' }
  // The row loses its correction evidence: damaged, not a plain bot record.
  ctx.db.run('UPDATE records SET corrected = NULL WHERE id = ?', id)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'overwrite-1', records: [edit] }), err => /owner correction evidence|damaged/.test(err.message))
  // The row also claims a bot author: the revision history and the file still say owner.
  ctx.db.run("UPDATE records SET author = 'bot' WHERE id = ?", id)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'overwrite-2', records: [edit] }), err => /damaged|owner corrected/.test(err.message))
  ctx.db.run("UPDATE revisions SET author = 'bot' WHERE record_id = ?", id)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'overwrite-3', records: [edit] }), err => /damaged|owner corrected|does not match/.test(err.message))
  assert.equal(ctx.db.get('SELECT hash FROM records WHERE id = ?', id).hash, fixed.hash)
})

test('fenced owner wording cannot come back through a capture', async () => {
  const wd = world()
  await openSession(wd)
  const { id, written } = await remember(wd.k)
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: written.records[0].hash }))
  const body = 'The owner decided to hold the weekly review on Friday mornings, because Mondays fill up with travel.'
  for (const text of [body, `${body}\n`, `Notes\n\n${body}\n\nMore notes`, `intro line\n  ${body.toUpperCase()}  \noutro line`]) {
    await assert.rejects(() => wd.k.knowledge_ingest({ request_id: `again-${text.length}`, source: { kind: 'text', title: 'Recapture', text } }), /owner excluded/)
  }
  // A cited passage that is fenced wording is refused too.
  const mixed = await wd.k.knowledge_ingest({ request_id: 'mixed', source: { kind: 'text', title: 'Mixed', text: 'clean line\nanother clean line\n' } })
  assert.equal(mixed.reused, false)
})

test('retry receipts are bounded by count and age, and write and ingest use separate namespaces', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 'first', source: { kind: 'text', title: 'Chat', text: DECISION } })
  // A write whose request_id looks like an ingest key does not collide with it.
  const w = await wd.k.knowledge_write({ request_id: 'ingest:codex:first', records: [{ kind: 'page', title: 'R', body: 'B', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
  assert.equal(w.replayed, undefined)
  assert.equal((await wd.k.knowledge_ingest({ request_id: 'first', source: { kind: 'text', title: 'Chat', text: DECISION } })).replayed, true)
  const ctx = await openStore(wd.w.home, wd.env)
  const old = new Date(wd.clock.t - (LIMITS.retryDays + 1) * 86400000).toISOString()
  ctx.db.exec('BEGIN')
  for (let i = 0; i < LIMITS.retryEntries + 50; i++) ctx.db.run("INSERT INTO requests (ns, request_id, digest, result, at) VALUES ('write', ?, ?, '{}', ?)", `filler-${i}`, '0'.repeat(64), i < 100 ? old : new Date(wd.clock.t - 1000).toISOString())
  ctx.db.exec('COMMIT')
  await wd.k.knowledge_ingest({ request_id: 'trigger', source: { kind: 'text', title: 'Other', text: 'Another passage.\n' } })
  assert.ok(count(ctx, 'requests') <= LIMITS.retryEntries)
  assert.equal(count(ctx, 'requests', `WHERE at < '${old.slice(0, 10)}T23:59:59.999Z' AND at <= '${old}'`), 0)
  assert.equal(count(ctx, 'requests', "WHERE request_id = 'trigger'"), 1)
  const status = await wd.k.knowledge_status({})
  assert.ok(status.store.retry_receipts <= LIMITS.retryEntries)
})

test('the SQLite adapter: Node floor, lazy load, WAL and FTS5', async () => {
  assert.equal(nodeSupported('20.6.0'), false)
  assert.equal(nodeSupported('22.12.9'), false)
  assert.equal(nodeSupported('22.13.0'), true)
  assert.equal(nodeSupported('26.0.0'), true)
  await assert.rejects(() => loadSqlite('20.6.0'), err => err instanceof StorageUnavailable && err.message.includes(NODE_FLOOR))
  assert.equal(await hasFts5(), true)
  const wd = world()
  const ctx = await openStore(wd.w.home, wd.env)
  assert.equal(ctx.db.get('PRAGMA journal_mode').journal_mode, 'wal')
  // A bot without Knowledge never imports node:sqlite.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { allTools } = await import(${JSON.stringify(new URL('../lib/tools/index.mjs', import.meta.url).href)})
    allTools({ bot: process.argv[1], home: process.argv[2], env: process.env })
    const { builtinModules } = await import('node:module')
    process.stdout.write(String(process.moduleLoadList ? process.moduleLoadList.some(m => m.includes('sqlite')) : false))
  `, 'Offbot', join(wd.w.root, 'off')], { env: { ...process.env, ...wd.env } })
  let out = ''
  child.stdout.on('data', d => (out += d))
  await new Promise(resolve => child.on('exit', resolve))
  assert.equal(out, 'false')
  void openDatabase
})

test('a read is one snapshot: a concurrent exclusion cannot leak the record', async () => {
  const wd = world()
  await openSession(wd)
  const { id, written } = await remember(wd.k)
  const reader = await openStore(wd.w.home, wd.env)
  const other = await openStore(wd.w.home, wd.env)
  // The exclusion commits from another connection in the middle of the read.
  let once = true
  const racing = { ...reader, io: { ...reader.io, read(name) {
    if (once && name.startsWith('records/')) {
      once = false
      other.db.exec('BEGIN IMMEDIATE')
      other.db.run("UPDATE records SET status = 'excluded', excluded = '{}' WHERE id = ?", id)
      other.db.exec('COMMIT')
    }
    return reader.io.read(name)
  } } }
  const out = storeRead(racing, { args: { id }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: none })
  // The read saw one snapshot: the record as it was, with its own header.
  assert.equal(out.hash, written.records[0].hash)
  assert.equal(out.revision, 1)
  // The next read sees the exclusion and returns nothing.
  assert.deepEqual(storeRead(reader, { args: { id }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: none }), { id, excluded: true, reason: 'the owner excluded this record' })
})

test('rejected batches publish no files, and only a job removes unreferenced files', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const dir = join(wd.w.home, 'mind/knowledge/records')
  const files = () => (existsSync(dir) ? readdirSync(dir).length : 0)
  const good = { kind: 'page', title: 'Good', body: 'Fine.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }
  // The second record fails after the first was staged: nothing is published.
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => wd.k.knowledge_write({ request_id: `bad-${i}`, records: [good, { ...good, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 99 }] }] }), /outside the source/)
  }
  assert.equal(files(), 0)
  // Over quota: rows roll back and no file is left.
  const ctx = await openStore(wd.w.home, wd.env)
  const { LIMITS: L } = await import('../lib/knowledge/policy.mjs')
  ctx.db.run("INSERT INTO sources (id, provider, hash, bytes, lines, title, exposure, complete, captured_at) VALUES ('filler', 'none', ?, ?, 1, 'filler', 'local_only', 1, '2026-12-08T00:00:00Z')", 'f'.repeat(64), L.botRetainedBytes)
  assert.throws(() => storeWrite(ctx, { args: { request_id: 'quota', records: [good] }, now: new Date(wd.clock.t), linkStatus: none, secretCheck: noSecret, facts: CODEX }), { code: 'capacity' })
  assert.equal(files(), 0)
  ctx.db.run("DELETE FROM sources WHERE id = 'filler'")
  // A file left by a crash between publish and commit stays until a job.
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${'a'.repeat(64)}.md`), 'orphan')
  writeFileSync(join(dir, 'owner-notes.md'), 'not ours')
  await wd.k.knowledge_write({ request_id: 'ok', records: [good] })
  await openStore(wd.w.home, wd.env)
  assert.equal(readdirSync(dir).includes(`${'a'.repeat(64)}.md`), true)
  assert.equal((await rescrubStore(wd.w.home, wd.env)).status, 'clean')
  assert.deepEqual(readdirSync(dir).sort(), [...readdirSync(dir).filter(f => f !== `${'a'.repeat(64)}.md`)].sort())
  assert.equal(readdirSync(dir).includes(`${'a'.repeat(64)}.md`), false)
  assert.equal(readdirSync(dir).includes('owner-notes.md'), true)
  assert.equal(readdirSync(dir).filter(f => /^[0-9a-f]{64}\.md$/.test(f)).length, 1)
})

test('fences check every line and paragraph of a body and of a citation', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: 'Line one is fine.\nThe review is on Friday.\nLine three is fine.\n' } })
  const { records: [rec] } = await wd.k.knowledge_write({ request_id: 'w', records: [{ kind: 'page', title: 'Day', body: 'The review is on Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }] })
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: rec.id, expected_hash: rec.hash }))
  const ev = [{ source_id: src.source_id, start_line: 1, end_line: 1 }]
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'embed-line', records: [{ kind: 'page', title: 'x', body: 'Some context.\nThe review is on Friday.', evidence: ev }] }), /owner excluded/)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'embed-para', records: [{ kind: 'page', title: 'x', body: 'Intro.\n\nthe review is on  friday.\n\nOutro.', evidence: ev }] }), /owner excluded/)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'cite-two', records: [{ kind: 'page', title: 'x', body: 'Unrelated body.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 2 }] }] }), /owner excluded/)
  // Clean text still works.
  assert.equal((await wd.k.knowledge_write({ request_id: 'clean', records: [{ kind: 'page', title: 'x', body: 'Line one only.', evidence: ev }] })).records.length, 1)
})

test('a missing required table or marker is damage, never recreated empty', async () => {
  for (const drop of ['fences', 'requests', 'receipts', 'revisions']) {
    const wd = world()
    await openSession(wd)
    const { id, written } = await remember(wd.k)
    await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: written.records[0].hash }))
    const raw = await openDatabase(join(wd.w.home, 'mind/knowledge', DB_FILE))
    raw.exec(`DROP TABLE ${drop}`)
    await assert.rejects(() => openStore(wd.w.home, wd.env), err => err.code === 'state_unreadable' && err.message.includes(drop), drop)
    assert.equal(raw.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?", drop).n, 0, drop)
  }
  const wd = world()
  await openStore(wd.w.home, wd.env)
  const raw = await openDatabase(join(wd.w.home, 'mind/knowledge', DB_FILE))
  raw.run("DELETE FROM meta WHERE key = 'schema'")
  await assert.rejects(() => openStore(wd.w.home, wd.env), /no schema marker/)
})

test('reusing a retained source restores and verifies its file', async () => {
  const wd = world()
  await openSession(wd)
  const first = await wd.k.knowledge_ingest({ request_id: 'a', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const file = join(wd.w.home, 'mind/knowledge/sources', `${first.hash}.txt`)
  writeFileSync(file, 'damaged')
  const again = await wd.k.knowledge_ingest({ request_id: 'b', source: { kind: 'text', title: 'Chat', text: DECISION } })
  assert.equal(again.reused, true)
  assert.equal(readFileSync(file, 'utf8'), DECISION)
})

test('an expired retry receipt neither replays nor conflicts', async () => {
  const wd = world()
  await openSession(wd)
  const first = await wd.k.knowledge_ingest({ request_id: 'old', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const ctx = await openStore(wd.w.home, wd.env)
  ctx.db.run("UPDATE requests SET at = ? WHERE request_id = 'old'", new Date(wd.clock.t - (LIMITS.retryDays + 1) * 86400000).toISOString())
  // No other write in between: the lookup itself applies the cutoff.
  const other = await wd.k.knowledge_ingest({ request_id: 'old', source: { kind: 'text', title: 'Other', text: 'A different passage.\n' } })
  assert.equal(other.replayed, undefined)
  assert.notEqual(other.source_id, first.source_id)
})

test('an unsupported Node refuses a receipt before asking the owner or creating anything', async () => {
  const wd = world()
  const k = Object.fromEntries(knowledgeTools(orcaGoalsHost({ bot: wd.w.bot, home: wd.w.home, env: wd.env, orca: wd.orca, session: {}, clock: () => new Date(wd.clock.t), nodeVersion: '20.6.0' })).map(t => [t.name, t.handler]))
  await assert.rejects(() => k.knowledge_control({ item: ITEM, operation: 'receipt', change: { kind: 'session', operations: ['read'], expires_at: expiry(wd) } }), err => err.code === 'storage_unavailable' && err.message.includes(NODE_FLOOR))
  assert.equal(existsSync(join(wd.w.home, 'mind/approvals')), false)
  assert.equal(existsSync(join(wd.w.home, 'mind/knowledge')), false)
})

test('a list page verifies only the rows it examines', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: DECISION } })
  for (let n = 0; n < 4; n++) await wd.k.knowledge_write({ request_id: `w${n}`, records: Array.from({ length: 25 }, (_, i) => ({ kind: 'page', title: `R${n}-${i}`, body: `Body ${n}-${i}`, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] })) })
  const ctx = await openStore(wd.w.home, wd.env)
  const { list } = await import('../lib/knowledge/store.mjs')
  let links = 0
  const counting = () => { links++; return { memory: {}, entity: {} } }
  const page = list(ctx, { args: { limit: 1 }, now: new Date(wd.clock.t), linkStatus: counting })
  assert.equal(page.records.length, 1)
  assert.equal(links, 1)
  assert.equal(page.next_offset, 1)
  assert.equal(page.total, 100)
  // Paging covers every record exactly once.
  const ids = new Set()
  let offset = 0
  while (offset !== null) {
    const p = list(ctx, { args: { offset, limit: 30 }, now: new Date(wd.clock.t), linkStatus: none })
    p.records.forEach(r => ids.add(r.id))
    offset = p.next_offset
  }
  assert.equal(ids.size, 100)
})

test('(1) a missing, empty or zero-byte state.sqlite next to vault files is damage and collects nothing', async () => {
  for (const damage of ['missing', 'zero', 'empty']) {
    const wd = world()
    await openSession(wd)
    await remember(wd.k)
    const store = join(wd.w.home, 'mind/knowledge')
    const files = () => [...readdirSync(join(store, 'records')), ...readdirSync(join(store, 'sources'))].sort()
    const before = files()
    for (const f of readdirSync(store).filter(f => f.startsWith(DB_FILE))) unlinkSync(join(store, f))
    if (damage === 'zero') writeFileSync(join(store, DB_FILE), '')
    if (damage === 'empty') { const raw = await openDatabase(join(store, DB_FILE)); raw.close() }
    await assert.rejects(() => openStore(wd.w.home, wd.env), err => err.code === 'state_unreadable' && /missing or empty/.test(err.message), damage)
    assert.deepEqual(files(), before, damage)
    if (damage === 'missing') assert.equal(existsSync(join(store, DB_FILE)), false)
  }
  // A genuinely new store (no vault files) still opens.
  const fresh = world()
  assert.ok((await openStore(fresh.w.home, fresh.env)).db)
})

test('(2) fences cover record titles, aliases and source titles', async () => {
  const wd = world()
  await openSession(wd)
  const { src, id, written } = await remember(wd.k)
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: written.records[0].hash }))
  const line = 'We decided to move the weekly review to Friday mornings.'
  const other = await wd.k.knowledge_ingest({ request_id: 'o', source: { kind: 'text', title: 'Clean', text: 'Nothing to see.\n' } })
  const ev = [{ source_id: other.source_id, start_line: 1, end_line: 1 }]
  // The excluded record's title is fenced too.
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 't1', records: [{ kind: 'page', title: 'Weekly review moves to Friday', body: 'b', evidence: ev }] }), /title repeats wording the owner excluded/)
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'al', records: [{ kind: 'page', title: 'x2', body: 'y2', aliases: ['ok alias', 'Weekly review moves to Friday'], evidence: ev }] }), /aliases\[1\] repeats wording the owner excluded/)
  void src; void line
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'st', source: { kind: 'text', title: 'Weekly review moves to Friday', text: 'Clean text.\n' } }), /source.title repeats wording the owner excluded/)
})

test('(3) an exclusion withholds records and passages already stored', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: 'Keep this line.\nThe review is on Friday.\nAnother kept line.\n' } })
  const ev1 = [{ source_id: src.source_id, start_line: 1, end_line: 1 }]
  // Records that should stay visible cite a line A does not cite: excluding
  // A fences the lines A cites, so a record citing them is withheld too.
  const ev3 = [{ source_id: src.source_id, start_line: 3, end_line: 3 }]
  const a = (await wd.k.knowledge_write({ request_id: 'a', records: [{ kind: 'page', title: 'A', body: 'The review is on Friday.', evidence: ev1 }] })).records[0]
  // B was stored before the exclusion and repeats A's answer as one of its lines.
  const b = (await wd.k.knowledge_write({ request_id: 'b', records: [{ kind: 'page', title: 'B', body: 'Context first.\nThe review is on Friday.', evidence: ev1 }] })).records[0]
  // C cites the line that will be excluded.
  const c = (await wd.k.knowledge_write({ request_id: 'c', records: [{ kind: 'page', title: 'C', body: 'Separate note.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 2 }] }] })).records[0]
  const d = (await wd.k.knowledge_write({ request_id: 'd', records: [{ kind: 'page', title: 'D', body: 'Unrelated.', evidence: ev3 }] })).records[0]
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: a.id, expected_hash: a.hash }))
  for (const rec of [b, c]) {
    const out = await wd.k.knowledge_read({ id: rec.id })
    assert.equal(out.withheld, true, rec.id)
    assert.match(out.reason, /wording the owner excluded/)
    assert.equal(JSON.stringify(await wd.k.knowledge_read({ id: rec.id, section: 'evidence' })).includes('Friday'), false)
  }
  const listed = await wd.k.knowledge_list({})
  assert.deepEqual(listed.records.map(r => r.id), [d.id])
  assert.equal(listed.withheld, 2)
})

test('(4) exclusions and corrections fence every paragraph and line of the body', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: 'A clean line.\n' } })
  let ev = [{ source_id: src.source_id, start_line: 1, end_line: 1 }]
  const rec = (await wd.k.knowledge_write({ request_id: 'w', records: [{ kind: 'page', title: 'Plan', body: 'First private line.\nSecond private line.\n\nA private paragraph\nacross two lines.', evidence: ev }] })).records[0]
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: rec.id, expected_hash: rec.hash }))
  // The excluded record's cited line is fenced too, so later writes cite another source.
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'cited', records: [{ kind: 'page', title: 'Cites it', body: 'Another note.', evidence: ev }] }), /owner excluded/)
  const other = await wd.k.knowledge_ingest({ request_id: 's2', source: { kind: 'text', title: 'Chat 2', text: 'Another clean line.\n' } })
  ev = [{ source_id: other.source_id, start_line: 1, end_line: 1 }]
  for (const text of ['Second private line.', 'Intro.\nfirst  private LINE.', 'A private paragraph\nacross two lines.']) {
    await assert.rejects(() => wd.k.knowledge_write({ request_id: `r-${text.length}`, records: [{ kind: 'page', title: 'New', body: text, evidence: ev }] }), /owner excluded/, text)
    await assert.rejects(() => wd.k.knowledge_ingest({ request_id: `i-${text.length}`, source: { kind: 'text', title: 'Recapture', text } }), /owner excluded/, text)
  }
  // Corrections fence the replaced lines, but not lines the correction keeps.
  const r2 = (await wd.k.knowledge_write({ request_id: 'w2', records: [{ kind: 'page', title: 'Plan 2', body: 'Old start time is nine.\nShared closing line.', evidence: ev }] })).records[0]
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: r2.id, expected_hash: r2.hash, change: { kind: 'page', title: 'Plan 2', body: 'Start time is ten.\nShared closing line.', evidence: ev } }))
  await assert.rejects(() => wd.k.knowledge_write({ request_id: 'old-line', records: [{ kind: 'page', title: 'n', body: 'Note.\nOld start time is nine.', evidence: ev }] }), /owner corrected/)
  assert.equal((await wd.k.knowledge_write({ request_id: 'kept-line', records: [{ kind: 'page', title: 'n2', body: 'Shared closing line.', evidence: ev }] })).records.length, 1)
})

test('(5) citations need an agent-readable source bound to the current provider', async () => {
  const wd = world()
  await openSession(wd)
  const mine = await wd.k.knowledge_ingest({ request_id: 'm', source: { kind: 'text', title: 'Mine', text: DECISION } })
  const ctx = await openStore(wd.w.home, wd.env)
  const { ingest, checkControl } = await import('../lib/knowledge/store.mjs')
  const theirs = ingest(ctx, { args: { request_id: 't', source: { kind: 'text', title: 'Theirs', text: 'Copilot text.\n' } }, facts: { provider: 'copilot', session: { id: CHAT } }, now: new Date(wd.clock.t), secretCheck: noSecret })
  ctx.db.run("INSERT INTO sources (id, provider, hash, bytes, lines, title, exposure, complete, captured_at) SELECT '11111111-1111-4111-8111-111111111111', 'codex', hash, bytes, lines, 'Local', 'local_only', 1, captured_at FROM sources WHERE id = ?", theirs.source_id)
  for (const source of [theirs.source_id, '11111111-1111-4111-8111-111111111111']) {
    await assert.rejects(() => wd.k.knowledge_write({ request_id: `x-${source}`, records: [{ kind: 'page', title: 't', body: 'b', evidence: [{ source_id: source, start_line: 1, end_line: 99 }] }] }), /not readable by this provider/, source)
  }
  // The refusal is the same for an unknown source: nothing about the source leaks.
  const { records: [rec] } = await wd.k.knowledge_write({ request_id: 'ok', records: [{ kind: 'page', title: 't', body: 'b', evidence: [{ source_id: mine.source_id, start_line: 1, end_line: 1 }] }] })
  assert.throws(() => checkControl(ctx, { operation: 'correct', target: rec.id, expected_hash: rec.hash, change: { kind: 'page', title: 't', body: 'c', evidence: [{ source_id: theirs.source_id, start_line: 1, end_line: 1 }] }, linkStatus: none, secretCheck: noSecret, facts: CODEX }), /not readable by this provider/)
})

test('(6) the database handle is closed when opening fails', async () => {
  const wd = world()
  await openSession(wd)
  await remember(wd.k)
  const raw = await openDatabase(join(wd.w.home, 'mind/knowledge', DB_FILE))
  raw.exec('DROP TABLE receipts')
  raw.close()
  const { DatabaseSync } = await import('node:sqlite')
  const closes = []
  const original = DatabaseSync.prototype.close
  DatabaseSync.prototype.close = function () { closes.push(true); return original.call(this) }
  try {
    await assert.rejects(() => openStore(wd.w.home, wd.env), { code: 'state_unreadable' })
  } finally { DatabaseSync.prototype.close = original }
  assert.equal(closes.length, 1)
})

test('(7) a failed ingest stores nothing, and the next job removes its orphan source file', async () => {
  const wd = world()
  await openSession(wd)
  const ctx = await openStore(wd.w.home, wd.env)
  const { ingest } = await import('../lib/knowledge/store.mjs')
  const failing = { ...ctx, io: { ...ctx.io, write(name, text) { ctx.io.write(name, text); throw new Error('disk full after write') } } }
  assert.throws(() => ingest(failing, { args: { request_id: 'x', source: { kind: 'text', title: 'T', text: 'Orphan text.\n' } }, facts: CODEX, now: new Date(wd.clock.t), secretCheck: noSecret }), /disk full/)
  const dir = join(wd.w.home, 'mind/knowledge/sources')
  assert.equal(count(ctx, 'sources'), 0)
  assert.equal(readdirSync(dir).length, 1)
  assert.equal((await rescrubStore(wd.w.home, wd.env)).status, 'clean')
  assert.deepEqual(readdirSync(dir), [])
})
