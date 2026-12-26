// Knowledge search (PR-C, M2 first part in docs/design/knowledge.md): ranked
// local retrieval over the vault with SQLite FTS5, and the disposable index
// that serves it.
//
// index.sqlite (next to state.sqlite) is derived data only. Every search
// first brings it to the manifest generation it reads, inside that one read
// snapshot of state.sqlite and one write transaction of the index, so a result
// page always describes one committed state. Deleting the file, or a damaged
// one, costs a rebuild and nothing else; the vault and state.sqlite stay the
// source of truth and the index never writes to them.
//
// Retrieval order (design, "Retrieval, privacy, and upkeep"):
//   1. exact lookup: record ID, then normalized title or alias (ambiguity is
//      reported, never resolved by guessing);
//   2. FTS5 BM25 with title, alias and body weights 8, 6 and 1, ID tie-break;
//      mode "all" (default) retries any-word only when no strict match exists;
//   3. superseded wording: earlier revisions of a record (including wording
//      the owner corrected) are indexed separately and lead to the current
//      revision, never to the old text.
// Scope and lifecycle filters (kind, links, expiry) run in SQL before rank.
// Excluded records are never indexed, and a record or old revision line that
// repeats excluded wording is left out of the index, so exclusions apply
// before rank too. Every hit is verified again at query time, exactly like a
// read, before anything is returned.
//
// Matching folds case and diacritics and applies a small built-in English
// suffix folding (plurals, -ed, -ing, final e) to both the indexed text and
// the query. Queries are literal: words are extracted and quoted, so no FTS5
// or SQL syntax from the caller reaches the engine.
//
// Pure domain code: no imports outside lib/knowledge and Node built-ins.
import { createHash } from 'node:crypto'
import { LIMITS, PolicyError } from './policy.mjs'
import { AUTHORITY, CLOSED, StoreError, bodyOf, captureKeys, checkSource, digestOf, excludedHit, generation, inspect, passage, passageKeys, recordPath, textKeys, toRecord, verified, visible } from './store.mjs'

export const INDEX_SCHEMA = 'orca-goals.knowledge.index/5'
export const INDEX_FILE = 'index.sqlite'
// Title, aliases, body.
export const WEIGHTS = [8, 6, 1]

// '_' is a token character only so that BOUNDARY is one token. Query words
// never contain it, so no query can match BOUNDARY, and no phrase can span
// two aliases, two revisions or a removed line.
const TOKENIZE = "tokenize='unicode61 remove_diacritics 2 tokenchars ''_'''"
export const BOUNDARY = ' _b_ '
const INDEX_TABLES = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE docs (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, hash TEXT NOT NULL, kind TEXT NOT NULL, valid_until TEXT) STRICT;
CREATE TABLE links (n INTEGER NOT NULL, kind TEXT NOT NULL, link TEXT NOT NULL, PRIMARY KEY (n, kind, link)) STRICT;
CREATE INDEX links_link ON links (kind, link);
CREATE TABLE prior_docs (p INTEGER PRIMARY KEY, n INTEGER NOT NULL) STRICT;
CREATE INDEX prior_docs_n ON prior_docs (n);
CREATE TABLE pending (id TEXT PRIMARY KEY, reason TEXT NOT NULL) STRICT;
CREATE TABLE inputs (id TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT;
CREATE TABLE names (key TEXT NOT NULL, n INTEGER NOT NULL, field TEXT NOT NULL, superseded INTEGER NOT NULL, PRIMARY KEY (key, n, field, superseded)) STRICT;
CREATE VIRTUAL TABLE fts USING fts5(title, aliases, body, ${TOKENIZE});
CREATE VIRTUAL TABLE prior USING fts5(title, aliases, body, ${TOKENIZE});
`
const INDEX_NAMES = ['meta', 'docs', 'links', 'names', 'prior_docs', 'pending', 'inputs', 'fts', 'prior']

// --- Text folding ------------------------------------------------------------

const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu
const fold = word => word.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()

// A small English suffix folding, applied identically to indexed text and
// queries; consistency matters more than linguistics here.
export function stem(w) {
  if (w.length <= 3 || !/^[a-z]+$/.test(w)) return w
  if (w.endsWith('ies') && w.length > 4) w = `${w.slice(0, -3)}y`
  else if (w.endsWith('sses')) w = w.slice(0, -2)
  else if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1)
  if (w.endsWith('ing') && w.length >= 6) w = w.slice(0, -3)
  else if (w.endsWith('ed') && w.length >= 5) w = w.slice(0, -2)
  if (/([b-df-hj-km-np-rt-y])\1$/.test(w)) w = w.slice(0, -1)
  if (w.endsWith('e') && w.length > 3) w = w.slice(0, -1)
  return w
}

// Words of a text with their positions in the original string.
export function words(text, { stemmed = true } = {}) {
  const out = []
  for (const m of String(text).matchAll(WORD)) {
    const f = fold(m[0])
    if (!f) continue
    out.push({ w: stemmed ? stem(f) : f, start: m.index, end: m.index + m[0].length })
  }
  return out
}

export const indexText = text => words(text).map(t => t.w).join(' ')
// The exact-lookup key for a title, alias or query: folded words, no suffix
// folding, single spaces.
// The exact-lookup key for a title, alias or query: case, accents and
// spacing folded, every other character kept, so "C", "C#" and "C++" stay
// distinct and a symbol-only title still has a key.
export const nameKey = text => String(text).normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().trim().replace(/\s+/g, ' ')
// Segments joined with BOUNDARY, so phrases stay inside one segment.
const joined = parts => parts.map(indexText).filter(Boolean).join(BOUNDARY)

// Dropped from all/any queries (never from phrases or exact lookups) unless
// the query has nothing else.
const STOP = new Set('a an and are as at be been but by did do does for from had has have how i if in is it its me my of on or our so that the their them they this to us was we were what when where which who whom why will with you your'.split(' '))

// The distinct-word limit holds for every mode, exact lookups included.
export function checkQuery(query) {
  const n = new Set(words(query).map(t => t.w)).size
  if (n > LIMITS.queryTerms) throw new PolicyError(`query has ${n} distinct words; use at most ${LIMITS.queryTerms}`)
}

export function queryTerms(query, mode) {
  checkQuery(query)
  if (mode === 'phrase') return words(query).map(t => t.w)
  // Stop words are matched on the folded word before suffix folding, so
  // "does" is dropped rather than becoming a required "doe".
  const folded = words(query, { stemmed: false })
  const all = [...new Set(folded.map(t => stem(t.w)))]
  const kept = [...new Set(folded.filter(t => !STOP.has(t.w)).map(t => stem(t.w)))]
  return kept.length ? kept : all
}

// FTS5 expressions from literal words only. Words hold letters and digits, so
// quoting each is enough to keep FTS5 operators out.
const quote = w => `"${w}"`
const expression = (terms, how) => how === 'phrase' ? quote(terms.join(' ')) : terms.map(quote).join(how === 'any' ? ' OR ' : ' ')

// --- Index lifecycle -----------------------------------------------------------

// Create the index schema, or replace one with another schema. The index is
// disposable: anything unexpected is dropped and rebuilt, never trusted.
// empty drops a good one too, so the next search rebuilds it from the vault.
// An index with unmasked wording is not good: a process of an earlier version
// that has the file open fills the tables of this schema too, but the state it
// says they were built from does not start with MASKED.
const MASKED = 'masked|'
const builtFrom = ctx => `${MASKED}${String(ctx.vault || '')}|${stateFingerprint(ctx.db)}`
const unmasked = idx => { const built = metaValue(idx, 'built'); return Boolean(built) && !built.startsWith(MASKED) }
export function prepareIndex(idx, { empty = false } = {}) {
  idx.immediate(() => {
    const tables = new Set(idx.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(r => r.name))
    const schema = tables.has('meta') ? idx.get("SELECT value FROM meta WHERE key = 'schema'")?.value : null
    if (!empty && schema === INDEX_SCHEMA && INDEX_NAMES.every(t => tables.has(t)) && !unmasked(idx)) return
    recreate(idx, tables)
  })
}

// New tables, not deleted rows: FTS5 keeps the terms of a deleted row.
function recreate(idx, tables = new Set(INDEX_NAMES)) {
  for (const t of INDEX_NAMES) if (tables.has(t)) idx.exec(`DROP TABLE ${t}`)
  idx.exec(INDEX_TABLES)
  idx.run("INSERT INTO meta (key, value) VALUES ('schema', ?)", INDEX_SCHEMA)
  idx.run("INSERT INTO meta (key, value) VALUES ('generation', '-1')")
  idx.run("INSERT INTO meta (key, value) VALUES ('built', '')")
  idx.run("INSERT INTO meta (key, value) VALUES ('epoch', '')")
}

const metaValue = (idx, key) => idx.get('SELECT value FROM meta WHERE key = ?', key)?.value
const setMeta = (idx, key, value) => idx.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, String(value))

// Every link counts as current while indexing: link status lives outside the
// vault and is checked again at query time.
const allLinksActive = ({ memory_ids = [], entity_ids = [] }) => ({ memory: Object.fromEntries(memory_ids.map(id => [id, 'active'])), entity: Object.fromEntries(entity_ids.map(id => [id, 'active'])) })

function clearIndex(idx) {
  idx.run("DELETE FROM meta WHERE key LIKE 'sources:%'")
  for (const t of ['docs', 'links', 'names', 'prior_docs', 'pending', 'inputs']) idx.run(`DELETE FROM ${t}`)
  idx.run('DELETE FROM fts')
  idx.run('DELETE FROM prior')
}

// Earlier revisions, one entry each. A revision whose body (whole, by
// paragraph or by line, with line breaks folded to spaces), title, aliases or
// cited passages repeat wording the owner excluded is left out entirely, the
// same test a current revision passes before it is shown. Each row keeps its
// whole title and aliases, so a query mixing an unchanged title with old body
// wording still matches. Unreadable revision files are returned as missing,
// so the record stays pending.
function olderRevisions(ctx, rec, sources) {
  const out = []
  const missing = []
  for (const h of rec.history.slice(0, -1)) {
    const f = inspect(ctx.io, recordPath(h.hash), { fresh: true })
    if (!f.ok || f.hash !== h.hash) { missing.push(h.revision); continue }
    const body = bodyOf(f.text)
    const title = typeof f.meta?.title === 'string' ? f.meta.title : ''
    const aliases = Array.isArray(f.meta?.aliases) ? f.meta.aliases.filter(a => typeof a === 'string') : []
    const keys = new Set([...captureKeys(body), ...textKeys(title), ...aliases.flatMap(a => [...textKeys(a)])])
    // Cited sources are read and hashed afresh (a cached verification has no
    // text for whole-passage keys) and must match the citation. Anything
    // unverifiable fails closed: the revision is not indexed and the record
    // stays pending.
    let unverified = false
    for (const e of Array.isArray(f.meta?.evidence) ? f.meta.evidence : []) {
      sources.add(e.source_id)
      const got = checkSource(ctx, e.source_id, { fresh: true, internal: true })
      if (!got.ok || typeof got.text !== 'string' || got.src.hash !== e.source_hash) { unverified = true; break }
      for (const k of passageKeys(got, e)) keys.add(k)
    }
    if (unverified) { missing.push(h.revision); continue }
    if (excludedHit(ctx.db, keys)) continue
    out.push(visible(ctx, { title, aliases, body }))
  }
  return { revisions: out, missing }
}

function addDoc(ctx, idx, row) {
  let rec
  try { rec = toRecord(ctx.db, row) } catch (err) { return { error: err.message } }
  const check = verified(ctx, rec, allLinksActive, { fresh: true })
  if (!check.ok) return /owner excluded/.test(check.reason) ? { fenced: true } : { error: check.reason }
  // Only masked wording is indexed, as only masked wording is shown.
  const { title, aliases, body } = visible(ctx, { title: rec.title, aliases: rec.aliases || [], body: bodyOf(check.text) })
  const info = idx.run('INSERT INTO docs (id, revision, hash, kind, valid_until) VALUES (?, ?, ?, ?, ?)', rec.id, rec.revision, rec.hash, rec.kind, rec.valid_until || null)
  const n = Number(info.lastInsertRowid)
  for (const link of rec.entity_ids || []) idx.run("INSERT OR IGNORE INTO links (n, kind, link) VALUES (?, 'entity', ?)", n, link)
  for (const link of rec.memory_ids || []) idx.run("INSERT OR IGNORE INTO links (n, kind, link) VALUES (?, 'memory', ?)", n, link)
  const name = (text, field, superseded) => { const key = nameKey(text); if (key) idx.run('INSERT OR IGNORE INTO names (key, n, field, superseded) VALUES (?, ?, ?, ?)', key, n, field, superseded) }
  name(title, 'title', 0)
  for (const a of aliases) name(a, 'alias', 0)
  idx.run('INSERT INTO fts (rowid, title, aliases, body) VALUES (?, ?, ?, ?)', n, indexText(title), joined(aliases), indexText(body))
  // One full-text row per earlier revision, so a phrase never spans two.
  // Exact-name rows mark only titles and aliases that changed.
  const sources = new Set()
  const older = olderRevisions(ctx, rec, sources)
  setMeta(idx, `sources:${row.id}`, JSON.stringify([...sources]))
  for (const old of older.revisions) {
    if (old.title && old.title !== title) name(old.title, 'title', 1)
    for (const a of old.aliases) if (!aliases.includes(a)) name(a, 'alias', 1)
    const p = Number(idx.run('INSERT INTO prior_docs (n) VALUES (?)', n).lastInsertRowid)
    idx.run('INSERT INTO prior (rowid, title, aliases, body) VALUES (?, ?, ?, ?)', p, indexText(old.title), joined(old.aliases), indexText(old.body))
  }
  // The current revision stays searchable; the record stays pending until
  // its whole history indexes.
  if (older.missing.length) return { n, error: `earlier revision ${older.missing.join(', ')} or its cited evidence is missing or damaged; its wording is not searchable yet` }
  return { n }
}

// What the index was built from: every record's status and current hash,
// every fence, and the generation. Two vaults restored from one backup that
// each made different commits differ here even with equal counters.
export function stateFingerprint(db) {
  const h = createHash('sha256')
  h.update(`g:${generation(db)}\n`)
  for (const r of db.all('SELECT * FROM records ORDER BY id')) h.update(`r:${JSON.stringify(r)}\n`)
  for (const r of db.all('SELECT * FROM revisions ORDER BY record_id, revision')) h.update(`h:${JSON.stringify(r)}\n`)
  for (const r of db.all('SELECT * FROM sources ORDER BY id')) h.update(`s:${JSON.stringify(r)}\n`)
  for (const f of db.all('SELECT DISTINCT text_key, kind FROM fences ORDER BY text_key, kind')) h.update(`f:${f.text_key}:${f.kind}\n`)
  return h.digest('hex')
}

function sourceInputs(ctx, idx) {
  const cited = new Set()
  const historical = new Map(idx.all("SELECT key, value FROM meta WHERE key LIKE 'sources:%'").map(r => [r.key.slice('sources:'.length), r.value]))
  for (const row of ctx.db.all("SELECT id, data FROM records WHERE status = 'active' ORDER BY id")) {
    try { for (const e of JSON.parse(row.data).evidence || []) cited.add(e.source_id) } catch {}
    // Historical citations live in revision files. Remember those discovered
    // while indexing so an unchanged search need not reopen every revision.
    let ids
    try { ids = JSON.parse(historical.get(row.id) || '[]') } catch {}
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new StoreError('the search index has damaged citation metadata; rebuild it from the vault', 'index_unavailable', { corrupt: true })
    for (const id of ids) cited.add(id)
  }
  return new Map(ctx.db.all('SELECT * FROM sources ORDER BY id').filter(r => cited.has(r.id)).map(r => [`source:${r.id}`, digestOf([r, ctx.io.stat?.(`sources/${r.hash}.txt`) || null])]))
}

function fileFingerprint(ctx, sources) {
  const h = createHash('sha256')
  for (const r of ctx.db.all("SELECT v.hash FROM revisions v JOIN records r ON r.id = v.record_id WHERE r.status = 'active' AND v.revision < r.revision ORDER BY v.record_id, v.revision")) h.update(JSON.stringify([r.hash, ctx.io.stat?.(recordPath(r.hash)) || null]))
  for (const entry of sources) h.update(JSON.stringify(entry))
  return h.digest('hex')
}

// Bring the index to the state snapshot the caller holds. Runs inside the
// caller's index write transaction, so the rebuild is atomic: every reader
// sees the old index or the new one, never a mix.
//
// The index is tied to the exact vault it was built from: the store's file
// identity (ctx.vault, from the host) and a fingerprint of the state rows
// (records, their full revision history, sources, fences and generation).
// Changed and pending records are replaced individually. A changed fence,
// vault identity or existing source forces a full rebuild because it can
// affect wording in any record, including an earlier revision.
//
// The epoch names the searchable contents: the fingerprint plus the pending
// records and their reasons. A rebuild over the same inputs keeps it, so a
// file that stays missing leaves cursors valid while the gap is reported;
// the file coming back changes it and makes older cursors stale.
export function sync(ctx, idx, { full = false } = {}) {
  if (unmasked(idx)) recreate(idx)
  // A rebuild derives citation dependencies from the vault, never from a
  // possibly damaged cache. This runs inside the index transaction.
  if (full) idx.run("DELETE FROM meta WHERE key LIKE 'sources:%'")
  const observed = new Map()
  const io = ctx.io
  let changed = false
  const identity = st => JSON.stringify(st || null)
  ctx = { ...ctx, io: { ...io, stat(name) {
    const st = io.stat?.(name) || null
    const value = identity(st)
    if (observed.has(name) && observed.get(name) !== value) changed = true
    else observed.set(name, value)
    return st
  } } }
  const g = generation(ctx.db)
  if (!Number.isInteger(g)) throw new StoreError('Knowledge state generation is damaged; nothing was indexed', 'state_unreadable')
  const built = builtFrom(ctx)
  // An indexed document without its citation cache has unknown historical
  // dependencies. Rebuild it before certifying the source fingerprints.
  const missingSources = new Set(idx.all("SELECT d.id FROM docs d LEFT JOIN meta m ON m.key = 'sources:' || d.id WHERE m.key IS NULL").map(r => r.id))
  const sources = sourceInputs(ctx, idx)
  const files = fileFingerprint(ctx, sources)
  const pendingBefore = Number(idx.get('SELECT COUNT(*) AS n FROM pending').n)
  if (!full && metaValue(idx, 'built') === built && metaValue(idx, 'files') === files && !pendingBefore && !missingSources.size) return { synced: 'none', errors: [], epoch: metaValue(idx, 'epoch') }
  const rows = ctx.db.all("SELECT * FROM records WHERE status = 'active' ORDER BY id")
  const histories = new Map()
  for (const h of ctx.db.all('SELECT * FROM revisions ORDER BY record_id, revision')) {
    if (!histories.has(h.record_id)) histories.set(h.record_id, [])
    histories.get(h.record_id).push(h)
  }
  const inputs = new Map(rows.map(r => [r.id, digestOf([r, (histories.get(r.id) || []).map(h => [h, ctx.io.stat?.(recordPath(h.hash)) || null])])]))
  const old = new Map(idx.all('SELECT id, hash FROM inputs').map(r => [r.id, r.hash]))
  const global = digestOf([ctx.vault || '', ctx.db.all('SELECT text_key, kind FROM fences ORDER BY text_key, kind')])
  const reset = full || metaValue(idx, 'global') !== global || [...old].some(([id, hash]) => {
    if (!id.startsWith('source:')) return false
    if (sources.has(id)) return sources.get(id) !== hash
    // A replaced citation may have just become historical, before its
    // dependency cache is refreshed. Its absence alone is not a file change.
    const row = ctx.db.get('SELECT * FROM sources WHERE id = ?', id.slice('source:'.length))
    return !row || digestOf([row, ctx.io.stat?.(`sources/${row.hash}.txt`) || null]) !== hash
  })
  if (reset) clearIndex(idx)
  else {
    for (const [id, hash] of old) {
      if (id.startsWith('source:') || inputs.get(id) === hash && !missingSources.has(id) && !idx.get('SELECT id FROM pending WHERE id = ?', id)) continue
      removeDoc(idx, id)
    }
  }
  const errors = []
  for (const row of rows) {
    if (!reset && old.get(row.id) === inputs.get(row.id) && !missingSources.has(row.id) && !idx.get('SELECT id FROM pending WHERE id = ?', row.id)) continue
    const out = addDoc(ctx, idx, row)
    if (out.error) errors.push({ id: row.id, reason: out.error })
  }
  idx.run('DELETE FROM inputs')
  const indexedSources = sourceInputs(ctx, idx)
  const indexedFiles = fileFingerprint(ctx, indexedSources)
  // Do not certify wording read before a file disappeared or changed. Check
  // every observed identity, including newly discovered historical sources,
  // before committing either the matches or their fingerprint.
  for (const [name, value] of observed) if (identity(io.stat?.(name)) !== value) changed = true
  if (changed) throw new StoreError('Knowledge files changed while indexing; retry the search', 'busy')
  for (const [id, hash] of [...inputs, ...indexedSources]) idx.run('INSERT INTO inputs (id, hash) VALUES (?, ?)', id, hash)
  idx.run('DELETE FROM pending')
  for (const e of errors) idx.run('INSERT INTO pending (id, reason) VALUES (?, ?)', e.id, e.reason)
  const epoch = createHash('sha256').update(JSON.stringify([built, indexedFiles, errors])).digest('hex').slice(0, 32)
  setMeta(idx, 'generation', g)
  setMeta(idx, 'built', built)
  setMeta(idx, 'files', indexedFiles)
  setMeta(idx, 'epoch', epoch)
  setMeta(idx, 'global', global)
  return { synced: 'rebuilt', errors, epoch }
}

function removeDoc(idx, id) {
  idx.run('DELETE FROM meta WHERE key = ?', `sources:${id}`)
  const doc = idx.get('SELECT n FROM docs WHERE id = ?', id)
  if (doc) {
    for (const p of idx.all('SELECT p FROM prior_docs WHERE n = ?', doc.n)) idx.run('DELETE FROM prior WHERE rowid = ?', p.p)
    for (const table of ['links', 'names', 'prior_docs']) idx.run(`DELETE FROM ${table} WHERE n = ?`, doc.n)
    idx.run('DELETE FROM fts WHERE rowid = ?', doc.n)
    idx.run('DELETE FROM docs WHERE n = ?', doc.n)
  }
}

// Index work as one unit: the state snapshot outside, the index write
// transaction inside. A failure of the index itself is an error, never an
// empty result.
// A SQLite error that means the index file itself is damaged (corrupt or not
// a database). The caller (index.mjs) then has the host remove the file and
// retries once on a fresh index.
const CORRUPT = new Set([11, 26])
export const corruptIndexError = err => Boolean(err) && (CORRUPT.has(err.errcode) || CORRUPT.has(err.errcode & 0xff) || /malformed|not a database|corrupt/i.test(err.message || ''))

function withIndex(ctx, idx, fn) {
  return ctx.db.snapshot(() => {
    try {
      return idx.immediate(() => fn())
    } catch (err) {
      if (err instanceof StoreError || err instanceof PolicyError || err?.code === 'busy') throw err
      throw new StoreError(`the Knowledge search index failed (${err.message}); run knowledge_reindex. The vault is unchanged`, 'index_unavailable', { corrupt: corruptIndexError(err) })
    }
  })
}

// knowledge_reindex: rebuild this bot's derived index from the vault.
export function reindex(ctx, idx) {
  return withIndex(ctx, idx, () => {
    const out = sync(ctx, idx, { full: true })
    return {
      manifest_generation: generation(ctx.db),
      indexed_generation: Number(metaValue(idx, 'generation')),
      records: Number(idx.get('SELECT COUNT(*) AS n FROM docs').n),
      superseded: Number(idx.get('SELECT COUNT(DISTINCT n) AS n FROM prior_docs').n),
      errors: out.errors.slice(0, 20),
      errors_total: out.errors.length,
    }
  })
}

// Index facts for knowledge_status: no content, and no repair. idx is a
// read-only handle; a damaged or outdated index is reported as it is and
// left for the next search or knowledge_reindex to rebuild.
export function indexSummary(ctx, idx) {
  try {
    return ctx.db.snapshot(() => idx.snapshot(() => {
      const tables = new Set(idx.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(r => r.name))
      const schema = tables.has('meta') ? metaValue(idx, 'schema') : null
      if (schema !== INDEX_SCHEMA || !INDEX_NAMES.every(t => tables.has(t))) return { exists: true, readable: false, reason: 'the index has another schema or is incomplete; the next search rebuilds it' }
      const g = Number(metaValue(idx, 'generation'))
      const pending = Number(idx.get('SELECT COUNT(*) AS n FROM pending').n)
      const built = metaValue(idx, 'built') === builtFrom(ctx) && metaValue(idx, 'files') === fileFingerprint(ctx, sourceInputs(ctx, idx))
      return { exists: true, generation: g, current: built && pending === 0, complete: pending === 0, ...(pending ? { pending, note: 'Some records could not be indexed fully; each search retries them.' } : {}), ...(!built ? { note: 'The index was built from another state of the vault; the next search updates it.' } : {}), records: Number(idx.get('SELECT COUNT(*) AS n FROM docs').n) }
    }))
  } catch (err) { return { exists: true, readable: false, reason: `${String(err.message).slice(0, 200)}; the next search rebuilds it` } }
}

// --- Query -------------------------------------------------------------------

function filters(args, today) {
  const sql = []
  const params = []
  if (args.kind) { sql.push('d.kind = ?'); params.push(args.kind) }
  if (!args.include_expired) { sql.push('(d.valid_until IS NULL OR d.valid_until >= ?)'); params.push(today) }
  if (args.entity_id) { sql.push("EXISTS (SELECT 1 FROM links l WHERE l.n = d.n AND l.kind = 'entity' AND l.link = ?)"); params.push(args.entity_id) }
  if (args.memory_id) { sql.push("EXISTS (SELECT 1 FROM links l WHERE l.n = d.n AND l.kind = 'memory' AND l.link = ?)"); params.push(args.memory_id) }
  return { where: sql.length ? ` AND ${sql.join(' AND ')}` : '', params }
}

export function ranked(idx, table, expr, f, cap) {
  if (table === 'fts') return idx.all(`SELECT d.n AS n, d.id AS id FROM fts JOIN docs d ON d.n = fts.rowid WHERE fts MATCH ?${f.where} ORDER BY bm25(fts, ${WEIGHTS.join(', ')}), d.id LIMIT ?`, expr, ...f.params, cap)
  // Earlier revisions: one row each, ranked, then one entry per record at
  // its best-ranked revision.
  // Rows are read in ranked chunks until cap distinct records are found or
  // the matches run out, so frequently edited records cannot crowd out
  // others before deduplication.
  const chunk = cap * 4
  const seen = new Set()
  const out = []
  for (let offset = 0; out.length < cap; offset += chunk) {
    const rows = idx.all(`SELECT d.n AS n, d.id AS id FROM prior JOIN prior_docs p ON p.p = prior.rowid JOIN docs d ON d.n = p.n WHERE prior MATCH ?${f.where} ORDER BY bm25(prior, ${WEIGHTS.join(', ')}), d.id, p.p LIMIT ? OFFSET ?`, expr, ...f.params, chunk, offset)
    for (const row of rows) if (!seen.has(row.n) && out.length < cap) { seen.add(row.n); out.push(row) }
    if (rows.length < chunk) break
  }
  return out
}

// The ordered candidate list for one query: exact hits, then ranked current
// wording, then records found only through superseded wording.
function candidates(idx, args, today) {
  const mode = args.mode || 'all'
  const f = filters(args, today)
  const cap = LIMITS.searchCandidates
  const out = []
  const seen = new Set()
  // Ranked lists fetch one record past the cap, so truncated means a distinct
  // candidate really was left out, not merely that the cap was reached.
  let truncated = false
  const add = (row, match, extra = {}) => { if (seen.has(row.n)) return; if (out.length >= cap) { truncated = true; return } seen.add(row.n); out.push({ n: row.n, id: row.id, match, ...extra }) }
  const q = args.query.trim()
  const byId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q) ? idx.get(`SELECT d.n AS n, d.id AS id FROM docs d WHERE d.id = ?${f.where}`, q.toLowerCase(), ...f.params) : null
  if (byId) add(byId, 'exact', { field: 'id' })
  const key = nameKey(q)
  let exactCurrent = byId ? 1 : 0
  if (key) {
    const rows = idx.all(`SELECT d.n AS n, d.id AS id, x.field AS field, MIN(x.superseded) AS superseded FROM names x JOIN docs d ON d.n = x.n WHERE x.key = ?${f.where} GROUP BY d.n ORDER BY MIN(x.superseded), CASE x.field WHEN 'title' THEN 0 ELSE 1 END, d.id`, key, ...f.params)
    for (const r of rows) {
      if (!r.superseded && !seen.has(r.n)) exactCurrent++
      add(r, r.superseded ? 'superseded' : 'exact', { field: r.field })
    }
  }
  let relaxed = false
  if (mode !== 'exact') {
    const terms = queryTerms(q, mode)
    if (terms.length) {
      const how = mode === 'phrase' ? 'phrase' : mode === 'any' ? 'any' : 'all'
      const strict = expression(terms, how)
      let current = ranked(idx, 'fts', strict, f, cap + 1)
      let older = ranked(idx, 'prior', strict, f, cap + 1)
      // Relax only when nothing matched at all, exact lookups included.
      if (how === 'all' && !out.length && !current.length && !older.length && terms.length > 1) {
        const loose = expression(terms, 'any')
        current = ranked(idx, 'fts', loose, f, cap + 1)
        older = ranked(idx, 'prior', loose, f, cap + 1)
        relaxed = current.length + older.length > 0
      }
      for (const r of current) add(r, 'ranked')
      for (const r of older) add(r, 'superseded')
    }
  }
  return { list: out, relaxed, ambiguous: exactCurrent > 1, truncated }
}

// The body window that holds the most distinct query words.
export function snippet(body, terms) {
  const max = LIMITS.snippetChars
  if (body.length <= max) return { text: body, offset: 0 }
  const want = new Set(terms)
  const hits = words(body).filter(t => want.has(t.w))
  // One sliding window over the matches, with a count per word: linear in
  // the number of matches, however often a word repeats.
  let best = { start: 0, score: 0 }
  const counts = new Map()
  let lo = 0
  let hi = 0
  for (const h of hits) {
    const start = Math.max(0, h.start - 60)
    // Leave every match that starts before the window; only those already
    // counted (below hi) are uncounted. A match longer than the window is
    // never counted and never left behind.
    while (lo < hits.length && hits[lo].start < start) {
      if (lo < hi) { const w = hits[lo].w; const n = counts.get(w) - 1; if (n) counts.set(w, n); else counts.delete(w) }
      lo++
    }
    hi = Math.max(hi, lo)
    while (hi < hits.length && hits[hi].end <= start + max) { const w = hits[hi++].w; counts.set(w, (counts.get(w) || 0) + 1) }
    if (counts.size > best.score) best = { start, score: counts.size }
  }
  let start = best.start
  // Start and end on word boundaries.
  if (start > 0) { const ws = body.lastIndexOf(' ', start); start = ws >= 0 && start - ws < 30 ? ws + 1 : start }
  let end = Math.min(body.length, start + max)
  if (end < body.length) { const ws = body.lastIndexOf(' ', end); if (ws > start + max / 2) end = ws }
  return { text: `${start > 0 ? '…' : ''}${body.slice(start, end)}${end < body.length ? '…' : ''}`, offset: start }
}

// The first cited passage this provider may read, or why none is shown.
function firstPassage(ctx, rec, facts) {
  let reason = 'source unavailable'
  for (const [i, e] of rec.evidence.entries()) {
    const got = checkSource(ctx, e.source_id, { fresh: true })
    const locator = { index: i, source_id: e.source_id, start_line: e.start_line, end_line: e.end_line }
    if (!got.ok) { reason = got.reason === CLOSED ? CLOSED : 'source unavailable'; continue }
    if (got.src.exposure !== 'agent_readable') { reason = 'the cited source is local_only; its text never reaches a model'; continue }
    if (got.src.provider !== facts.provider) { reason = 'the cited source was captured for another provider; its text is withheld'; continue }
    if (excludedHit(ctx.db, passageKeys(got, e))) { reason = 'the cited passage repeats wording the owner excluded'; continue }
    // A source title can repeat wording excluded after capture; it is then
    // left out while the checked passage stays.
    const titleFenced = excludedHit(ctx.db, textKeys(got.src.title))
    return { passage: { ...locator, ...(titleFenced ? { source_title_withheld: 'it repeats wording the owner excluded' } : { source_title: visible(ctx, got.src.title) }), complete: Boolean(got.src.complete), text: passage(visible(ctx, got.text), e.start_line, e.end_line) } }
  }
  return { passage: null, passage_withheld: reason }
}

// Cursors bind the manifest generation, the index epoch (the searchable
// contents), the query, the expiry cutoff date and the next position. A
// continuation reuses the first page's cutoff, so a record expiring at
// midnight cannot shift the ranking under the cursor; any change to what is
// searchable, a retried record coming back included, makes it stale.
function cursorFor(g, epoch, digest, day, offset) {
  return Buffer.from(JSON.stringify({ g, e: epoch, q: digest, d: day, o: offset })).toString('base64url')
}
function readCursor(cursor, g, epoch, digest, now) {
  let c
  try { c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { c = null }
  if (!c || typeof c !== 'object' || Object.keys(c).sort().join() !== 'd,e,g,o,q' || !Number.isInteger(c.g) || !Number.isInteger(c.o) || c.o < 0 || typeof c.e !== 'string' || typeof c.q !== 'string' || typeof c.d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(c.d)) throw new PolicyError('cursor is not one this search returned')
  if (c.q !== digest) throw new PolicyError('cursor belongs to a different query; search again without it')
  const date = Date.parse(`${c.d}T00:00:00Z`)
  const today = Date.parse(now.toISOString().slice(0, 10))
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== c.d || date > today || today - date > 86400000) throw new PolicyError('cursor expiry cutoff is invalid or too old; search again without it')
  if (c.g !== g || c.e !== epoch) throw new StoreError('the searchable records changed since this cursor was issued; search again without it to start from the first page', 'stale_cursor', { current_generation: g })
  return { offset: c.o, day: c.d }
}

const fit = out => Buffer.byteLength(JSON.stringify(out, null, 2)) <= LIMITS.responseBytes

// knowledge_search. The index is synced to the state snapshot, candidates are
// ranked, and each candidate is verified like a read before it is shown.
export function search(ctx, idx, { args, facts, now, linkStatus }) {
  checkQuery(args.query)
  return withIndex(ctx, idx, () => {
    const s = sync(ctx, idx)
    const g = generation(ctx.db)
    const digest = digestOf({ query: args.query, mode: args.mode || 'all', kind: args.kind || null, entity_id: args.entity_id || null, memory_id: args.memory_id || null, include_expired: Boolean(args.include_expired) }).slice(0, 32)
    const epoch = s.epoch
    const resume = args.cursor ? readCursor(args.cursor, g, epoch, digest, now) : null
    const offset = resume ? resume.offset : 0
    const today = resume ? resume.day : now.toISOString().slice(0, 10)
    const limit = args.limit || LIMITS.searchDefault
    const c = candidates(idx, args, today)
    const terms = (args.mode || 'all') === 'exact' ? [] : queryTerms(args.query, args.mode || 'all')
    const out = {
      generation: g, mode: args.mode || 'all', relaxed: c.relaxed, ...(c.ambiguous ? { ambiguous: true } : {}),
      total: c.list.length, ...(c.truncated ? { truncated: true } : {}), withheld: 0, results: [], next_cursor: null,
      index: { synced: s.synced, ...(s.errors.length ? { unindexed: s.errors.length } : {}) },
      authority: AUTHORITY,
    }
    let pos = offset
    let scanned = 0
    // For each accepted hit: the position and withheld count before it and
    // just after it, so the page can be rewound if the final cursor grows.
    const accepted = []
    while (pos < c.list.length && out.results.length < limit && scanned < LIMITS.searchCandidates) {
      const cand = c.list[pos]
      const before = { pos, withheld: out.withheld }
      pos++
      scanned++
      const row = ctx.db.get('SELECT * FROM records WHERE id = ?', cand.id)
      if (!row || row.status !== 'active') { out.withheld++; continue }
      let rec
      try { rec = toRecord(ctx.db, row) } catch { out.withheld++; continue }
      const check = verified(ctx, rec, linkStatus, { fresh: true })
      if (!check.ok) { out.withheld++; continue }
      const body = visible(ctx, bodyOf(check.text))
      const snip = snippet(body, terms)
      const hit = {
        id: rec.id, kind: rec.kind, title: visible(ctx, rec.title), ...(rec.claim_kind ? { claim_kind: rec.claim_kind } : {}),
        revision: rec.revision, hash: rec.hash, updated_at: rec.updated_at,
        ...(rec.aliases?.length ? { aliases: visible(ctx, rec.aliases) } : {}),
        ...(rec.event_date ? { event_date: rec.event_date } : {}), ...(rec.valid_until ? { valid_until: rec.valid_until } : {}),
        ...(rec.valid_until && rec.valid_until < today ? { expired: true } : {}), ...(rec.corrected ? { corrected: true } : {}),
        match: cand.match, ...(cand.field ? { field: cand.field } : {}),
        ...(cand.match === 'superseded' ? { note: 'Matched earlier wording of this record; this is its current revision.' } : {}),
        snippet: snip.text, snippet_offset: snip.offset, total_chars: body.length,
        evidence: rec.evidence, ...firstPassage(ctx, rec, facts),
        ...(check.warnings.length ? { warnings: check.warnings } : {}),
      }
      out.results.push(hit)
      // The page must still fit once the continuation cursor is added, so
      // the check includes the cursor this page would end with.
      out.next_cursor = pos < c.list.length ? cursorFor(g, epoch, digest, today, pos) : null
      if (!fit(out)) {
        out.results.pop()
        if (!out.results.length) throw new StoreError(`search result ${cand.id} does not fit in one response; read it with knowledge_read`, 'too_large')
        pos--
        break
      }
      accepted.push({ before, after: { pos, withheld: out.withheld } })
    }
    // Withheld candidates after the last hit advance the position and the
    // withheld count, which can lengthen the final cursor past the budget.
    // Rewind first to just after the last hit, then drop hits, until it fits.
    const finish = () => { out.next_cursor = pos < c.list.length ? cursorFor(g, epoch, digest, today, pos) : null; return fit(out) }
    if (!finish() && accepted.length) { const last = accepted.at(-1).after; pos = last.pos; out.withheld = last.withheld }
    while (!finish()) {
      if (!accepted.length) throw new StoreError('search page does not fit in one response', 'too_large')
      const { before } = accepted.pop()
      out.results.pop()
      pos = before.pos
      out.withheld = before.withheld
    }
    return out
  })
}
