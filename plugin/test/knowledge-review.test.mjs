// Knowledge PR-E1: the owner's read-only review in the panel
// (docs/design/knowledge.md). All data is synthetic.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath } from 'node:url'
import { knowledgeReview } from '../lib/knowledge-review.mjs'
import { REVIEW_URI_FLOOR, linkStatusFor, openStoreReadOnly, orcaGoalsHost, providerOf } from '../lib/knowledge/host.mjs'
import { knowledgeTools } from '../lib/knowledge/index.mjs'
import { LIMITS } from '../lib/knowledge/policy.mjs'
import { CLOSED, read as storeRead } from '../lib/knowledge/store.mjs'
import { loadSqlite, openDatabase, uriSupported } from '../lib/knowledge/sqlite.mjs'
import { updateState } from '../lib/state.mjs'
import activate, { deactivate } from '../worker.mjs'
import { BOT_ID, fakeHost, fakeOrca, fakeWorld } from './helpers.mjs'

const CHAT = 'chat-open-0001'
// Node 22.13 and 22.14 take no URI file names, and the review refuses every
// store there: only the test of that runs (also in a child that hides them).
const URI = await uriSupported()
const REVIEW_NODE = { state: 'node_too_old', floor: REVIEW_URI_FLOOR, review: true }
const test = (name, ...rest) => URI ? nodeTest(name, ...rest) : nodeTest(name, { skip: 'the review needs Node 22.15+' }, () => {})
const ITEM = 7
const DECISION = [
  'Planning notes from the owner chat.',
  'We decided to move the weekly review to Friday mornings.',
  'Reason: Mondays fill up with travel.',
  'Revisit after the spring trip.',
].join('\n') + '\n'
const TITLE = 'Weekly review moves to Friday'

function world({ bot, enabled = true } = {}) {
  const w = fakeWorld(bot ? { bot } : {})
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled }))
  const orca = fakeOrca({ automations: [{ id: 'auto-a', bot: { botId: BOT_ID } }] })
  orca.state.runs = { 'auto-a': [] }
  orca.state.chats = [{ id: CHAT, title: 'Home' }]
  orca.addItem(ITEM)
  const clock = { t: Date.parse('2026-12-08T12:00:00Z') }
  const env = { ...w.env, CLAUDE_CODE_SESSION_ID: '', ORCA_AGENT_SESSION_ID: CHAT }
  const hosts = []
  const tools = () => {
    const host = orcaGoalsHost({ bot: w.bot, home: w.home, env, orca, session: {}, clock: () => new Date(clock.t) })
    const entry = { host, used: false }
    hosts.push(entry)
    return Object.fromEntries(knowledgeTools(host).map(t => [t.name, (...a) => { entry.used = true; return t.handler(...a) }]))
  }
  const wd = { w, orca, clock, env, tools, k: tools() }
  wd.review = (view, input = {}, opts = {}) => knowledgeReview(w.home, view, { bot: w.bot, ...input }, { env, now: new Date(clock.t), ...opts })
  // Restart: the bot session ends (its store connection closes) and a new
  // one starts over the same home.
  wd.restart = async () => {
    for (const h of hosts.splice(0)) if (h.used) { try { (await h.host.store()).db.close() } catch {} }
    wd.k = tools()
  }
  return wd
}

async function approved(wd, call) {
  const first = await call()
  assert.equal(first.needs_approval, true, JSON.stringify(first))
  wd.clock.t += 60000
  wd.orca.comment(ITEM, first.phrase, { at: new Date(wd.clock.t).toISOString() })
  wd.clock.t += 60000
  return call()
}

const expiry = wd => new Date(wd.clock.t + 24 * 3600000).toISOString()
function openSession(wd) {
  const args = { item: ITEM, operation: 'receipt', change: { kind: 'session', operations: ['read', 'write'], expires_at: expiry(wd) } }
  return approved(wd, () => wd.k.knowledge_control(structuredClone(args)))
}

async function remember(k, { request = 'req-1', text = DECISION, title = TITLE } = {}) {
  const src = await k.knowledge_ingest({ request_id: `${request}-src`, source: { kind: 'text', title: 'Owner chat, weekly review', text } })
  const written = await k.knowledge_write({ request_id: request, records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title, body: 'The owner decided to hold the weekly review on Friday mornings, because Mondays fill up with travel.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 3 }], event_date: '2026-12-08' }] })
  return { src, written, id: written.records[0].id, hash: written.records[0].hash }
}

// Direct edits for synthetic set-ups only (never the review path), with
// every bot connection closed first.
async function edit(wd, fn) {
  await wd.restart()
  const { DatabaseSync } = await loadSqlite()
  const db = new DatabaseSync(join(storeDir(wd), 'state.sqlite'))
  try { db.exec('PRAGMA busy_timeout = 2000'); return fn({ run: (sql, ...a) => db.prepare(sql).run(...a), exec: sql => db.exec(sql) }) } finally { db.close() }
}

// Every file under the store folder with its bytes' hash and mtime.
function listing(dir) {
  const out = {}
  const walk = d => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      const st = statSync(p)
      const rel = relative(dir, p)
      if (st.isDirectory()) { out[`${rel}/`] = st.mtimeMs; walk(p) } else out[rel] = `${createHash('sha256').update(readFileSync(p)).digest('hex')}:${st.size}:${st.mtimeMs}`
    }
  }
  walk(dir)
  return out
}

const storeDir = wd => join(wd.w.home, 'mind/knowledge')
const allViews = async (wd, id, opts) => [
  await wd.review('records', {}, opts),
  await wd.review('records', { list: 'excluded' }, opts),
  await wd.review('record', { id }, opts),
  await wd.review('record', { id, section: 'evidence' }, opts),
  await wd.review('record', { id, section: 'history' }, opts),
  await wd.review('sources', {}, opts),
]

test('the first user test through the review: save, restart, find with its passage; a correction replaces it; an exclusion hides it', async () => {
  const wd = world()
  await openSession(wd)
  const { id, src, hash } = await remember(wd.k)
  // Restart: the session ends and the review finds it.
  await wd.restart()
  await openSession(wd)
  const list = await wd.review('records')
  assert.equal(list.state, 'ready')
  assert.equal(list.total, 1)
  assert.deepEqual(list.records.map(r => [r.id, r.title, r.kind, r.claim_kind, r.revision, r.state]), [[id, TITLE, 'claim', 'decision', 1, 'current']])
  const rec = await wd.review('record', { id })
  assert.match(rec.body, /Friday mornings/)
  assert.equal(rec.record_state, 'current')
  assert.equal(rec.authority, undefined)
  const ev = await wd.review('record', { id, section: 'evidence' })
  assert.equal(ev.passages[0].text, 'We decided to move the weekly review to Friday mornings.\nReason: Mondays fill up with travel.')
  assert.equal(ev.passages[0].source_id, src.source_id)
  // A correction replaces it, with the owner as the author of revision 2.
  const change = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review moves to Thursday', body: 'The owner corrected this: the weekly review is on Thursday mornings.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: hash, change: structuredClone(change) }))
  const after = await wd.review('records')
  assert.deepEqual(after.records.map(r => [r.title, r.revision, r.state]), [['Weekly review moves to Thursday', 2, 'corrected']])
  const fixed = await wd.review('record', { id })
  assert.match(fixed.body, /Thursday/)
  assert.equal(fixed.record_state, 'corrected')
  assert.equal(fixed.corrected.item, ITEM)
  const history = await wd.review('record', { id, section: 'history' })
  assert.deepEqual(history.history.map(h => [h.revision, h.author]), [[1, 'bot'], [2, 'owner']])
  assert.ok(history.history.every(h => typeof h.at === 'string'))
  // An exclusion hides it everywhere: no title, body, passage or history.
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: fixed.hash }))
  const views = await allViews(wd, id)
  const text = JSON.stringify(views)
  for (const word of ['Thursday', 'Friday', 'Weekly review', 'travel']) assert.equal(text.includes(word), false, word)
  assert.equal(views[0].total, 0)
  assert.equal(views[0].excluded_total, 1)
  assert.deepEqual(views[1].records.map(r => [r.id, r.state, typeof r.excluded_at]), [[id, 'excluded', 'string']])
  for (const v of views.slice(2, 5)) assert.deepEqual([v.state, v.record_state, v.excluded], ['ready', 'excluded', true])
  // The cited source is still listed, by metadata only.
  assert.deepEqual(views[5].sources.map(s => [s.id, s.kind, s.exposure, s.this_provider, s.complete]), [[src.source_id, 'text', 'agent_readable', true, true]])
})

test('every state: off, Node too old, no store, damaged, outdated, busy', async () => {
  const off = world({ enabled: false })
  assert.deepEqual(await off.review('records'), { state: 'off' })
  writeFileSync(join(off.w.home, 'mind/knowledge.json'), '{')
  assert.deepEqual(await off.review('records'), { state: 'off', flag: 'unknown' })

  const wd = world()
  assert.deepEqual(await wd.review('records', {}, { nodeVersion: '20.0.0' }), { state: 'node_too_old', floor: '22.13.0' })
  // No store yet: nothing is created.
  assert.deepEqual(await wd.review('records'), { state: 'empty' })
  assert.deepEqual(await wd.review('sources'), { state: 'empty' })
  assert.equal(existsSync(storeDir(wd)), false)

  // An opened store with no records lists none.
  await openSession(wd)
  const none = await wd.review('records')
  assert.deepEqual([none.state, none.total, none.records], ['ready', 0, []])

  // Outdated: a store a newer version would upgrade is not migrated here.
  await remember(wd.k)
  await edit(wd, db => { db.exec("DELETE FROM meta WHERE key = 'acquisition'"); db.exec('DROP TABLE grants') })
  assert.deepEqual(await wd.review('records'), { state: 'outdated' })
  await edit(wd, db => db.exec("INSERT INTO meta (key, value) VALUES ('acquisition', '1')"))
  assert.deepEqual(await wd.review('records'), { state: 'damaged' })

  // Damaged: not a database at all.
  const bad = world()
  mkdirSync(storeDir(bad), { recursive: true })
  writeFileSync(join(storeDir(bad), 'state.sqlite'), 'this is not a database, only synthetic bytes '.repeat(200))
  const before = listing(storeDir(bad))
  assert.deepEqual(await bad.review('records'), { state: 'damaged' })
  assert.deepEqual(listing(storeDir(bad)), before)
  // Vault files without a database are damage, never an empty store.
  const lost = world()
  mkdirSync(join(storeDir(lost), 'records'), { recursive: true })
  writeFileSync(join(storeDir(lost), 'records', `${'a'.repeat(64)}.md`), 'synthetic')
  assert.deepEqual(await lost.review('records'), { state: 'damaged' })
})

test('a store busy with a write shows busy, and one sidecar alone is not opened', async () => {
  const wd = world()
  await openSession(wd)
  await remember(wd.k)
  await wd.restart()
  const { DatabaseSync } = await loadSqlite()
  const path = join(storeDir(wd), 'state.sqlite')
  const writer = new DatabaseSync(path)
  try {
    writer.exec('PRAGMA busy_timeout = 2000')
    writer.exec('PRAGMA locking_mode = EXCLUSIVE')
    writer.exec('BEGIN IMMEDIATE')
    // A real change, so the -wal holds content (an exclusive writer keeps
    // its WAL index in memory: no -shm).
    writer.exec("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'generation'")
    writer.exec('COMMIT')
    assert.ok(statSync(`${path}-wal`).size > 0)
    assert.deepEqual(await wd.review('records'), { state: 'busy' })
  } finally { writer.close() }
  // A -wal with content and no -shm: a writer is between steps.
  writeFileSync(`${path}-wal`, 'synthetic wal bytes')
  const before = listing(storeDir(wd))
  assert.deepEqual(await wd.review('records'), { state: 'busy' })
  assert.deepEqual(listing(storeDir(wd)), before)
  // A -shm alone is busy too.
  renameSync(`${path}-wal`, `${path}-shm`)
  assert.deepEqual(await wd.review('records'), { state: 'busy' })
  renameSync(`${path}-shm`, `${path}-wal.gone`)
})

test('an empty -wal left behind without -shm holds no content: the review reads, writes nothing, and a writer that appears makes it busy', async () => {
  const wd = world()
  await openSession(wd)
  await remember(wd.k)
  await wd.restart()
  const path = join(storeDir(wd), 'state.sqlite')
  writeFileSync(`${path}-wal`, '')
  const before = listing(storeDir(wd))
  const list = await wd.review('records')
  assert.deepEqual([list.state, list.total], ['ready', 1])
  assert.deepEqual(listing(storeDir(wd)), before)
  // The -wal went away meanwhile (the bot opened and closed the store): fine.
  const store = await openStoreReadOnly(wd.w.home, wd.env)
  try {
    assert.equal(store.immutable, true)
    renameSync(`${path}-wal`, `${path}-wal.gone`)
    assert.equal(store.stillCurrent(), true)
    // A writer appeared: the -wal came back with content.
    writeFileSync(`${path}-wal`, 'synthetic wal bytes')
    assert.equal(store.stillCurrent(), false)
  } finally { store.close() }
  // Or a -shm appeared next to the empty -wal.
  writeFileSync(`${path}-wal`, '')
  const again = await openStoreReadOnly(wd.w.home, wd.env)
  try {
    writeFileSync(`${path}-shm`, '')
    assert.equal(again.stillCurrent(), false)
  } finally { again.close() }
})

test('an unfinished exclusion closes all source text in the review too', async () => {
  const wd = world()
  await openSession(wd)
  const other = await wd.k.knowledge_ingest({ request_id: 'o', source: { kind: 'text', title: 'Shed note', text: 'The shed roof is green.\n' } })
  const kept = await wd.k.knowledge_write({ request_id: 'kw', records: [{ kind: 'claim', claim_kind: 'fact', origin: 'source', title: 'Shed colour', body: 'The shed roof is green.', evidence: [{ source_id: other.source_id, start_line: 1, end_line: 1 }] }] })
  const src = await wd.k.knowledge_ingest({ request_id: 'a', source: { kind: 'text', title: 'Gate note', text: 'Keep the side gate locked at night.\nThe hose stays by the shed.\n' } })
  const gone = await wd.k.knowledge_write({ request_id: 'gw', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Gate rule', body: 'The gate is locked after dark.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
  const file = join(storeDir(wd), 'sources', `${src.hash}.txt`)
  renameSync(file, `${file}.away`)
  const out = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: gone.records[0].id, expected_hash: gone.records[0].hash }))
  assert.match(out.unresolved, /could not be read/)
  const list = await wd.review('records')
  assert.equal(list.closed, true)
  assert.deepEqual(list.unfinished, [gone.records[0].id])
  assert.deepEqual(list.records.map(r => r.title), ['Shed colour'])
  // The other record still reads, but its passage is a locator only.
  const ev = await wd.review('record', { id: kept.records[0].id, section: 'evidence' })
  assert.deepEqual(ev.passages, [{ index: 0, source_id: other.source_id, source_hash: other.hash, start_line: 1, end_line: 1, text: null, withheld: CLOSED }])
  const text = JSON.stringify(await allViews(wd, gone.records[0].id))
  for (const word of ['Gate', 'gate', 'hose', 'Shed note']) assert.equal(text.includes(word), false, word)
  // The review never finishes the exclusion itself, even once the file is back.
  renameSync(`${file}.away`, file)
  assert.equal((await wd.review('sources')).closed, true)
})

test('local_only and other-provider passages are locators only; agent_readable text for this provider is shown', async () => {
  const wd = world()
  await openSession(wd)
  const a = await remember(wd.k, { request: 'a' })
  const b = await remember(wd.k, { request: 'b', text: `${DECISION}Local only line.\n`, title: 'Second decision' })
  const c = await remember(wd.k, { request: 'c', text: `${DECISION}Other provider line.\n`, title: 'Third decision' })
  await edit(wd, db => {
    db.run("UPDATE sources SET exposure = 'local_only' WHERE id = ?", b.src.source_id)
    db.run("UPDATE sources SET provider = 'claude' WHERE id = ?", c.src.source_id)
  })
  const [readable, local, foreign] = await Promise.all([a, b, c].map(r => wd.review('record', { id: r.id, section: 'evidence' })))
  assert.match(readable.passages[0].text, /Friday mornings/)
  assert.equal(readable.passages[0].source_title, 'Owner chat, weekly review')
  for (const [got, why] of [[local, /local_only/], [foreign, /another provider/]]) {
    const p = got.passages[0]
    assert.equal(p.text, null)
    assert.match(p.withheld, why)
    assert.deepEqual(Object.keys(p).sort(), ['end_line', 'index', 'source_hash', 'source_id', 'start_line', 'text', 'withheld'])
  }
  const sources = await wd.review('sources')
  const byId = Object.fromEntries(sources.sources.map(s => [s.id, s]))
  assert.deepEqual([byId[b.src.source_id].exposure, byId[b.src.source_id].this_provider], ['local_only', true])
  assert.deepEqual([byId[c.src.source_id].exposure, byId[c.src.source_id].this_provider], ['agent_readable', false])
  // No source title, URL or text in the sources view.
  assert.equal(JSON.stringify(sources).includes('Owner chat'), false)
})

test('grants show kind, resource, exposure, end date and state; pages and the size limit hold', async () => {
  const wd = world()
  await openSession(wd)
  const { src } = await remember(wd.k)
  const now = wd.clock.t
  const iso = t => new Date(t).toISOString()
  await edit(wd, db => {
    const add = (id, resource, expires, revoked = null, approvedAt = now - 1000) => db.run("INSERT INTO grants (id, version, kind, resource, exposure, provider, upkeep, bot_id, expires_at, item, event, approved_at, revoked) VALUES (?, 1, 'url', ?, 'local_only', NULL, 0, ?, ?, ?, ?, ?, ?)", id, resource, BOT_ID, iso(expires), ITEM, `ev-${id}`, iso(approvedAt), revoked)
    add('00000000-0000-4000-8000-00000000000a', 'https://docs.example.test/a/', now + 86400000)
    add('00000000-0000-4000-8000-00000000000b', 'https://docs.example.test/b/', now - 1000, null, now - 2000)
    add('00000000-0000-4000-8000-00000000000c', 'https://docs.example.test/c/', now + 86400000, JSON.stringify({ item: ITEM, event: 'r', at: iso(now - 500) }), now - 3000)
    for (let i = 0; i < 40; i++) add(`00000000-0000-4000-8000-1${String(i).padStart(11, '0')}`, `https://docs.example.test/${'p'.repeat(1900)}/${i}`, now + 86400000, null, now - 10000 - i)
  })
  const first = await wd.review('sources')
  assert.deepEqual(first.grants.slice(0, 3).map(g => [g.resource, g.state, g.exposure]), [['https://docs.example.test/a/', 'active', 'local_only'], ['https://docs.example.test/b/', 'expired', 'local_only'], ['https://docs.example.test/c/', 'revoked', 'local_only']])
  assert.equal(first.grants[2].revoked_at, iso(now - 500))
  assert.equal(first.grants_total, 43)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= LIMITS.responseBytes)
  assert.ok(first.grants.length < 25)
  assert.equal(first.grants_next_offset, first.grants.length)
  // Paging walks every grant exactly once.
  const seen = [...first.grants.map(g => g.id)]
  let next = first.grants_next_offset
  while (next !== null) {
    const page = await wd.review('sources', { grants_offset: next })
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= LIMITS.responseBytes)
    seen.push(...page.grants.map(g => g.id))
    next = page.grants_next_offset
  }
  assert.equal(new Set(seen).size, 43)

  // Records page at 25.
  const cite = [{ source_id: src.source_id, start_line: 1, end_line: 1 }]
  for (let i = 0; i < 29; i++) await wd.k.knowledge_write({ request_id: `p-${i}`, records: [{ kind: 'page', title: `Synthetic page ${i}`, body: `Synthetic body ${i}.`, evidence: cite }] })
  const p1 = await wd.review('records')
  assert.deepEqual([p1.total, p1.records.length, p1.next_offset], [30, 25, 25])
  const p2 = await wd.review('records', { offset: 25 })
  assert.deepEqual([p2.records.length, p2.next_offset], [5, null])
  const pages = await wd.review('records', { kind: 'page' })
  assert.equal(pages.total, 29)
  // A long body comes back in bounded windows.
  const long = await wd.k.knowledge_write({ request_id: 'long', records: [{ kind: 'page', title: 'Long page', body: '決'.repeat(20000), evidence: cite }] })
  const w1 = await wd.review('record', { id: long.records[0].id })
  assert.ok(Buffer.byteLength(JSON.stringify(w1)) <= LIMITS.responseBytes)
  assert.ok(w1.next_offset > 0 && w1.next_offset < 20000)
  // Requests outside the contract are refused by kind only.
  assert.deepEqual(await wd.review('records', { offset: -1 }), { state: 'error', kind: 'bad_request' })
  assert.deepEqual(await wd.review('records', { kind: 'secret' }), { state: 'error', kind: 'bad_request' })
  assert.deepEqual(await wd.review('record', { id: '../state.sqlite' }), { state: 'error', kind: 'bad_request' })
  assert.deepEqual(await wd.review('record', { id: '00000000-0000-4000-8000-000000000000' }), { state: 'error', kind: 'not_found' })
  assert.deepEqual(await wd.review('records', { write: true }), { state: 'error', kind: 'bad_request' })
})

test('a review changes no file in the store folder, with and without an open writer', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  await wd.restart()
  const dir = storeDir(wd)
  // Closed store: no sidecars, so the immutable open must leave none.
  for (const name of readdirSync(dir)) assert.ok(!/-wal$|-shm$/.test(name), name)
  const before = listing(dir)
  const closedViews = await allViews(wd, id)
  assert.deepEqual(closedViews.map(v => v.state), Array(6).fill('ready'))
  assert.deepEqual(listing(dir), before)
  // A bot session holds the store open: readonly_shm never writes the -shm.
  const { DatabaseSync } = await loadSqlite()
  const writer = new DatabaseSync(join(dir, 'state.sqlite'))
  try {
    writer.exec("UPDATE meta SET value = value WHERE key = 'generation'")
    const held = listing(dir)
    assert.ok(held['state.sqlite-wal'])
    const views = await allViews(wd, id)
    assert.ok(views.every(v => v.state === 'ready'), JSON.stringify(views.map(v => v.state)))
    assert.deepEqual(listing(dir), held)
  } finally { writer.close() }
})

test('a write during an immutable read discards the read', async () => {
  const wd = world()
  await openSession(wd)
  await remember(wd.k)
  await wd.restart()
  const opened = await openStoreReadOnly(wd.w.home, wd.env)
  const { DatabaseSync } = await loadSqlite()
  const writer = new DatabaseSync(join(storeDir(wd), 'state.sqlite'))
  try {
    assert.equal(opened.immutable, true)
    assert.equal(opened.stillCurrent(), true)
    writer.exec("UPDATE meta SET value = value WHERE key = 'generation'")
    assert.equal(opened.stillCurrent(), false)
  } finally { opened.close(); writer.close() }
})

test('Knowledge off loads no SQLite in the review', () => {
  const probe = wd => {
    const script = `
      const { knowledgeReview } = await import(${JSON.stringify(new URL('../lib/knowledge-review.mjs', import.meta.url).href)})
      const out = await knowledgeReview(${JSON.stringify(wd.w.home)}, 'records', {}, { env: ${JSON.stringify(wd.env)} })
      const loaded = process.moduleLoadList.some(m => /sqlite/i.test(m))
      console.log(JSON.stringify({ out, loaded }))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout.trim())
  }
  assert.deepEqual(probe(world({ enabled: false })), { out: { state: 'off' }, loaded: false })
  // The control: with Knowledge on, the same probe does load it.
  assert.deepEqual(probe(world()), { out: { state: 'empty' }, loaded: true })
})

test('the panel requests validate the bot; another bot\'s store is never read', async () => {
  const wd = world()
  const cli = fakeOrca()
  const { host, handlers, requests } = fakeHost({ bots: wd.w.bot, knowledgeBots: wd.w.bot })
  activate(host, { cli, env: wd.env })
  deactivate()
  await handlers.reconcile()
  await openSession(wd)
  const { id } = await remember(wd.k)
  const mine = await requests['mind.knowledge.records']({ bot: wd.w.bot })
  assert.deepEqual(mine.records.map(r => r.id), [id])
  // Another bot on this host, with Knowledge on and a store, not in the
  // Bots setting: refused before anything opens it.
  const otherHome = join(wd.env.ORCA_GOALS_BOTS_ROOT, 'otherbot')
  mkdirSync(join(otherHome, 'mind/knowledge'), { recursive: true })
  writeFileSync(join(otherHome, 'bot.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000002', name: 'Otherbot', agent: 'codex' }))
  writeFileSync(join(otherHome, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
  writeFileSync(join(otherHome, 'mind/knowledge/state.sqlite'), 'synthetic store bytes')
  const before = listing(otherHome)
  for (const view of ['records', 'record', 'sources']) {
    for (const bot of ['Otherbot', '../otherbot', undefined]) await assert.rejects(requests[`mind.knowledge.${view}`]({ bot, id }), /not a bot in the orca-goals Bots setting/)
  }
  assert.deepEqual(listing(otherHome), before)
  // A record ID from one bot is not found in another bot's store.
  const other = world()
  await openSession(other)
  await remember(other.k)
  assert.deepEqual(await other.review('record', { id }), { state: 'error', kind: 'not_found' })
})

test('the review nests its snapshots without DatabaseSync.isTransaction (Node 22.13 to 22.15)', { skip: process.env.KNOWLEDGE_NO_IS_TRANSACTION === '1' && 'runs the others' }, () => {
  // isTransaction is a fixed own property where it exists, so the other tests
  // run again in a child whose node:sqlite has none.
  const hook = new URL('./fixtures/no-is-transaction.mjs', import.meta.url)
  const out = spawnSync(process.execPath, ['--no-warnings', '--import', hook.href, '--test', '--test-name-pattern', 'really has no|first user test|every state|local_only and other-provider|unfinished exclusion|grants show', fileURLToPath(import.meta.url)], {
    encoding: 'utf8',
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT')), KNOWLEDGE_NO_IS_TRANSACTION: '1' },
  })
  assert.equal(out.status, 0, out.stdout + out.stderr)
  assert.match(out.stdout, /pass 6\b/)
})

test('the child above really has no isTransaction', { skip: process.env.KNOWLEDGE_NO_IS_TRANSACTION !== '1' }, async () => {
  const db = new (await loadSqlite()).DatabaseSync(':memory:')
  db.exec('BEGIN')
  assert.equal(db.isTransaction, undefined)
  db.close()
})

test('a page is cut by its final response size: just at the limit it is whole, one byte over it ends one entry earlier', async () => {
  const wd = world()
  await openSession(wd)
  await remember(wd.k)
  const now = wd.clock.t
  const iso = t => new Date(t).toISOString()
  const ids = Array.from({ length: 25 }, (_, i) => `00000000-0000-4000-8000-2${String(i).padStart(11, '0')}`)
  await edit(wd, db => {
    ids.forEach((id, i) => db.run("INSERT INTO grants (id, version, kind, resource, exposure, provider, upkeep, bot_id, expires_at, item, event, approved_at, revoked) VALUES (?, 1, 'url', ?, 'local_only', NULL, 0, ?, ?, ?, ?, ?, NULL)", id, `https://docs.example.test/${'q'.repeat(1000)}/${i}`, BOT_ID, iso(now + 86400000), ITEM, `ev-${i}`, iso(now - 1000 - i)))
  })
  const size = out => Buffer.byteLength(JSON.stringify(out))
  const base = await wd.review('sources')
  assert.deepEqual([base.state, base.grants.length, base.grants_next_offset], ['ready', 25, null])
  const pad = async n => {
    await edit(wd, db => db.run('UPDATE grants SET resource = ? WHERE id = ?', `https://docs.example.test/${'q'.repeat(1000 + n)}/24`, ids[24]))
    return wd.review('sources')
  }
  const gap = LIMITS.responseBytes - size(base)
  assert.ok(gap > 0)
  const at = await pad(gap)
  assert.equal(size(at), LIMITS.responseBytes)
  assert.deepEqual([at.state, at.grants.length, at.grants_next_offset], ['ready', 25, null])
  const over = await pad(gap + 1)
  assert.deepEqual([over.state, over.grants.length, over.grants_next_offset], ['ready', 24, 24])
  assert.ok(size(over) <= LIMITS.responseBytes)
  const rest = await wd.review('sources', { grants_offset: 24 })
  assert.deepEqual([rest.grants.map(g => g.id), rest.grants_next_offset], [[ids[24]], null])
})

test('stale empty sidecars with no writer: the review writes neither of them', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  await wd.restart()
  const path = join(storeDir(wd), 'state.sqlite')
  writeFileSync(`${path}-wal`, '')
  writeFileSync(`${path}-shm`, '')
  const before = listing(storeDir(wd))
  const views = await allViews(wd, id)
  for (const v of views) assert.ok(v.state === 'ready' || v.state === 'busy', JSON.stringify(v))
  assert.deepEqual(listing(storeDir(wd)), before)
  // The open itself: readonly_shm on a store without sidecars fails instead
  // of creating the -shm.
  trashSidecars(path)
  await assert.rejects(openDatabase(path, { readonlyShm: true }).then(db => db.get('SELECT COUNT(*) AS n FROM meta')))
  assert.equal(existsSync(`${path}-shm`), false)
})

function trashSidecars(path) {
  for (const f of [`${path}-wal`, `${path}-shm`]) if (existsSync(f)) renameSync(f, `${f}.old`)
}

test('no review response carries text that store.read withholds for the bot\'s provider', async () => {
  const wd = world()
  await openSession(wd)
  const make = async (req, line, title) => {
    const src = await wd.k.knowledge_ingest({ request_id: `${req}-src`, source: { kind: 'text', title: `${title} source`, text: `Header line.\n${line}\n` } })
    const w = await wd.k.knowledge_write({ request_id: req, records: [{ kind: 'claim', claim_kind: 'fact', origin: 'source', title, body: `${title} body.`, evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }] }] })
    return { src, id: w.records[0].id, line }
  }
  const recs = [await make('a', 'Readable lantern line.', 'Alpha'), await make('b', 'Local marigold line.', 'Beta'), await make('c', 'Foreign juniper line.', 'Gamma')]
  await edit(wd, db => {
    db.run("UPDATE sources SET exposure = 'local_only' WHERE id = ?", recs[1].src.source_id)
    db.run("UPDATE sources SET provider = 'claude' WHERE id = ?", recs[2].src.source_id)
  })
  const check = async expectWithheld => {
    const responses = []
    for (const r of recs) responses.push(...await allViews(wd, r.id))
    assert.ok(responses.every(v => v.state === 'ready'), JSON.stringify(responses.map(v => v.state)))
    const text = JSON.stringify(responses)
    // What store.read itself withholds for this provider, from the same store.
    const now = new Date(wd.clock.t)
    const store = await openStoreReadOnly(wd.w.home, wd.env)
    const withheld = []
    try {
      for (const r of recs) {
        const ev = storeRead(store.ctx, { args: { id: r.id, section: 'evidence', offset: 0, limit: LIMITS.readWindowChars }, facts: { provider: providerOf(wd.w.home) }, now, linkStatus: linkStatusFor(wd.w.home, wd.env, () => now) })
        for (const p of ev.passages) if (p.text === null) withheld.push(readFileSync(join(storeDir(wd), 'sources', `${p.source_hash}.txt`), 'utf8').split('\n').slice(p.start_line - 1, p.end_line).join('\n'))
      }
    } finally { store.close() }
    assert.deepEqual(withheld.sort(), expectWithheld.sort())
    for (const line of withheld) assert.equal(text.includes(line), false, line)
  }
  await check([recs[1].line, recs[2].line])
  assert.ok(JSON.stringify(await wd.review('record', { id: recs[0].id, section: 'evidence' })).includes(recs[0].line))
  // An unknown provider: store.read withholds every passage, and so does the review.
  writeFileSync(join(wd.w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: wd.w.bot }))
  await check(recs.map(r => r.line))
})

test('every ready answer carries one basis: it stays while nothing that decides visibility changes, and changes with the generation, the closed state and the provider', async () => {
  const wd = world()
  await openSession(wd)
  const { id, src } = await remember(wd.k)
  const views = await allViews(wd, id)
  const basis = views[0].basis
  assert.match(basis, /^[0-9a-f]{24}$/)
  for (const v of views) assert.equal(v.basis, basis, v.view)
  // The provider is hashed, never named.
  assert.equal(JSON.stringify(views).includes('codex'), false)
  // A new provider: another basis, with the same generation.
  const setAgent = agent => writeFileSync(join(wd.w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: wd.w.bot, ...(agent ? { agent } : {}) }))
  setAgent('claude')
  const claude = await wd.review('record', { id, section: 'evidence' })
  assert.equal(claude.generation, views[0].generation)
  assert.notEqual(claude.basis, basis)
  // An unknown provider (no agent field): another basis again.
  setAgent(null)
  const unknown = await wd.review('record', { id, section: 'evidence', offset: 0 })
  assert.notEqual(unknown.basis, basis)
  assert.notEqual(unknown.basis, claude.basis)
  setAgent('codex')
  assert.equal((await wd.review('sources')).basis, basis)
  // A new generation: another basis.
  await wd.restart()
  await openSession(wd)
  await wd.k.knowledge_ingest({ request_id: 'later', source: { kind: 'text', title: 'Later', text: 'Synthetic later note.\n' } })
  const later = await wd.review('records')
  assert.notEqual(later.generation, views[0].generation)
  assert.notEqual(later.basis, basis)
  // The closed state: an unfinished exclusion, same generation.
  // Direct marker rows (synthetic): the generation stays.
  await edit(wd, db => db.run("INSERT INTO fences (text_key, kind, record_id) VALUES ('pending:synthetic-1', 'excluded', ?)", id))
  const shut = await wd.review('records')
  assert.deepEqual([shut.closed, shut.generation], [true, later.generation])
  assert.notEqual(shut.basis, later.basis)
  // Another unfinished exclusion while it is closed: another basis.
  await edit(wd, db => db.run("INSERT INTO fences (text_key, kind, record_id) VALUES ('pending:synthetic-2', 'excluded', ?)", src.source_id))
  const more = await wd.review('records')
  assert.deepEqual([more.closed, more.generation], [true, later.generation])
  assert.notEqual(more.basis, shut.basis)
})

test('a provider or flag that changes during one read answers busy', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  const write = (file, json) => () => writeFileSync(join(wd.w.home, file), JSON.stringify(json))
  assert.deepEqual(await wd.review('record', { id, section: 'evidence' }, { duringRead: write('bot.json', { id: BOT_ID, name: wd.w.bot, agent: 'claude' }) }), { state: 'busy' })
  // To unknown (no agent) is a change too.
  assert.deepEqual(await wd.review('record', { id, section: 'evidence' }, { duringRead: write('bot.json', { id: BOT_ID, name: wd.w.bot }) }), { state: 'busy' })
  assert.deepEqual(await wd.review('records', {}, { duringRead: write('mind/knowledge.json', { enabled: false }) }), { state: 'busy' })
})

// Every input of the reads behind a review (review.mjs, above reviewBasis)
// changes the basis on its own, with no Knowledge write.
const CLAIM = { id: 'claim-review-day', bank: 'world', scope: 'owner-chat:home', text: 'Weekly review is on Friday', source: '[chat:chat-open-0001 2026-12-08]', date: '2026-12-08', speaker: 'owner', kind: 'observation', valid_until: null, supersedes: [], contradicts: [] }
const PERSON = 'person-0123456789abcdef01234567'
async function linked(wd) {
  updateState(wd.w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims: { [CLAIM.id]: CLAIM }, exclusions: {} }, relationships: { schema: 1, revision: 1, entities: { [PERSON]: { id: PERSON, kind: 'person', refs: ['chat:home'], claim_ids: [CLAIM.id] } } } }), wd.env)
  const src = await wd.k.knowledge_ingest({ request_id: 'ls', source: { kind: 'text', title: 'Chat', text: DECISION } })
  const { records: [{ id }] } = await wd.k.knowledge_write({ request_id: 'lw', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Review day', body: 'Friday.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 2 }], memory_ids: [CLAIM.id], entity_ids: [PERSON] }] })
  return { id, src }
}

test('the basis covers the bot\'s memory and relationships: an excluded claim, a merged person, a removed archive file and an unreadable state each give another basis, with no Knowledge write', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await linked(wd)
  const views = await allViews(wd, id)
  const base = views[0].basis
  for (const v of views) assert.equal(v.basis, base, v.view)
  assert.equal(views[2].body, 'Friday.')
  const seen = new Set([base])
  const next = async (what, check) => {
    const all = await allViews(wd, id)
    for (const v of all) assert.equal(v.basis, all[0].basis, `${what}: ${v.view}`)
    assert.equal(seen.has(all[0].basis), false, `${what} keeps an old basis`)
    seen.add(all[0].basis)
    check?.(all)
    return all
  }
  const gen = views[0].generation
  // The owner excludes the memory claim: the record is withheld, and nothing
  // in the Knowledge store changed.
  updateState(wd.w.home, s => ({ ...s, memoryBank: { ...s.memoryBank, excludedIds: { [CLAIM.id]: true } } }), wd.env)
  await next('excluded claim', all => {
    assert.equal(all[0].generation, gen)
    assert.equal(all[2].withheld, true)
    assert.equal(JSON.stringify(all).includes('Friday.'), false)
  })
  updateState(wd.w.home, s => ({ ...s, memoryBank: { ...s.memoryBank, excludedIds: {} } }), wd.env)
  await next('claim restored', all => assert.equal(all[2].body, 'Friday.'))
  // A merged person: the record shows a warning.
  updateState(wd.w.home, s => ({ ...s, relationships: { ...s.relationships, entities: { [PERSON]: { ...s.relationships.entities[PERSON], mergedInto: 'person-survivor0000000000000000' }, 'person-survivor0000000000000000': { id: 'person-survivor0000000000000000', kind: 'person', refs: [], claim_ids: [] } } } }), wd.env)
  await next('merged person', all => assert.match(all[2].warnings[0], /is merged/))
  // An archived claim slot, then its file removed.
  const slot = { path: `mind/memory/archive/claims/claim-archived-${'a'.repeat(64)}.json`, hash: 'h' }
  mkdirSync(join(wd.w.home, 'mind/memory/archive/claims'), { recursive: true })
  writeFileSync(join(wd.w.home, slot.path), '{}')
  updateState(wd.w.home, s => ({ ...s, relationships: { ...s.relationships, entities: { ...s.relationships.entities, 'person-survivor0000000000000000': { ...s.relationships.entities['person-survivor0000000000000000'], archived_claims: { 'claim-archived': slot } } } } }), wd.env)
  await next('archive slot')
  renameSync(join(wd.w.home, slot.path), join(wd.w.home, `${slot.path}.gone`))
  await next('archive file removed')
  // An unreadable state: every link check fails closed, with a basis of its own.
  const dir = join(wd.w.home, 'mind/state')
  const top = Math.max(...readdirSync(dir).filter(n => /^\d{12}\.json$/.test(n)).map(n => Number(n.slice(0, 12))))
  writeFileSync(join(dir, `${String(top + 1).padStart(12, '0')}.json`), JSON.stringify({ state: { version: 99 } }))
  await next('unreadable state', all => {
    assert.equal(all[2].withheld, true)
    assert.equal(all[0].withheld, 1)
  })
})

test('the basis covers time, grants and files: the day, a grant passing its end, a source file changed in place and a stray file', async () => {
  const wd = world()
  await openSession(wd)
  const { id, src } = await remember(wd.k)
  const now = wd.clock.t
  await edit(wd, db => db.run("INSERT INTO grants (id, version, kind, resource, exposure, provider, upkeep, bot_id, expires_at, item, event, approved_at, revoked) VALUES ('00000000-0000-4000-8000-00000000000a', 1, 'url', 'https://docs.example.test/a/', 'local_only', NULL, 0, ?, ?, ?, 'ev', ?, NULL)", BOT_ID, new Date(now + 3600000).toISOString(), ITEM, new Date(now - 1000).toISOString()))
  const base = (await wd.review('sources')).basis
  // A minute later nothing changed.
  wd.clock.t += 60000
  assert.equal((await wd.review('records')).basis, base)
  // The grant passes its end: active turns to expired by time alone.
  wd.clock.t = now + 3600000 + 1000
  const expired = await wd.review('sources')
  assert.equal(expired.grants[0].state, 'expired')
  assert.notEqual(expired.basis, base)
  // The next UTC day (valid_until and expired are by day).
  wd.clock.t += 24 * 3600000
  const tomorrow = await wd.review('records')
  assert.notEqual(tomorrow.basis, expired.basis)
  // A source file changed in place: the record is withheld.
  const file = join(storeDir(wd), 'sources', `${src.hash}.txt`)
  writeFileSync(file, DECISION.replace('Friday', 'Sunday'))
  const damaged = await wd.review('records')
  assert.equal(damaged.withheld, 1)
  assert.notEqual(damaged.basis, tomorrow.basis)
  writeFileSync(file, DECISION)
  const repaired = await wd.review('record', { id })
  assert.equal(repaired.record_state, 'current')
  assert.notEqual(repaired.basis, damaged.basis)
  // Any file added to the record folder.
  writeFileSync(join(storeDir(wd), 'records', 'stray.txt'), 'x')
  const stray = await wd.review('record', { id })
  assert.notEqual(stray.basis, repaired.basis)
  // A manifest row changed with the generation kept (a synthetic edit): the
  // source turns local_only and its passage a locator.
  await edit(wd, db => db.run("UPDATE sources SET exposure = 'local_only'"))
  const local = await wd.review('record', { id, section: 'evidence' })
  assert.equal(local.generation, stray.generation)
  assert.match(local.passages[0].withheld, /local_only/)
  assert.notEqual(local.basis, stray.basis)
})

test('two restored vaults with the same generation and different contents have different bases, and a copy of the same vault is another vault', async () => {
  const make = async text => {
    const wd = world()
    await openSession(wd)
    const { id } = await remember(wd.k, { text })
    await wd.restart()
    return { wd, id }
  }
  const a = await make(DECISION)
  const b = await make(DECISION.replace('Friday', 'Thursday'))
  const ra = await a.wd.review('records')
  const rb = await b.wd.review('records')
  assert.equal(ra.generation, rb.generation)
  // Restore b's vault over a's state file in place (the same inode, so the
  // vault identity stays): the contents decide.
  const fileA = join(storeDir(a.wd), 'state.sqlite')
  const before = statSync(fileA).ino
  const snapshot = readFileSync(fileA)
  writeFileSync(fileA, readFileSync(join(storeDir(b.wd), 'state.sqlite')))
  for (const dir of ['records', 'sources']) cpSync(join(storeDir(b.wd), dir), join(storeDir(a.wd), dir), { recursive: true })
  assert.equal(statSync(fileA).ino, before)
  const restored = await a.wd.review('records')
  assert.equal(restored.generation, ra.generation)
  assert.notEqual(restored.basis, ra.basis)
  // The same contents again, but another file: another vault.
  writeFileSync(fileA, snapshot)
  const again = await a.wd.review('records')
  copyFileSync(fileA, `${fileA}.copy`)
  renameSync(`${fileA}.copy`, fileA)
  assert.notEqual(statSync(fileA).ino, before)
  const copied = await a.wd.review('records')
  assert.equal(copied.generation, again.generation)
  assert.notEqual(copied.basis, again.basis)
})

// The link checks read only the newest state version, and without the
// coverage ledger: the review and the knowledge_* tools use the same read.
test('a damaged newest state with an intact older version: the review and knowledge_read both withhold a record linked to an excluded claim', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await linked(wd)
  const shown = await wd.review('record', { id, section: 'record' })
  assert.equal(shown.body, 'Friday.')
  updateState(wd.w.home, s => ({ ...s, memoryBank: { ...s.memoryBank, excludedIds: { [CLAIM.id]: true } } }), wd.env)
  const dir = join(wd.w.home, 'mind/state')
  const top = readdirSync(dir).filter(n => /^\d{12}\.json$/.test(n)).sort().at(-1)
  writeFileSync(join(dir, top), '{"state": {"memoryBank": ')
  const views = await allViews(wd, id)
  assert.equal(views[2].withheld, true)
  assert.equal(JSON.stringify(views).includes('Friday.'), false)
  assert.notEqual(views[0].basis, shown.basis)
  const rec = await wd.k.knowledge_read({ id })
  assert.equal(rec.withheld, true)
  assert.equal(JSON.stringify(rec).includes('Friday'), false)
})

test('a review reads no coverage part of the bot state', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await linked(wd)
  updateState(wd.w.home, s => ({ ...s, coverage: { chats: { [CHAT]: { seen: 1 } } } }), wd.env)
  const parts = join(wd.w.home, 'mind/coverage/state')
  assert.ok(readdirSync(parts).length > 0)
  const before = await allViews(wd, id)
  assert.equal(before[2].body, 'Friday.')
  // Without the coverage parts a full state read fails, so a review that
  // read them would withhold the linked record and change its basis.
  renameSync(parts, `${parts}.gone`)
  const after = await allViews(wd, id)
  assert.equal(after[2].body, 'Friday.')
  assert.deepEqual(after.map(v => v.basis), before.map(v => v.basis))
  renameSync(`${parts}.gone`, parts)
})

nodeTest('without URI file names (Node 22.13 and 22.14) the review answers node_too_old for every store and changes no file', { skip: process.env.KNOWLEDGE_NO_URI === '1' && 'runs the inner test' }, () => {
  // The child's node:sqlite refuses URI file names, as on those Nodes.
  const hook = new URL('./fixtures/no-is-transaction.mjs', import.meta.url)
  const out = spawnSync(process.execPath, ['--no-warnings', '--import', hook.href, '--test', '--test-name-pattern', 'inner: no URI', fileURLToPath(import.meta.url)], {
    encoding: 'utf8',
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_TEST_CONTEXT')), KNOWLEDGE_NO_URI: '1' },
  })
  assert.equal(out.status, 0, out.stdout + out.stderr)
  assert.match(out.stdout, /pass 1\b/)
})

nodeTest('inner: no URI file names', { skip: URI && 'needs a Node without URI file names' }, async () => {
  const wd = world()
  assert.deepEqual(await wd.review('records'), REVIEW_NODE)
  await openSession(wd)
  const { id } = await remember(wd.k)
  await wd.restart()
  const dir = storeDir(wd)
  const closed = listing(dir)
  assert.deepEqual(await allViews(wd, id), Array(6).fill(REVIEW_NODE))
  assert.deepEqual(listing(dir), closed)
  // A bot session holds the store open with both sidecars.
  const { DatabaseSync } = await loadSqlite()
  const writer = new DatabaseSync(join(dir, 'state.sqlite'))
  try {
    writer.exec("UPDATE meta SET value = value WHERE key = 'generation'")
    const held = listing(dir)
    assert.ok(held['state.sqlite-shm'])
    assert.deepEqual(await allViews(wd, id), Array(6).fill(REVIEW_NODE))
    assert.deepEqual(listing(dir), held)
  } finally { writer.close() }
})

test('unreadable settings: the review refuses every view of an enrolled, unselected bot with a kind only', async () => {
  const wd = world()
  const settings = { bots: wd.w.bot, knowledgeBots: wd.w.bot }
  const { host, handlers, requests } = fakeHost(settings)
  activate(host, { cli: fakeOrca(), env: wd.env })
  deactivate()
  await handlers.reconcile()
  await openSession(wd)
  const { id } = await remember(wd.k)
  assert.equal((await requests['mind.knowledge.records']({ bot: wd.w.bot })).state, 'ready')
  // Still enrolled, with Knowledge and a vault, but no longer selected.
  settings.bots = 'Otherbot'
  await assert.rejects(requests['mind.knowledge.records']({ bot: wd.w.bot }), /Bots setting/)
  // The selection cannot be read: no fallback to the enrolled bots.
  const call = host.host.call
  host.host.call = async (method, params) => { if (method === 'settings.get') throw new Error('synthetic settings failure'); return call(method, params) }
  for (const [view, input] of [['records', {}], ['record', { id, section: 'record' }], ['sources', {}]]) {
    assert.deepEqual(await requests[`mind.knowledge.${view}`]({ bot: wd.w.bot, ...input }), { state: 'error', kind: 'settings_unavailable' }, view)
  }
})

test('a grant made for another provider says so and that it needs approval again, without the provider name', async () => {
  const wd = world()
  await openSession(wd)
  await remember(wd.k)
  const now = wd.clock.t
  const iso = t => new Date(t).toISOString()
  const mine = providerOf(wd.w.home)
  await edit(wd, db => {
    const add = (id, exposure, provider) => db.run("INSERT INTO grants (id, version, kind, resource, exposure, provider, upkeep, bot_id, expires_at, item, event, approved_at, revoked) VALUES (?, 1, 'url', ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL)", id, `https://docs.example.test/${id.slice(-1)}/`, exposure, provider, BOT_ID, iso(now + 86400000), ITEM, `ev-${id}`, iso(now - 1000))
    add('00000000-0000-4000-8000-00000000000a', 'agent_readable', mine)
    add('00000000-0000-4000-8000-00000000000b', 'local_only', null)
  })
  const flags = async () => Object.fromEntries((await wd.review('sources')).grants.map(g => [g.resource.slice(-2, -1), g.this_provider]))
  assert.deepEqual(await flags(), { a: true, b: true })
  // The bot moves to another provider: the agent_readable grant needs the
  // owner's approval again; a local_only grant does not depend on it.
  writeFileSync(join(wd.w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: wd.w.bot, agent: 'claude' }))
  const other = providerOf(wd.w.home)
  assert.notEqual(other, mine)
  assert.deepEqual(await flags(), { a: false, b: true })
  const text = JSON.stringify(await wd.review('sources'))
  for (const name of [mine, other]) assert.equal(text.includes(`"${name}"`), false, name)
})
