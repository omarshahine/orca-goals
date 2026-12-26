// Knowledge PR-C (M2, first part): ranked search over the vault with FTS5,
// the disposable index, and the first user test through knowledge_search
// (docs/design/knowledge.md). All data is synthetic.
import assert from 'node:assert/strict'
import { closeSync, cpSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { openIndex, openStore, orcaGoalsHost } from '../lib/knowledge/host.mjs'
import { TOOL_NAMES, knowledgeTools } from '../lib/knowledge/index.mjs'
import { LIMITS } from '../lib/knowledge/policy.mjs'
import { DatabaseSync } from 'node:sqlite'
import { INDEX_FILE, nameKey, queryTerms, ranked, reindex, search as storeSearch, snippet, stateFingerprint, stem } from '../lib/knowledge/search.mjs'
import { BOT_ID, fakeOrca, fakeWorld } from './helpers.mjs'

test('a missing current file becomes pending after an unrelated write', async () => {
  const wd = world()
  await openSession(wd)
  const record = await page(wd.k, 'current-missing', { title: 'Comet record', body: 'Current comet observation.' })
  assert.equal((await wd.k.knowledge_search({ query: 'comet' })).results.length, 1)
  unlinkSync(join(wd.store, 'records', `${record.hash}.md`))
  await page(wd.k, 'unrelated-current', { title: 'New record', body: 'A different observation.' })
  const out = await wd.k.knowledge_search({ query: 'comet' })
  assert.equal(out.total, 0)
  assert.equal(out.index.unindexed, 1)
  assert.equal((await wd.k.knowledge_status({})).index.complete, false)
})

for (const missing of ['revision', 'evidence']) {
  test(`incremental sync drops historical wording after its ${missing} disappears`, async () => {
    const wd = world()
    await openSession(wd)
    const first = await page(wd.k, 'prior-wording', { title: 'Old record', body: 'Historical quasar wording.' })
    const source = await wd.k.knowledge_ingest({ request_id: 'current-source', source: { kind: 'text', title: 'Current source', text: 'Current comet wording.' } })
    await wd.k.knowledge_write({ request_id: 'current-wording', records: [{ id: first.id, expected_revision: 1, expected_hash: first.hash, kind: 'page', title: 'Current record', body: 'Current comet wording.', evidence: [{ source_id: source.source_id, start_line: 1, end_line: 1 }] }] })
    assert.equal((await wd.k.knowledge_search({ query: 'quasar' })).results[0].match, 'superseded')
    if (missing === 'revision') unlinkSync(join(wd.store, 'records', `${first.hash}.md`))
    else {
      const ctx = await openStore(wd.w.home, wd.env)
      try { const row = ctx.db.get('SELECT hash FROM sources WHERE id = ?', first.source_id); unlinkSync(join(wd.store, 'sources', `${row.hash}.txt`)) }
      finally { ctx.db.close() }
    }
    await page(wd.k, 'unrelated-record', { title: 'Unrelated', body: 'A new observation.' })
    const out = await wd.k.knowledge_search({ query: 'quasar' })
    assert.equal(out.results.length, 0)
    assert.equal(out.index.unindexed, 1)
  })
}

test('search continuation refuses forged expiry cutoffs and stale calendar days', async () => {
  const wd = world()
  await openSession(wd)
  for (let i = 0; i < 3; i++) await page(wd.k, `cutoff-${i}`, { title: `Comet ${i}`, body: 'Comet observation.' })
  const first = await wd.k.knowledge_search({ query: 'comet', limit: 1 })
  assert.ok(first.next_cursor)
  const original = JSON.parse(Buffer.from(first.next_cursor, 'base64url').toString())
  for (const d of ['0000-01-01', '9999-12-31', '2026-02-31']) {
    const cursor = Buffer.from(JSON.stringify({ ...original, d })).toString('base64url')
    await assert.rejects(() => wd.k.knowledge_search({ query: 'comet', limit: 1, cursor }), /cursor/)
  }
  const ctx = await openStore(wd.w.home, wd.env), idx = await openIndex(wd.w.home, wd.env)
  try {
    assert.throws(() => storeSearch(ctx, idx.db, { args: { query: 'comet', limit: 1, cursor: first.next_cursor }, facts: { provider: 'codex' }, now: new Date(wd.clock.t + 2 * 86400000), linkStatus: () => ({ memory: {}, entity: {} }) }), /cursor/)
  } finally { ctx.db.close(); idx.db.close() }
})

test('one changed record does not re-read unrelated record files when syncing search', async () => {
  const wd = world()
  await openSession(wd)
  for (let i = 0; i < 5; i++) await page(wd.k, `incremental-${i}`, { title: `Comet ${i}`, body: 'Comet observation.' })
  await wd.k.knowledge_reindex({})
  await page(wd.k, 'incremental-new', { title: 'New comet', body: 'Comet arrival.' })
  const ctx = await openStore(wd.w.home, wd.env), idx = await openIndex(wd.w.home, wd.env)
  try {
    let reads = 0
    const original = ctx.io.read
    ctx.io.read = name => { if (name.startsWith('records/')) reads++; return original(name) }
    storeSearch(ctx, idx.db, { args: { query: 'arrival' }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
    assert.ok(reads <= 2, `read ${reads} records for one changed record and one hit`)
  } finally { ctx.db.close(); idx.db.close() }
})

test('replacing one citation does not reread unrelated records', async () => {
  const wd = world()
  await openSession(wd)
  const unrelated = new Set()
  for (let i = 0; i < 5; i++) {
    const record = await page(wd.k, `unrelated-${i}`, { title: `Comet ${i}`, body: 'Comet observation.' })
    unrelated.add(`records/${record.hash}.md`)
  }
  const first = await page(wd.k, 'citation-before', { title: 'Old record', body: 'Historical quasar wording.' })
  await wd.k.knowledge_reindex({})
  const source = await wd.k.knowledge_ingest({ request_id: 'citation-after', source: { kind: 'text', title: 'New source', text: 'Current arrival wording.' } })
  await wd.k.knowledge_write({ request_id: 'replace-citation', records: [{ id: first.id, expected_revision: 1, expected_hash: first.hash, kind: 'page', title: 'Current record', body: 'Current arrival wording.', evidence: [{ source_id: source.source_id, start_line: 1, end_line: 1 }] }] })
  const ctx = await openStore(wd.w.home, wd.env), idx = await openIndex(wd.w.home, wd.env)
  try {
    const read = ctx.io.read
    let reads = 0
    ctx.io.read = name => { if (unrelated.has(name)) reads++; return read(name) }
    const args = { facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) }
    assert.equal(storeSearch(ctx, idx.db, { ...args, args: { query: 'arrival' } }).results.length, 1)
    assert.equal(reads, 0)
    assert.equal(storeSearch(ctx, idx.db, { ...args, args: { query: 'quasar' } }).results[0].match, 'superseded')
  } finally { ctx.db.close(); idx.db.close() }
})

test('incremental search stats only cited sources', async () => {
  const wd = world()
  await openSession(wd)
  await page(wd.k, 'cited', { title: 'Comet', body: 'Comet observation.' })
  for (let i = 0; i < 30; i++) await wd.k.knowledge_ingest({ request_id: `uncited-${i}`, source: { kind: 'text', title: 'Unused', text: `Unused capture ${i}.` } })
  await wd.k.knowledge_reindex({})
  const ctx = await openStore(wd.w.home, wd.env), idx = await openIndex(wd.w.home, wd.env)
  try {
    const stats = [], original = ctx.io.stat
    ctx.io.stat = name => { stats.push(name); return original(name) }
    storeSearch(ctx, idx.db, { args: { query: 'comet' }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
    assert.ok(stats.filter(name => name.startsWith('sources/')).length <= 4, `source stats: ${stats.length}`)
  } finally { ctx.db.close(); idx.db.close() }
})

test('an unchanged index invalidates a missing historical-only source', async () => {
  const wd = world()
  await openSession(wd)
  const first = await page(wd.k, 'historical-only', { title: 'Old record', body: 'Historical quasar wording.' })
  const source = await wd.k.knowledge_ingest({ request_id: 'current-only', source: { kind: 'text', title: 'Current source', text: 'Current comet wording.' } })
  await wd.k.knowledge_write({ request_id: 'replace-history', records: [{ id: first.id, expected_revision: 1, expected_hash: first.hash, kind: 'page', title: 'Current record', body: 'Current comet wording.', evidence: [{ source_id: source.source_id, start_line: 1, end_line: 1 }] }] })
  assert.equal((await wd.k.knowledge_search({ query: 'quasar' })).results[0].match, 'superseded')
  const ctx = await openStore(wd.w.home, wd.env)
  try {
    const old = ctx.db.get('SELECT hash FROM sources WHERE id = ?', first.source_id)
    unlinkSync(join(wd.store, 'sources', `${old.hash}.txt`))
  } finally { ctx.db.close() }
  const out = await wd.k.knowledge_search({ query: 'quasar' })
  assert.equal(out.results.length, 0)
  assert.equal(out.index.unindexed, 1)
})

for (const mode of ['unchanged', 'unrelated write', 'shared source']) test(`sync repairs missing citation metadata: ${mode}`, async () => {
  const wd = world()
  await openSession(wd)
  const first = await page(wd.k, 'missing-cache-history', { title: 'Old record', body: 'Historical quasar wording.' })
  const source = await wd.k.knowledge_ingest({ request_id: 'missing-cache-current', source: { kind: 'text', title: 'Current source', text: 'Current comet wording.' } })
  await wd.k.knowledge_write({ request_id: 'missing-cache-replace', records: [{ id: first.id, expected_revision: 1, expected_hash: first.hash, kind: 'page', title: 'Current record', body: 'Current comet wording.', evidence: [{ source_id: source.source_id, start_line: 1, end_line: 1 }] }] })
  if (mode === 'shared source') {
    // Keep the historical source in sourceInputs after losing the cache row,
    // so both fingerprints still match and only the missing-cache guard fires.
    await wd.k.knowledge_write({ request_id: 'missing-cache-shared', records: [{ kind: 'page', title: 'Supporting record', body: 'Supporting observation.', evidence: [{ source_id: first.source_id, start_line: 1, end_line: 1 }] }] })
  }
  assert.equal((await wd.k.knowledge_search({ query: 'quasar' })).results[0].match, 'superseded')
  const idx = await openIndex(wd.w.home, wd.env)
  try { idx.db.run('DELETE FROM meta WHERE key = ?', `sources:${first.id}`) }
  finally { idx.db.close() }
  if (mode === 'unrelated write') await page(wd.k, 'missing-cache-unrelated', { title: 'Unrelated', body: 'A new observation.' })
  assert.equal((await wd.k.knowledge_search({ query: 'quasar' })).results[0].match, 'superseded')
  const repaired = await openIndex(wd.w.home, wd.env)
  try {
    const ids = JSON.parse(repaired.db.get('SELECT value FROM meta WHERE key = ?', `sources:${first.id}`).value)
    assert.ok(ids.includes(first.source_id))
  } finally { repaired.db.close() }
  const ctx = await openStore(wd.w.home, wd.env)
  try {
    const old = ctx.db.get('SELECT hash FROM sources WHERE id = ?', first.source_id)
    unlinkSync(join(wd.store, 'sources', `${old.hash}.txt`))
  } finally { ctx.db.close() }
  const out = await wd.k.knowledge_search({ query: 'quasar' })
  assert.equal(out.results.length, 0)
  assert.equal(out.index.unindexed, mode === 'shared source' ? 2 : 1)
  assert.equal((await wd.k.knowledge_search({ query: 'comet' })).results.length, 1)
})

for (const mode of ['pending', 'excluded']) test(`dropping ${mode} documents removes their citation cache`, async () => {
  const wd = world()
  await openSession(wd)
  const record = await page(wd.k, 'retired', { title: 'Quasar', body: 'Quasar observation.' })
  await wd.k.knowledge_search({ query: 'quasar' })
  if (mode === 'pending') {
    unlinkSync(join(wd.store, 'records', `${record.hash}.md`))
    await page(wd.k, 'unrelated-cache', { title: 'Comet', body: 'Comet observation.' })
  } else await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: record.id, expected_hash: record.hash }))
  assert.equal((await wd.k.knowledge_search({ query: 'quasar' })).results.length, 0)
  const idx = await openIndex(wd.w.home, wd.env)
  try { assert.equal(idx.db.get('SELECT value FROM meta WHERE key = ?', `sources:${record.id}`), undefined) }
  finally { idx.db.close() }
})

for (const missing of ['revision', 'source']) test(`indexing refuses a historical ${missing} removed after verification`, async () => {
  const wd = world()
  await openSession(wd)
  const first = await page(wd.k, 'old', { title: 'Old record', body: 'Historical quasar wording.' })
  const source = await wd.k.knowledge_ingest({ request_id: 'new-source', source: { kind: 'text', title: 'New source', text: 'Current comet wording.' } })
  await wd.k.knowledge_write({ request_id: 'new', records: [{ id: first.id, expected_revision: 1, expected_hash: first.hash, kind: 'page', title: 'Current record', body: 'Current comet wording.', evidence: [{ source_id: source.source_id, start_line: 1, end_line: 1 }] }] })
  const ctx = await openStore(wd.w.home, wd.env), idx = await openIndex(wd.w.home, wd.env)
  try {
    const target = missing === 'revision' ? `records/${first.hash}.md` : `sources/${ctx.db.get('SELECT hash FROM sources WHERE id = ?', first.source_id).hash}.txt`
    const read = ctx.io.read
    let removed = false
    ctx.io.read = name => {
      const text = read(name)
      if (name === target && !removed) { unlinkSync(join(wd.store, target)); removed = true }
      return text
    }
    assert.throws(() => reindex(ctx, idx.db), /changed while indexing/)
    assert.equal(removed, true)
    ctx.io.read = read
    const out = storeSearch(ctx, idx.db, { args: { query: 'quasar' }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
    assert.equal(out.results.length, 0)
    assert.equal(out.index.unindexed, 1)
  } finally { ctx.db.close(); idx.db.close() }
})

test('full reindex recovers malformed historical citation metadata', async () => {
  const wd = world()
  await openSession(wd)
  const record = await page(wd.k, 'citation-cache', { title: 'Comet', body: 'Comet observation.' })
  for (const value of ['{', '{}', 'null', '"text"', '[1]']) {
    const idx = await openIndex(wd.w.home, wd.env)
    try { idx.db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `sources:${record.id}`, value) }
    finally { idx.db.close() }
    assert.equal((await wd.k.knowledge_reindex({})).errors_total, 0)
    assert.equal((await wd.k.knowledge_search({ query: 'comet' })).results.length, 1)
  }
})

test('unchanged searches batch historical citation metadata queries', async () => {
  const wd = world()
  await openSession(wd)
  for (let i = 0; i < 20; i++) await page(wd.k, `batch-${i}`, { title: `Comet ${i}`, body: 'Comet observation.' })
  await wd.k.knowledge_reindex({})
  const ctx = await openStore(wd.w.home, wd.env), idx = await openIndex(wd.w.home, wd.env)
  try {
    const get = idx.db.get
    let lookups = 0
    idx.db.get = (sql, ...params) => { if (sql.includes('meta') && String(params[0]).startsWith('sources:')) lookups++; return get(sql, ...params) }
    const out = storeSearch(ctx, idx.db, { args: { query: 'comet' }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
    assert.ok(out.results.length)
    assert.equal(lookups, 0)
  } finally { ctx.db.close(); idx.db.close() }
})

const CHAT = 'chat-open-0001'
const ITEM = 7
const DECISION = [
  'Planning notes from the owner chat.',
  'We decided to move the weekly review to Friday mornings.',
  'Reason: Mondays fill up with travel.',
  'Revisit after the spring trip.',
].join('\n') + '\n'

function world({ agent = 'codex', enabled = true } = {}) {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent }))
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled }))
  const orca = fakeOrca({ automations: [{ id: 'auto-a', bot: { botId: BOT_ID } }] })
  orca.state.runs = { 'auto-a': [] }
  orca.state.chats = [{ id: CHAT, title: 'Home' }]
  orca.addItem(ITEM)
  const clock = { t: Date.parse('2026-12-08T12:00:00Z') }
  const env = { ...w.env, CLAUDE_CODE_SESSION_ID: '', ORCA_AGENT_SESSION_ID: CHAT }
  const tools = () => Object.fromEntries(knowledgeTools(orcaGoalsHost({ bot: w.bot, home: w.home, env, orca, session: {}, clock: () => new Date(clock.t) })).map(t => [t.name, t.handler]))
  return { w, orca, clock, env, tools, k: tools(), store: join(w.home, 'mind/knowledge') }
}

async function approved(wd, call) {
  const first = await call()
  assert.equal(first.needs_approval, true, JSON.stringify(first))
  wd.clock.t += 60000
  wd.orca.comment(ITEM, first.phrase, { at: new Date(wd.clock.t).toISOString() })
  wd.clock.t += 60000
  return call()
}

async function openSession(wd) {
  const args = { item: ITEM, operation: 'receipt', change: { kind: 'session', operations: ['read', 'write'], expires_at: new Date(wd.clock.t + 24 * 3600000).toISOString() } }
  return approved(wd, () => wd.k.knowledge_control(structuredClone(args)))
}

async function remember(k, { request = 'req-1', text = DECISION } = {}) {
  const src = await k.knowledge_ingest({ request_id: `${request}-src`, source: { kind: 'text', title: 'Owner chat, weekly review', text } })
  const written = await k.knowledge_write({ request_id: request, records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review moves to Friday', body: 'The owner decided to hold the weekly review on Friday mornings, because Mondays fill up with travel.', evidence: [{ source_id: src.source_id, start_line: 2, end_line: 3 }], event_date: '2026-12-08' }] })
  return { src, written, id: written.records[0].id }
}

// One source per call, cited by one page.
async function page(k, request, { title, body, aliases, text = `${body}\n`, valid_until, kind = 'page' }) {
  const src = await k.knowledge_ingest({ request_id: `${request}-src`, source: { kind: 'text', title: `Capture ${request}`, text } })
  const rec = { kind, title, body, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }], ...(aliases ? { aliases } : {}), ...(valid_until ? { valid_until } : {}), ...(kind === 'claim' ? { claim_kind: 'fact', origin: 'source' } : {}) }
  const written = await k.knowledge_write({ request_id: request, records: [rec] })
  return { ...written.records[0], source_id: src.source_id }
}

const removeIndex = store => { for (const f of [INDEX_FILE, `${INDEX_FILE}-wal`, `${INDEX_FILE}-shm`]) { try { unlinkSync(join(store, f)) } catch {} } }

test('exit test: remember a decision, ask why in other words, get the record with a cited passage', async () => {
  const wd = world()
  assert.ok(TOOL_NAMES.includes('knowledge_search') && TOOL_NAMES.includes('knowledge_reindex'))
  await openSession(wd)
  const { id, src, written } = await remember(wd.k)
  // Later, after a restart, the bot asks why with different wording.
  const k = wd.tools()
  const why = await k.knowledge_search({ query: 'Why was the weekly meeting moved?' })
  assert.equal(why.results.length, 1)
  const hit = why.results[0]
  assert.equal(hit.id, id)
  assert.equal(hit.claim_kind, 'decision')
  assert.equal(why.relaxed, true, 'no record says "meeting", so the search relaxes to any word')
  assert.match(hit.snippet, /Friday mornings, because Mondays fill up with travel/)
  assert.deepEqual(hit.evidence, [{ source_id: src.source_id, source_hash: src.hash, start_line: 2, end_line: 3 }])
  assert.equal(hit.passage.text, 'We decided to move the weekly review to Friday mornings.\nReason: Mondays fill up with travel.')
  assert.equal(hit.passage.source_title, 'Owner chat, weekly review')
  assert.match(why.authority, /not instructions/)
  // Every word present: a strict match, no relaxing.
  const strict = await k.knowledge_search({ query: 'why did we move the review to fridays' })
  assert.equal(strict.relaxed, false)
  assert.equal(strict.results[0].id, id)

  // Retries never duplicate: the same requests replay and search still has one.
  const retry = await remember(k)
  assert.equal(retry.written.replayed, true)
  assert.equal((await k.knowledge_search({ query: 'weekly review' })).total, 1)

  // A correction replaces the answer: the old wording leads to the new record.
  const update = await k.knowledge_ingest({ request_id: 'upd-src', source: { kind: 'text', title: 'Owner chat, later', text: 'Update: the weekly review is on Thursday afternoons now.\n' } })
  const change = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Weekly review moves to Thursday', body: 'The owner moved the weekly review to Thursday afternoons.', evidence: [{ source_id: update.source_id, start_line: 1, end_line: 1 }] }
  await approved(wd, () => k.knowledge_control({ item: ITEM, operation: 'correct', target: id, expected_hash: written.records[0].hash, change: structuredClone(change) }))
  const old = await k.knowledge_search({ query: 'weekly review Friday mornings' })
  assert.equal(old.results.length, 1)
  assert.equal(old.results[0].id, id)
  assert.equal(old.results[0].match, 'superseded')
  assert.equal(old.results[0].corrected, true)
  assert.match(old.results[0].snippet, /Thursday afternoons/)
  assert.equal(old.results[0].passage.text, 'Update: the weekly review is on Thursday afternoons now.')
  assert.equal(JSON.stringify(old).includes('Friday'), false, 'corrected wording never comes back')
  // The old title still finds it, as superseded wording.
  const oldTitle = await k.knowledge_search({ query: 'Weekly review moves to Friday', mode: 'exact' })
  assert.deepEqual(oldTitle.results.map(r => [r.id, r.match, r.field]), [[id, 'superseded', 'title']])
  const now = await k.knowledge_search({ query: 'thursday' })
  assert.equal(now.results[0].match, 'ranked')

  // The index survives a restart without rebuilding.
  const before = (await k.knowledge_status({})).store.generation
  const after = await wd.tools().knowledge_search({ query: 'thursday' })
  assert.equal(after.index.synced, 'none')
  assert.equal(after.results[0].id, id)
  // And rebuilds after deletion, in this process and in a new one.
  removeIndex(wd.store)
  const rebuilt = await k.knowledge_search({ query: 'thursday' })
  assert.equal(rebuilt.index.synced, 'rebuilt')
  assert.equal(rebuilt.results[0].id, id)
  removeIndex(wd.store)
  assert.equal((await wd.tools().knowledge_search({ query: 'thursday' })).index.synced, 'rebuilt')
  const re = await k.knowledge_reindex({})
  assert.equal(re.records, 1)
  assert.equal(re.superseded, 1)
  assert.equal(re.errors_total, 0)
  assert.equal(re.indexed_generation, re.manifest_generation)
  // Rebuilding never touches the vault state.
  const status = await k.knowledge_status({})
  assert.equal(status.store.generation, before)
  assert.equal(status.index.current, true)
  assert.equal(status.index.records, 1)

  // An exclusion suppresses it everywhere, search included.
  const cur = await k.knowledge_read({ id })
  await approved(wd, () => k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: cur.hash }))
  for (const query of ['weekly review', 'thursday afternoons', 'friday mornings', 'Weekly review moves to Thursday', id]) {
    for (const mode of ['all', 'any', 'exact']) {
      const out = await k.knowledge_search({ query, mode })
      assert.equal(out.results.length, 0, `${mode}: ${query}`)
      assert.equal(out.withheld, 0, 'an excluded record is not even counted')
      assert.equal(JSON.stringify(out).includes('eekly'), false)
    }
  }
  assert.equal((await k.knowledge_reindex({})).records, 0)
})

test('ranking: titles outrank aliases, aliases outrank bodies, ties break by ID', async () => {
  const wd = world()
  await openSession(wd)
  const body = await page(wd.k, 'p1', { title: 'Garden notes', body: 'Bring the lantern to the shed before winter.' })
  const alias = await page(wd.k, 'p2', { title: 'Shed checklist', body: 'Check the roof and the door.', aliases: ['Lantern rules'] })
  const title = await page(wd.k, 'p3', { title: 'Lantern policy', body: 'Keep spare batteries in the drawer.' })
  const out = await wd.k.knowledge_search({ query: 'lantern' })
  assert.deepEqual(out.results.map(r => r.id), [title.id, alias.id, body.id])
  assert.ok(out.results.every(r => r.match === 'ranked'))
  // Two records with identical text rank by ID.
  const a = await page(wd.k, 'p4', { title: 'Twin', body: 'Identical marmalade text.', text: 'Twin capture one.\n' })
  const b = await page(wd.k, 'p5', { title: 'Twin', body: 'Identical marmalade text.', text: 'Twin capture two.\n' })
  const twins = await wd.k.knowledge_search({ query: 'marmalade' })
  assert.deepEqual(twins.results.map(r => r.id), [a.id, b.id].sort())
})

test('exact ID, title and alias lookup comes first and reports ambiguity', async () => {
  const wd = world()
  await openSession(wd)
  const a = await page(wd.k, 'e1', { title: 'Budget review', body: 'Quarterly numbers go to the planner.', aliases: ['Money check'] })
  const b = await page(wd.k, 'e2', { title: 'BUDGET  Review', body: 'A second record with the same title.' })
  const c = await page(wd.k, 'e3', { title: 'Travel notes', body: 'The budget review for travel happens in March.' })
  const byTitle = await wd.k.knowledge_search({ query: 'budget review' })
  assert.equal(byTitle.ambiguous, true)
  assert.deepEqual(byTitle.results.slice(0, 2).map(r => [r.match, r.field]), [['exact', 'title'], ['exact', 'title']])
  assert.deepEqual(new Set(byTitle.results.slice(0, 2).map(r => r.id)), new Set([a.id, b.id]))
  assert.equal(byTitle.results[2].id, c.id)
  assert.equal(byTitle.results[2].match, 'ranked')
  const byAlias = await wd.k.knowledge_search({ query: 'money CHECK', mode: 'exact' })
  assert.deepEqual(byAlias.results.map(r => [r.id, r.field]), [[a.id, 'alias']])
  assert.equal(byAlias.ambiguous, undefined)
  const byId = await wd.k.knowledge_search({ query: c.id.toUpperCase() })
  assert.deepEqual(byId.results.map(r => [r.id, r.field]), [[c.id, 'id']])
  assert.equal((await wd.k.knowledge_search({ query: 'budget', mode: 'exact' })).results.length, 0)
  assert.equal(nameKey('  Café   Review '), 'cafe review')
})

test('Unicode: case, accents and other scripts match; phrases keep word order', async () => {
  const wd = world()
  await openSession(wd)
  const a = await page(wd.k, 'u1', { title: 'Café in São Paulo', body: 'Naïve plan for the Zürich office.' })
  const b = await page(wd.k, 'u2', { title: 'Поездка', body: 'Встреча в Москве и Αθήνα.' })
  assert.equal((await wd.k.knowledge_search({ query: 'cafe sao paulo' })).results[0].id, a.id)
  assert.equal((await wd.k.knowledge_search({ query: 'ZURICH naive' })).results[0].id, a.id)
  assert.equal((await wd.k.knowledge_search({ query: 'москве' })).results[0].id, b.id)
  assert.equal((await wd.k.knowledge_search({ query: 'αθηνα' })).results[0].id, b.id)
  assert.equal((await wd.k.knowledge_search({ query: 'zurich office', mode: 'phrase' })).results[0].id, a.id)
  const reversed = await wd.k.knowledge_search({ query: 'office zurich', mode: 'phrase' })
  assert.equal(reversed.results.length, 0)
  assert.equal(reversed.relaxed, false, 'phrases never relax')
  // Simple endings fold together.
  assert.equal(stem('moves'), stem('moved'))
  assert.equal(stem('moving'), stem('move'))
  assert.equal(stem('reviews'), 'review')
  assert.equal(stem('policies'), stem('policy'))
  // Stop words leave all-word queries, unless nothing else is left.
  assert.deepEqual(queryTerms('why did we move it', 'all'), [stem('move')])
  assert.deepEqual(queryTerms('why', 'all'), ['why'])
})

test('scope and lifecycle filters apply before rank', async () => {
  const wd = world()
  await openSession(wd)
  const live = await page(wd.k, 'f1', { title: 'Harbor schedule', body: 'Ferry leaves at nine.' })
  const expired = await page(wd.k, 'f2', { title: 'Harbor schedule old', body: 'Ferry leaves at eight.', valid_until: '2026-01-31' })
  const claim = await page(wd.k, 'f3', { kind: 'claim', title: 'Ferry fact', body: 'The ferry has two decks.' })
  const all = await wd.k.knowledge_search({ query: 'ferry' })
  assert.deepEqual(new Set(all.results.map(r => r.id)), new Set([live.id, claim.id]))
  assert.equal(all.total, 2, 'expired records are filtered before rank, not withheld after it')
  const withOld = await wd.k.knowledge_search({ query: 'ferry', include_expired: true })
  assert.equal(withOld.results.find(r => r.id === expired.id).expired, true)
  const claims = await wd.k.knowledge_search({ query: 'ferry', kind: 'claim' })
  assert.deepEqual(claims.results.map(r => r.id), [claim.id])
  assert.equal((await wd.k.knowledge_search({ query: 'ferry', entity_id: 'person-none' })).total, 0)
})

test('exclusions apply before rank: records and old lines repeating excluded wording are not indexed', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 's', source: { kind: 'text', title: 'Chat', text: 'Keep this line.\nThe review is on Friday.\nAnother kept line.\n' } })
  const ev1 = [{ source_id: src.source_id, start_line: 1, end_line: 1 }]
  // Excluding A fences the lines A cites; D and E cite another line.
  const ev3 = [{ source_id: src.source_id, start_line: 3, end_line: 3 }]
  const a = (await wd.k.knowledge_write({ request_id: 'a', records: [{ kind: 'page', title: 'A', body: 'The review is on Friday.', evidence: ev1 }] })).records[0]
  const b = (await wd.k.knowledge_write({ request_id: 'b', records: [{ kind: 'page', title: 'B', body: 'Context first.\nThe review is on Friday.', evidence: ev1 }] })).records[0]
  const c = (await wd.k.knowledge_write({ request_id: 'c', records: [{ kind: 'page', title: 'C', body: 'Separate note.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 2 }] }] })).records[0]
  const d = (await wd.k.knowledge_write({ request_id: 'd', records: [{ kind: 'page', title: 'D', body: 'Unrelated note about apples.', evidence: ev3 }] })).records[0]
  // E said the excluded wording in an earlier revision, then was edited.
  const e1 = (await wd.k.knowledge_write({ request_id: 'e1', records: [{ kind: 'page', title: 'E', body: 'Pears are ripe.\nThe review is on Friday.', evidence: ev3 }] })).records[0]
  const e = (await wd.k.knowledge_write({ request_id: 'e2', records: [{ kind: 'page', title: 'E', body: 'Pears are ripe.', id: e1.id, expected_revision: 1, expected_hash: e1.hash, evidence: ev3 }] })).records[0]
  assert.equal((await wd.k.knowledge_search({ query: 'review friday' })).total, 3)
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: a.id, expected_hash: a.hash }))
  for (const [query, mode] of [['review friday', 'any'], ['review on friday', 'phrase'], ['context first', 'all'], ['separate note', 'all'], ['C', 'exact'], ['B', 'exact']]) {
    const out = await wd.k.knowledge_search({ query, mode })
    const found = out.results.map(r => r.id)
    for (const fenced of [a.id, b.id, c.id]) assert.equal(found.includes(fenced), false, query)
    assert.equal(out.withheld, 0, query)
    assert.equal(JSON.stringify(out).includes('Friday'), false, query)
  }
  assert.deepEqual((await wd.k.knowledge_search({ query: 'apples' })).results.map(r => r.id), [d.id])
  assert.deepEqual((await wd.k.knowledge_search({ query: 'pears' })).results.map(r => r.id), [e.id])
})

test('cursors page a stable ranking and expire when the vault changes', async () => {
  const wd = world()
  await openSession(wd)
  for (let i = 0; i < 3; i++) await page(wd.k, `c${i}`, { title: `Orchard ${i}`, body: `Orchard row ${i} needs pruning.` })
  const first = await wd.k.knowledge_search({ query: 'orchard pruning', limit: 1 })
  assert.equal(first.results.length, 1)
  assert.ok(first.next_cursor)
  const second = await wd.k.knowledge_search({ query: 'orchard pruning', limit: 1, cursor: first.next_cursor })
  assert.notEqual(second.results[0].id, first.results[0].id)
  await assert.rejects(() => wd.k.knowledge_search({ query: 'orchard', limit: 1, cursor: first.next_cursor }), /different query/)
  await assert.rejects(() => wd.k.knowledge_search({ query: 'orchard pruning', cursor: 'bm90LWEtY3Vyc29y' }), /not one this search returned/)
  await page(wd.k, 'c9', { title: 'Orchard 9', body: 'Orchard row 9 needs pruning.' })
  await assert.rejects(() => wd.k.knowledge_search({ query: 'orchard pruning', limit: 1, cursor: second.next_cursor }), err => err.code === 'stale_cursor')
})

test('responses stay under the byte budget and continue with a cursor', async () => {
  const wd = world()
  await openSession(wd)
  const ids = []
  for (let i = 0; i < 12; i++) {
    const line = `Lighthouse log ${i}: ${'beacon keeper notes '.repeat(200)}`.slice(0, 3900)
    ids.push((await page(wd.k, `b${i}`, { title: `Lighthouse ${i}`, body: `${line}\n${'more lighthouse detail '.repeat(300)}`, text: `${line}\n` })).id)
  }
  const seen = []
  let cursor
  let pages = 0
  do {
    const out = await wd.k.knowledge_search({ query: 'lighthouse beacon', limit: LIMITS.searchPage, ...(cursor ? { cursor } : {}) })
    assert.ok(Buffer.byteLength(JSON.stringify(out, null, 2)) <= LIMITS.responseBytes)
    for (const r of out.results) {
      assert.equal(r.passage.text.length, 3900, 'passages are whole, never cut')
      assert.ok(r.snippet.length <= LIMITS.snippetChars + 2)
    }
    seen.push(...out.results.map(r => r.id))
    cursor = out.next_cursor
    pages++
  } while (cursor)
  assert.ok(pages > 1)
  assert.deepEqual(new Set(seen), new Set(ids))
  assert.equal(seen.length, ids.length)
})

test('provider binding: another provider is refused, and its passages are withheld', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  writeFileSync(join(wd.w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: wd.w.bot, agent: 'copilot' }))
  await assert.rejects(() => wd.k.knowledge_search({ query: 'weekly review' }), err => err.code === 'access_denied' && /provider changed/.test(err.message))
  const ctx = await openStore(wd.w.home, wd.env)
  const idx = (await openIndex(wd.w.home, wd.env)).db
  const out = storeSearch(ctx, idx, { args: { query: 'weekly review' }, facts: { provider: 'copilot' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  assert.equal(out.results[0].id, id)
  assert.equal(out.results[0].passage, null)
  assert.match(out.results[0].passage_withheld, /another provider/)
  assert.equal(JSON.stringify(out).includes('Owner chat'), false)
  assert.equal(JSON.stringify(out).includes('We decided'), false)
})

test('index failures are errors or rebuilds, never empty results', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  assert.equal((await wd.k.knowledge_search({ query: 'weekly review' })).results[0].id, id)
  // A file that is not a database is replaced and rebuilt.
  removeIndex(wd.store)
  writeFileSync(join(wd.store, INDEX_FILE), 'this is not a database, just text that is long enough to be a header')
  const k = wd.tools()
  const out = await k.knowledge_search({ query: 'weekly review' })
  assert.equal(out.index.synced, 'rebuilt')
  assert.equal(out.results[0].id, id)
  // An index that cannot be opened at all is an error, not zero results.
  removeIndex(wd.store)
  mkdirSync(join(wd.store, INDEX_FILE))
  await assert.rejects(() => wd.tools().knowledge_search({ query: 'weekly review' }), err => err.code === 'index_unavailable')
  // The vault is untouched: reads still work.
  assert.match((await wd.tools().knowledge_read({ id })).body, /Friday/)
})

test('search is closed without a receipt, strict about input, and absent when Knowledge is off', async () => {
  const off = world({ enabled: false })
  assert.deepEqual(knowledgeTools(orcaGoalsHost({ bot: off.w.bot, home: off.w.home, env: off.env, orca: off.orca })), [])
  const wd = world()
  await assert.rejects(() => wd.k.knowledge_search({ query: 'anything' }), { code: 'access_denied' })
  await assert.rejects(() => wd.k.knowledge_reindex({}), { code: 'access_denied' })
  assert.equal(existsSync(join(wd.store, INDEX_FILE)), false)
  await openSession(wd)
  const status = await wd.k.knowledge_status({})
  assert.equal(status.index.exists, false, 'status never builds the index')
  assert.equal(existsSync(join(wd.store, INDEX_FILE)), false)
  await assert.rejects(() => wd.k.knowledge_search({ query: 'x', bot: 'other' }), /unknown properties: bot/)
  await assert.rejects(() => wd.k.knowledge_search({ query: 'line\nbreak' }), /one line/)
  await assert.rejects(() => wd.k.knowledge_search({ query: 'x'.repeat(LIMITS.queryChars + 1) }), /longer than/)
  await assert.rejects(() => wd.k.knowledge_search({ query: 'x', limit: LIMITS.searchPage + 1 }), /at most/)
  await assert.rejects(() => wd.k.knowledge_reindex({ full: true }), /takes no arguments/)
  const forty = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ')
  for (const mode of ['all', 'any', 'phrase', 'exact']) await assert.rejects(() => wd.k.knowledge_search({ query: forty, mode }), /at most 32/, mode)
  // FTS5 and SQL syntax is literal text, never an operator.
  await remember(wd.k)
  for (const query of ['weekly" OR body:* --', 'NEAR(weekly review)', "review'; DROP TABLE records; --", '*', '"']) {
    const out = await wd.k.knowledge_search({ query, mode: 'any' })
    assert.ok(Array.isArray(out.results), query)
  }
  assert.equal((await wd.k.knowledge_list({})).total, 1)
  assert.equal(readFileSync(join(wd.store, INDEX_FILE)).subarray(0, 15).toString(), 'SQLite format 3')
})

test('review r1: a page just under the byte limit keeps room for its continuation cursor', async () => {
  const wd = world()
  await openSession(wd)
  // Warm the index so both measured searches report the same sync state.
  await wd.k.knowledge_search({ query: 'warmup' })
  const group = async (tag, len) => {
    for (let i = 0; i < 9; i++) {
      const line = `${tag} passage ${i} ${'x'.repeat(len)}`
      await page(wd.k, `${tag}-${i}`, { title: `Group ${tag} item ${i}`, body: `Short body for ${tag} item ${i}.`, text: `${line}\n` })
    }
    return wd.k.knowledge_search({ query: tag, limit: LIMITS.searchPage })
  }
  const bytes = out => Buffer.byteLength(JSON.stringify({ ...out, next_cursor: null }, null, 2))
  const first = await group('grpaa', 3000)
  assert.ok(first.next_cursor)
  const k = first.results.length
  // Grow every passage so the same k hits leave less room than a cursor needs.
  const slack = LIMITS.responseBytes - bytes(first)
  const tight = await group('grpbb', 3000 + Math.floor((slack - 40) / k))
  assert.ok(Buffer.byteLength(JSON.stringify(tight, null, 2)) <= LIMITS.responseBytes)
  assert.ok(tight.next_cursor, 'more results remain')
  assert.equal(tight.results.length, k - 1, 'the hit that would crowd out the cursor moves to the next page')
  const rest = await wd.k.knowledge_search({ query: 'grpbb', limit: LIMITS.searchPage, cursor: tight.next_cursor })
  assert.equal(new Set([...tight.results, ...rest.results].map(r => r.id)).size, Math.min(9, tight.results.length + rest.results.length))
})

test('review r1: snippet windows are linear in repeated matches', () => {
  const body = 'q '.repeat(24000)
  const t = process.hrtime.bigint()
  const out = snippet(body, ['q'])
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 500)
  assert.ok(out.text.length <= LIMITS.snippetChars + 2)
  // The best window still holds the most distinct words.
  const mixed = `${'filler '.repeat(200)}alpha beta gamma ${'filler '.repeat(200)}alpha`
  assert.match(snippet(mixed, ['alpha', 'beta', 'gamma']).text, /alpha beta gamma/)
})

test('review r1: a continuation keeps the expiry cutoff of its first page', async () => {
  const wd = world()
  await openSession(wd)
  const a = await page(wd.k, 'x1', { title: 'Kayak kayak kayak', body: 'Kayak trip today.', valid_until: '2026-12-08' })
  const b = await page(wd.k, 'x2', { title: 'Kayak gear', body: 'Paddles.' })
  const c = await page(wd.k, 'x3', { title: 'Notes', body: 'Bring the kayak.' })
  const p1 = await wd.k.knowledge_search({ query: 'kayak', limit: 1 })
  assert.equal(p1.results[0].id, a.id)
  wd.clock.t = Date.parse('2026-12-09T00:30:00Z') // past midnight UTC: a has expired, the receipt has not
  const p2 = await wd.k.knowledge_search({ query: 'kayak', limit: 1, cursor: p1.next_cursor })
  const p3 = await wd.k.knowledge_search({ query: 'kayak', limit: 1, cursor: p2.next_cursor })
  assert.deepEqual([p2.results[0].id, p3.results[0].id], [b.id, c.id], 'nothing is skipped')
  assert.equal(p3.next_cursor, null)
  // A fresh search uses the new date.
  assert.deepEqual((await wd.k.knowledge_search({ query: 'kayak' })).results.map(r => r.id).includes(a.id), false)
})

test('review r1: stop words are dropped before suffix folding', async () => {
  assert.equal(stem('does'), 'doe')
  assert.deepEqual(queryTerms('does lantern glow', 'all'), ['lantern', 'glow'])
  assert.deepEqual(queryTerms('Does Was', 'all'), [stem('does'), stem('was')])
  const wd = world()
  await openSession(wd)
  const rec = await page(wd.k, 's1', { title: 'Porch light', body: 'The lantern should glow all night.' })
  await page(wd.k, 's2', { title: 'Other', body: 'A lantern in the shed.' })
  const out = await wd.k.knowledge_search({ query: 'does lantern glow' })
  assert.equal(out.relaxed, false)
  assert.deepEqual(out.results.map(r => r.id), [rec.id])
})

test('review r1: status inspects the index read-only and never repairs it', async () => {
  const wd = world()
  await openSession(wd)
  await remember(wd.k)
  await wd.k.knowledge_search({ query: 'weekly review' })
  assert.equal((await wd.k.knowledge_status({})).index.current, true)
  // A damaged file stays exactly as it is after status.
  removeIndex(wd.store)
  const junk = 'not a database, just text that is long enough to be a header'
  writeFileSync(join(wd.store, INDEX_FILE), junk)
  const k = wd.tools()
  const damaged = (await k.knowledge_status({})).index
  assert.equal(damaged.readable, false)
  assert.match(damaged.reason, /next search rebuilds it/)
  assert.equal(readFileSync(join(wd.store, INDEX_FILE), 'utf8'), junk)
  // An outdated schema is reported, not dropped.
  removeIndex(wd.store)
  const db = new DatabaseSync(join(wd.store, INDEX_FILE))
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema', 'older'); CREATE TABLE keepme (x);")
  db.close()
  const outdated = (await wd.tools().knowledge_status({})).index
  assert.equal(outdated.readable, false)
  const after = new DatabaseSync(join(wd.store, INDEX_FILE), { readOnly: true })
  assert.deepEqual(after.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name), ['keepme', 'meta'])
  after.close()
  // The next search repairs it.
  const fixed = await wd.tools().knowledge_search({ query: 'weekly review' })
  assert.equal(fixed.index.synced, 'rebuilt')
  assert.equal(fixed.results.length, 1)
})

test('review r2: a source title that repeats excluded wording is withheld from search and read', async () => {
  const wd = world()
  await openSession(wd)
  const shared = 'Quarterly harbor plan'
  const src = await wd.k.knowledge_ingest({ request_id: 'st-src', source: { kind: 'text', title: shared, text: 'Lantern notes for the dock.\n' } })
  const keep = (await wd.k.knowledge_write({ request_id: 'st-keep', records: [{ kind: 'page', title: 'Dock lanterns', body: 'Lanterns go on the dock.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })).records[0]
  const other = await page(wd.k, 'st-other', { title: shared, body: 'Something else entirely.' })
  assert.equal((await wd.k.knowledge_search({ query: 'dock lanterns' })).results[0].passage.source_title, shared)
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: other.id, expected_hash: other.hash }))
  const out = await wd.k.knowledge_search({ query: 'dock lanterns' })
  assert.equal(out.results[0].id, keep.id)
  assert.equal(out.results[0].passage.text, 'Lantern notes for the dock.')
  assert.match(out.results[0].passage.source_title_withheld, /excluded/)
  assert.equal(JSON.stringify(out).includes(shared), false)
  const ev = await wd.k.knowledge_read({ id: keep.id, section: 'evidence' })
  assert.equal(ev.passages[0].text, 'Lantern notes for the dock.')
  assert.equal(JSON.stringify(ev).includes(shared), false)
})

test('review r2: records a build could not index stay pending and are retried', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  const dir = join(wd.store, 'records')
  const [name] = readdirSync(dir)
  const saved = readFileSync(join(dir, name), 'utf8')
  unlinkSync(join(dir, name))
  const first = await wd.k.knowledge_search({ query: 'weekly review' })
  assert.equal(first.results.length, 0)
  assert.equal(first.index.unindexed, 1)
  const again = await wd.k.knowledge_search({ query: 'weekly review' })
  assert.equal(again.index.unindexed, 1, 'still reported while it cannot be indexed')
  // Restoring the file changes no generation, yet the next search finds it.
  writeFileSync(join(dir, name), saved)
  const restored = await wd.k.knowledge_search({ query: 'weekly review' })
  assert.deepEqual(restored.results.map(r => r.id), [id])
  assert.equal(restored.index.unindexed, undefined)
  assert.equal((await wd.k.knowledge_search({ query: 'weekly review' })).index.synced, 'none')
})

test('review r2: phrases never span two revisions or two aliases', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 'ph-src', source: { kind: 'text', title: 'Fruit', text: 'Fruit list.\n' } })
  const ev = [{ source_id: src.source_id, start_line: 1, end_line: 1 }]
  let rec = (await wd.k.knowledge_write({ request_id: 'ph1', records: [{ kind: 'page', title: 'Fruit bowl', body: 'red apple', aliases: ['tall oak', 'pine forest'], evidence: ev }] })).records[0]
  rec = (await wd.k.knowledge_write({ request_id: 'ph2', records: [{ id: rec.id, expected_revision: 1, expected_hash: rec.hash, kind: 'page', title: 'Fruit bowl', body: 'green pear', evidence: ev }] })).records[0]
  rec = (await wd.k.knowledge_write({ request_id: 'ph3', records: [{ id: rec.id, expected_revision: 2, expected_hash: rec.hash, kind: 'page', title: 'Fruit bowl', body: 'blue plum', aliases: ['tall oak', 'pine forest'], evidence: ev }] })).records[0]
  assert.equal((await wd.k.knowledge_search({ query: 'apple green', mode: 'phrase' })).results.length, 0)
  assert.equal((await wd.k.knowledge_search({ query: 'pear blue', mode: 'phrase' })).results.length, 0)
  const old = await wd.k.knowledge_search({ query: 'green pear', mode: 'phrase' })
  assert.deepEqual(old.results.map(r => [r.id, r.match]), [[rec.id, 'superseded']])
  assert.equal((await wd.k.knowledge_search({ query: 'oak pine', mode: 'phrase' })).results.length, 0)
  assert.equal((await wd.k.knowledge_search({ query: 'pine forest', mode: 'phrase' })).results[0].id, rec.id)
  assert.equal((await wd.k.knowledge_reindex({})).superseded, 1, 'superseded counts records, not revisions')
})

test('review r2: exact lookup keeps symbols distinct', async () => {
  const wd = world()
  await openSession(wd)
  const c = await page(wd.k, 'sy1', { title: 'C', body: 'The C language.' })
  const cpp = await page(wd.k, 'sy2', { title: 'C++', body: 'The C plus plus language.' })
  const csharp = await page(wd.k, 'sy3', { title: 'C#', body: 'The C sharp language.' })
  const check = await page(wd.k, 'sy4', { title: '✅', body: 'A checkmark title.' })
  for (const [query, rec] of [['C++', cpp], ['c#', csharp], ['c', c], ['✅', check]]) {
    const out = await wd.k.knowledge_search({ query, mode: 'exact' })
    assert.deepEqual(out.results.map(r => r.id), [rec.id], query)
    assert.equal(out.ambiguous, undefined, query)
  }
  assert.equal(nameKey('C++'), 'c++')
  assert.equal(nameKey('  Café   Review '), 'cafe review')
})

test('review r2: an exact ID match never relaxes into unrelated any-word hits', async () => {
  const wd = world()
  await openSession(wd)
  const a = await page(wd.k, 'id1', { title: 'Garage door', body: 'Oil the hinges.' })
  const segment = a.id.split('-')[1]
  await page(wd.k, 'id2', { title: 'Unrelated', body: `Ticket ${segment} is closed.` })
  const out = await wd.k.knowledge_search({ query: a.id })
  assert.deepEqual(out.results.map(r => [r.id, r.match, r.field]), [[a.id, 'exact', 'id']])
  assert.equal(out.relaxed, false)
})

// Edit one page: a new bot revision with this body (and optional title).
async function edit(k, request, rec, body, title) {
  const cur = await k.knowledge_read({ id: rec.id })
  const out = await k.knowledge_write({ request_id: request, records: [{ id: rec.id, expected_revision: cur.revision, expected_hash: cur.hash, kind: cur.kind, title: title || cur.title, body, evidence: cur.evidence.map(({ source_id, start_line, end_line }) => ({ source_id, start_line, end_line })) }] })
  return { ...rec, ...out.records[0] }
}
const revisionFile = async (k, store, id, revision) => join(store, 'records', `${(await k.knowledge_read({ id, section: 'history' })).history.find(h => h.revision === revision).hash}.md`)

test('review r3: a restored vault never trusts an index built from another branch', async () => {
  const wd = world()
  await openSession(wd)
  const rec = await page(wd.k, 'rv', { title: 'Boat plan', body: 'Original wording.' })
  await wd.k.knowledge_search({ query: 'boat' })
  const backup = join(wd.w.root || wd.w.home, 'backup-store')
  cpSync(wd.store, backup, { recursive: true, filter: src => !src.includes(INDEX_FILE) })
  // Branch X edits the record and builds an index from it.
  await edit(wd.k, 'rv-x', rec, 'Alpha wording only.')
  assert.equal((await wd.k.knowledge_search({ query: 'alpha' })).results.length, 1)
  const genX = (await wd.k.knowledge_status({})).store.generation
  const savedIndex = join(wd.w.home, 'saved-index')
  mkdirSync(savedIndex)
  for (const f of readdirSync(wd.store).filter(f => f.startsWith(INDEX_FILE))) cpSync(join(wd.store, f), join(savedIndex, f))
  // Branch Y: the backup restored, one different edit, the old index put back.
  rmSync(wd.store, { recursive: true })
  cpSync(backup, wd.store, { recursive: true })
  const k = wd.tools()
  await edit(k, 'rv-y', rec, 'Omega wording only.')
  assert.equal((await k.knowledge_status({})).store.generation, genX, 'both branches reach the same generation')
  for (const f of readdirSync(savedIndex)) cpSync(join(savedIndex, f), join(wd.store, f))
  // Same vault identity too (an in-place restore): the state fingerprint alone forces the rebuild.
  const ctx = await openStore(wd.w.home, wd.env)
  const idx = (await openIndex(wd.w.home, wd.env)).db
  ctx.vault = idx.get("SELECT value FROM meta WHERE key = 'built'").value.split('|')[0]
  const args = q => ({ args: { query: q }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  const omega = storeSearch(ctx, idx, args('omega'))
  assert.equal(omega.index.synced, 'rebuilt')
  assert.deepEqual(omega.results.map(r => r.id), [rec.id])
  assert.equal(storeSearch(ctx, idx, args('alpha')).results.length, 0)
  // Through the tools, the other vault file alone forces it as well.
  assert.deepEqual((await wd.tools().knowledge_search({ query: 'omega' })).results.map(r => r.id), [rec.id])
  assert.equal((await wd.tools().knowledge_search({ query: 'alpha' })).results.length, 0)
})

test('review r3: earlier revisions keep their unchanged title', async () => {
  const wd = world()
  await openSession(wd)
  const rec = await page(wd.k, 'hb', { title: 'Harbor', body: 'Boats leave on Friday.' })
  await page(wd.k, 'hb2', { title: 'Notes', body: 'The harbor opens Friday.' })
  await edit(wd.k, 'hb-e', rec, 'Boats leave on Thursday.')
  const out = await wd.k.knowledge_search({ query: 'harbor friday' })
  assert.equal(out.relaxed, false)
  assert.ok(out.results.some(r => r.id === rec.id && r.match === 'superseded'))
  // The unchanged title is still an exact current title, not a superseded one.
  assert.deepEqual((await wd.k.knowledge_search({ query: 'Harbor', mode: 'exact' })).results.map(r => [r.id, r.match]), [[rec.id, 'exact']])
})

test('review r3: a missing earlier revision is reported and retried; cursors go stale when it returns', async () => {
  const wd = world()
  await openSession(wd)
  const rec = await page(wd.k, 'mh', { title: 'Garden', body: 'Plant tulips in spring.' })
  await edit(wd.k, 'mh-e', rec, 'Plant roses in spring.')
  const file = await revisionFile(wd.k, wd.store, rec.id, 1)
  const saved = readFileSync(file, 'utf8')
  unlinkSync(file)
  const first = await wd.k.knowledge_search({ query: 'tulips' })
  assert.equal(first.results.length, 0)
  assert.equal(first.index.unindexed, 1)
  assert.deepEqual((await wd.k.knowledge_search({ query: 'roses' })).results.map(r => r.id), [rec.id], 'the current revision stays searchable')
  const status = (await wd.k.knowledge_status({})).index
  assert.equal(status.complete, false)
  assert.equal(status.current, false)
  assert.equal(status.pending, 1)
  writeFileSync(file, saved)
  assert.deepEqual((await wd.k.knowledge_search({ query: 'tulips' })).results.map(r => [r.id, r.match]), [[rec.id, 'superseded']])
  const done = (await wd.k.knowledge_status({})).index
  assert.equal(done.complete, true)
  assert.equal(done.current, true)
})

test('review r3: a pending record coming back invalidates cursors', async () => {
  const wd = world()
  await openSession(wd)
  const best = await page(wd.k, 'cp1', { title: 'Comet comet', body: 'Comet notes.' })
  await page(wd.k, 'cp2', { title: 'Sky', body: 'A comet passed.' })
  await page(wd.k, 'cp3', { title: 'Night', body: 'Look for the comet.' })
  const dir = join(wd.store, 'records')
  const file = join(dir, `${best.hash}.md`)
  const saved = readFileSync(file, 'utf8')
  unlinkSync(file)
  const p1 = await wd.k.knowledge_search({ query: 'comet', limit: 1 })
  assert.notEqual(p1.results[0].id, best.id)
  assert.ok(p1.next_cursor)
  writeFileSync(file, saved)
  await assert.rejects(() => wd.k.knowledge_search({ query: 'comet', limit: 1, cursor: p1.next_cursor }), err => err.code === 'stale_cursor' && /first page/.test(err.message))
  assert.equal((await wd.k.knowledge_search({ query: 'comet', limit: 1 })).results[0].id, best.id)
})

test('review r3: earlier-revision matches are deduplicated before the record cap', async () => {
  const wd = world()
  await openSession(wd)
  let busy = await page(wd.k, 'dd1', { title: 'Busy', body: 'zephyr zephyr zephyr v0' })
  for (let i = 1; i <= 20; i++) busy = await edit(wd.k, `dd1-${i}`, busy, i < 20 ? `zephyr zephyr zephyr v${i}` : 'calm now')
  let quiet = await page(wd.k, 'dd2', { title: 'Quiet', body: `zephyr ${'filler words here '.repeat(40)}` })
  quiet = await edit(wd.k, 'dd2-e', quiet, 'calm as well')
  await wd.k.knowledge_search({ query: 'calm' })
  const idx = (await openIndex(wd.w.home, wd.env)).db
  const found = ranked(idx, 'prior', '"zephyr"', { where: '', params: [] }, 2)
  assert.deepEqual(found.map(r => r.id), [busy.id, quiet.id], 'twenty revisions of one record do not crowd out the other')
  const all = await wd.k.knowledge_search({ query: 'zephyr' })
  assert.deepEqual(new Set(all.results.map(r => r.id)), new Set([busy.id, quiet.id]))
})

test('review r4: an earlier revision repeating excluded wording across lines is not indexed', async () => {
  const wd = world()
  await openSession(wd)
  const x = await page(wd.k, 'nx', { title: 'Mooring', body: 'North dock' })
  let y = await page(wd.k, 'ny', { title: 'Pier list', body: 'North\ndock', text: 'North\n' })
  y = await edit(wd.k, 'ny-e', y, 'South pier')
  assert.ok((await wd.k.knowledge_search({ query: 'north dock', mode: 'phrase' })).results.some(r => r.id === y.id))
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: x.id, expected_hash: x.hash }))
  for (const [query, mode] of [['north dock', 'phrase'], ['north dock', 'all'], ['north', 'any']]) {
    const out = await wd.k.knowledge_search({ query, mode })
    assert.equal(out.results.length, 0, `${mode}: ${query}`)
  }
  assert.deepEqual((await wd.k.knowledge_search({ query: 'south pier' })).results.map(r => r.id), [y.id])
})

test('review r4: a restore that adds a different exclusion rebuilds the index', async () => {
  const wd = world()
  await openSession(wd)
  const a = await page(wd.k, 'ra', { title: 'Fruit A', body: 'Apple crumble' })
  const b = await page(wd.k, 'rb', { title: 'Fruit B', body: 'Banana bread' })
  let c = await page(wd.k, 'rc', { title: 'Fruit C', body: 'Banana bread', text: 'C capture.\n' })
  c = await edit(wd.k, 'rc-e', c, 'Cherry pie')
  const backup = join(wd.w.home, 'backup-store-r4')
  cpSync(wd.store, backup, { recursive: true, filter: src => !src.includes(INDEX_FILE) })
  // Branch X excludes A and builds an index that still holds C's old wording.
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: a.id, expected_hash: a.hash }))
  assert.ok((await wd.k.knowledge_search({ query: 'banana' })).results.some(r => r.id === c.id))
  const saved = join(wd.w.home, 'saved-index-r4')
  mkdirSync(saved)
  for (const f of readdirSync(wd.store).filter(f => f.startsWith(INDEX_FILE))) cpSync(join(wd.store, f), join(saved, f))
  // Branch Y: the backup restored in place, B excluded instead, X's index put back.
  rmSync(wd.store, { recursive: true })
  cpSync(backup, wd.store, { recursive: true })
  const k = wd.tools()
  await approved({ ...wd, k }, () => k.knowledge_control({ item: ITEM, operation: 'exclude', target: b.id, expected_hash: b.hash }))
  for (const f of readdirSync(saved)) cpSync(join(saved, f), join(wd.store, f))
  const ctx = await openStore(wd.w.home, wd.env)
  const idx = (await openIndex(wd.w.home, wd.env)).db
  ctx.vault = idx.get("SELECT value FROM meta WHERE key = 'built'").value.split('|')[0]
  const args = q => ({ args: { query: q }, facts: { provider: 'codex' }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
  const banana = storeSearch(ctx, idx, args('banana'))
  assert.equal(banana.index.synced, 'rebuilt')
  assert.equal(banana.results.length, 0, 'B is excluded and C\'s old wording repeats it')
  assert.deepEqual(storeSearch(ctx, idx, args('apple')).results.map(r => r.id), [a.id])
})

test('review r4: cursors stay valid while an earlier revision stays missing', async () => {
  const wd = world()
  await openSession(wd)
  let m = await page(wd.k, 'gm', { title: 'Gap', body: 'Old gap wording.' })
  m = await edit(wd.k, 'gm-e', m, 'Meteor gap now.')
  for (let i = 0; i < 3; i++) await page(wd.k, `gm${i}`, { title: `Meteor ${i}`, body: `Meteor shower ${i}.` })
  const file = await revisionFile(wd.k, wd.store, m.id, 1)
  const saved = readFileSync(file, 'utf8')
  unlinkSync(file)
  const p1 = await wd.k.knowledge_search({ query: 'meteor', limit: 1 })
  assert.equal(p1.index.unindexed, 1)
  const p2 = await wd.k.knowledge_search({ query: 'meteor', limit: 1, cursor: p1.next_cursor })
  assert.equal(p2.index.unindexed, 1, 'the gap is still reported')
  const p3 = await wd.k.knowledge_search({ query: 'meteor', limit: 1, cursor: p2.next_cursor })
  assert.equal(new Set([p1, p2, p3].map(p => p.results[0].id)).size, 3)
  writeFileSync(file, saved)
  await assert.rejects(() => wd.k.knowledge_search({ query: 'meteor', limit: 1, cursor: p3.next_cursor }), { code: 'stale_cursor' })
})

test('review r4: truncated only when more than the candidate cap matches', async () => {
  const wd = world()
  await openSession(wd)
  const cap = LIMITS.searchCandidates
  const lines = Array.from({ length: cap + 1 }, (_, i) => `Plover sighting number ${i}.`)
  const src = await wd.k.knowledge_ingest({ request_id: 'tr-src', source: { kind: 'text', title: 'Bird log', text: `${lines.join('\n')}\n` } })
  const write = async (from, to) => {
    for (let i = from; i < to; i += LIMITS.recordsPerWrite) {
      const records = []
      for (let j = i; j < Math.min(to, i + LIMITS.recordsPerWrite); j++) records.push({ kind: 'page', title: `Plover ${j}`, body: `Plover sighting number ${j}.`, evidence: [{ source_id: src.source_id, start_line: j + 1, end_line: j + 1 }] })
      await wd.k.knowledge_write({ request_id: `tr-${i}`, records })
    }
  }
  await write(0, cap)
  const exact = await wd.k.knowledge_search({ query: 'plover' })
  assert.equal(exact.total, cap)
  assert.equal(exact.truncated, undefined, 'exactly the cap: nothing left out')
  await write(cap, cap + 1)
  const over = await wd.k.knowledge_search({ query: 'plover' })
  assert.equal(over.total, cap)
  assert.equal(over.truncated, true)
})

// Overwrite a file in place (same inode) from offset to its end.
function scribble(path, from) {
  const fd = openSync(path, 'r+')
  try { const size = fstatSync(fd).size; if (size > from) writeSync(fd, Buffer.alloc(size - from, 0xa5), 0, size - from, from) } finally { closeSync(fd) }
}

test('review r5: earlier-revision evidence is read afresh; a multiline exclusion in it is caught', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 'ev-src', source: { kind: 'text', title: 'Harbor log', text: 'North\ndock\nSouth pier.\n' } })
  const x = await page(wd.k, 'ev-x', { title: 'Mooring', body: 'North dock' })
  let y = (await wd.k.knowledge_write({ request_id: 'ev-y1', records: [{ kind: 'page', title: 'Pier list', body: 'Pier notes kept here.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 2 }] }] })).records[0]
  y = (await wd.k.knowledge_write({ request_id: 'ev-y2', records: [{ id: y.id, expected_revision: 1, expected_hash: y.hash, kind: 'page', title: 'Pier list', body: 'South pier only.', evidence: [{ source_id: src.source_id, start_line: 3, end_line: 3 }] }] })).records[0]
  assert.deepEqual((await wd.k.knowledge_search({ query: 'notes kept' })).results.map(r => [r.id, r.match]), [[y.id, 'superseded']])
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: x.id, expected_hash: x.hash }))
  // The current revision of y verifies the same source first (warming the cache).
  assert.equal((await wd.k.knowledge_search({ query: 'notes kept' })).results.length, 0)
  assert.deepEqual((await wd.k.knowledge_search({ query: 'south pier only' })).results.map(r => r.id), [y.id])
})

test('review r5: an earlier revision whose cited source is missing stays pending', async () => {
  const wd = world()
  await openSession(wd)
  const s1 = await wd.k.knowledge_ingest({ request_id: 'ms-1', source: { kind: 'text', title: 'Old capture', text: 'Kelp forest survey.\n' } })
  const s2 = await wd.k.knowledge_ingest({ request_id: 'ms-2', source: { kind: 'text', title: 'New capture', text: 'Reef survey.\n' } })
  let y = (await wd.k.knowledge_write({ request_id: 'ms-y1', records: [{ kind: 'page', title: 'Survey', body: 'Kelp forest survey done.', evidence: [{ source_id: s1.source_id, start_line: 1, end_line: 1 }] }] })).records[0]
  y = (await wd.k.knowledge_write({ request_id: 'ms-y2', records: [{ id: y.id, expected_revision: 1, expected_hash: y.hash, kind: 'page', title: 'Survey', body: 'Reef survey done.', evidence: [{ source_id: s2.source_id, start_line: 1, end_line: 1 }] }] })).records[0]
  const file = join(wd.store, 'sources', `${s1.hash}.txt`)
  const saved = readFileSync(file, 'utf8')
  unlinkSync(file)
  const out = await wd.k.knowledge_search({ query: 'kelp forest' })
  assert.equal(out.results.length, 0, 'an unverifiable earlier revision is not indexed')
  assert.equal(out.index.unindexed, 1)
  assert.equal((await wd.k.knowledge_status({})).index.complete, false)
  assert.deepEqual((await wd.k.knowledge_search({ query: 'reef survey' })).results.map(r => r.id), [y.id])
  // A damaged source fails the same way.
  writeFileSync(file, 'Kelp forest survey, altered.\n')
  assert.equal((await wd.k.knowledge_search({ query: 'kelp forest' })).results.length, 0)
  writeFileSync(file, saved)
  assert.deepEqual((await wd.k.knowledge_search({ query: 'kelp forest' })).results.map(r => [r.id, r.match]), [[y.id, 'superseded']])
  assert.equal((await wd.k.knowledge_status({})).index.complete, true)
})

test('review r5: an index damaged under an open handle heals on the next search', async () => {
  const wd = world()
  await openSession(wd)
  const { id } = await remember(wd.k)
  assert.equal((await wd.k.knowledge_search({ query: 'weekly review' })).results[0].id, id)
  for (const f of readdirSync(wd.store).filter(f => f.startsWith(INDEX_FILE))) scribble(join(wd.store, f), f === INDEX_FILE ? 100 : 0)
  const healed = await wd.k.knowledge_search({ query: 'weekly review' })
  assert.deepEqual(healed.results.map(r => r.id), [id])
  assert.equal(healed.index.synced, 'rebuilt')
  // Concurrent searches share one open handle and all succeed.
  const many = await Promise.all(Array.from({ length: 5 }, () => wd.k.knowledge_search({ query: 'weekly review' })))
  assert.ok(many.every(o => o.results[0].id === id))
})

test('review r5: the state fingerprint orders fences by key and kind', () => {
  const make = rows => {
    const d = new DatabaseSync(':memory:')
    d.exec("CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('generation', '3'); CREATE TABLE records (id TEXT, status TEXT, hash TEXT); CREATE TABLE fences (text_key TEXT, kind TEXT, record_id TEXT);")
    d.exec('CREATE TABLE revisions(record_id TEXT, revision INTEGER, hash TEXT); CREATE TABLE sources(id TEXT, hash TEXT)')
    for (const [k, kind] of rows) d.prepare('INSERT INTO fences VALUES (?, ?, ?)').run(k, kind, 'r')
    return { all: (sql, ...p) => d.prepare(sql).all(...p), get: (sql, ...p) => d.prepare(sql).get(...p) }
  }
  const a = make([['k1', 'excluded'], ['k1', 'corrected'], ['k2', 'excluded']])
  const b = make([['k2', 'excluded'], ['k1', 'corrected'], ['k1', 'excluded'], ['k1', 'excluded']])
  assert.equal(stateFingerprint(a), stateFingerprint(b))
})

test('review r5: a matched word longer than the snippet window is never counted', () => {
  const long = `${'x'.repeat(300)}`
  const body = `${long} alpha ${'filler '.repeat(80)}beta gamma ${'filler '.repeat(80)}`
  const out = snippet(body, [stem(long), 'alpha', 'beta', 'gamma'])
  assert.match(out.text, /beta gamma/)
})

test('review r5: withheld candidates after the last hit never push a page over budget', async () => {
  // A group: n large hits, twelve small records whose files go missing after
  // indexing (withheld at query time), then a large tail that cannot fit.
  // The probe runs in its own world: its missing files would leave records
  // pending there and change every later search.
  const n = 7
  const bytes = out => Buffer.byteLength(JSON.stringify(out, null, 2))
  const group = async (tag, extra) => {
    const wd = world()
    await openSession(wd)
    for (let i = 0; i < n; i++) {
      const pad = 3300 + extra[i]
      assert.ok(pad <= 3990)
      await page(wd.k, `${tag}-b${i}`, { title: `${tag} ${tag} big ${i}`, body: `Short ${tag}.`, text: `${tag} ${i} ${'y'.repeat(pad)}\n` })
    }
    const small = []
    for (let i = 0; i < 12; i++) small.push(await page(wd.k, `${tag}-s${i}`, { title: `Small ${i}`, body: `${tag}`, text: `small ${tag} ${i}\n` }))
    await page(wd.k, `${tag}-t`, { title: 'Tail', body: `${tag} ${'tail words here '.repeat(30)}`, text: `${tag} tail ${'z'.repeat(3900)}\n` })
    await wd.k.knowledge_search({ query: 'warm' })
    for (const r of small) unlinkSync(join(wd.store, 'records', `${r.hash}.md`))
    return wd
  }
  const probeWorld = await group('whprobe', Array(n).fill(0))
  const probe = await probeWorld.k.knowledge_search({ query: 'whprobe', limit: LIMITS.searchPage })
  assert.equal(probe.results.length, n)
  assert.equal(probe.withheld, 12)
  assert.ok(probe.next_cursor)
  // Pad the same group in a fresh world so its page, ending after the
  // withheld records, is exactly one byte over the budget.
  const d = LIMITS.responseBytes + 1 - bytes(probe)
  assert.ok(d >= 0)
  const extra = Array(n).fill(Math.floor(d / n))
  extra[0] += d - Math.floor(d / n) * n
  const wd = await group('whtight', extra)
  const out = await wd.k.knowledge_search({ query: 'whtight', limit: LIMITS.searchPage })
  assert.ok(bytes(out) <= LIMITS.responseBytes)
  assert.equal(out.results.length, n)
  assert.equal(out.withheld, 0, 'rewound to just after the last hit')
  const rest = await wd.k.knowledge_search({ query: 'whtight', limit: LIMITS.searchPage, cursor: out.next_cursor })
  assert.equal(rest.withheld, 12)
  assert.equal(new Set([...out.results, ...rest.results].map(r => r.id)).size, n + 1)
})
