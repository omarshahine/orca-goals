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
import { createHash, randomUUID } from 'node:crypto'
import { LIMITS, PolicyError } from './policy.mjs'
import { AUTHORITY, StoreError, bodyOf, checkSource, digestOf, excludedHit, generation, inspect, passage, passageKeys, recordPath, textKeys, toRecord, verified } from './store.mjs'

export const INDEX_SCHEMA = 'orca-goals.knowledge.index/2'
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
CREATE TABLE names (key TEXT NOT NULL, n INTEGER NOT NULL, field TEXT NOT NULL, superseded INTEGER NOT NULL, PRIMARY KEY (key, n, field, superseded)) STRICT;
CREATE VIRTUAL TABLE fts USING fts5(title, aliases, body, ${TOKENIZE});
CREATE VIRTUAL TABLE prior USING fts5(title, aliases, body, ${TOKENIZE});
`
const INDEX_NAMES = ['meta', 'docs', 'links', 'names', 'prior_docs', 'pending', 'fts', 'prior']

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
export function prepareIndex(idx) {
  idx.immediate(() => {
    const tables = new Set(idx.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(r => r.name))
    const schema = tables.has('meta') ? idx.get("SELECT value FROM meta WHERE key = 'schema'")?.value : null
    if (schema === INDEX_SCHEMA && INDEX_NAMES.every(t => tables.has(t))) return
    for (const t of INDEX_NAMES) if (tables.has(t)) idx.exec(`DROP TABLE ${t}`)
    idx.exec(INDEX_TABLES)
    idx.run("INSERT INTO meta (key, value) VALUES ('schema', ?)", INDEX_SCHEMA)
    idx.run("INSERT INTO meta (key, value) VALUES ('generation', '-1')")
    idx.run("INSERT INTO meta (key, value) VALUES ('fences', '-1')")
    idx.run("INSERT INTO meta (key, value) VALUES ('vault', '')")
    idx.run("INSERT INTO meta (key, value) VALUES ('state', '')")
    idx.run("INSERT INTO meta (key, value) VALUES ('epoch', ?)", randomUUID())
  })
}

const metaValue = (idx, key) => idx.get('SELECT value FROM meta WHERE key = ?', key)?.value
const setMeta = (idx, key, value) => idx.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, String(value))
const excludedFences = db => Number(db.get("SELECT COUNT(*) AS n FROM fences WHERE kind = 'excluded'").n)

// Every link counts as current while indexing: link status lives outside the
// vault and is checked again at query time.
const allLinksActive = ({ memory_ids = [], entity_ids = [] }) => ({ memory: Object.fromEntries(memory_ids.map(id => [id, 'active'])), entity: Object.fromEntries(entity_ids.map(id => [id, 'active'])) })

function clearIndex(idx) {
  for (const t of ['docs', 'links', 'names', 'prior_docs', 'pending']) idx.run(`DELETE FROM ${t}`)
  idx.run('DELETE FROM fts')
  idx.run('DELETE FROM prior')
}

function dropDoc(idx, n) {
  idx.run('DELETE FROM fts WHERE rowid = ?', n)
  for (const { p } of idx.all('SELECT p FROM prior_docs WHERE n = ?', n)) idx.run('DELETE FROM prior WHERE rowid = ?', p)
  idx.run('DELETE FROM prior_docs WHERE n = ?', n)
  idx.run('DELETE FROM links WHERE n = ?', n)
  idx.run('DELETE FROM names WHERE n = ?', n)
  idx.run('DELETE FROM docs WHERE n = ?', n)
}

// Earlier revisions, one entry each, without anything that repeats wording
// the owner excluded. A removed line leaves a boundary behind, so a phrase
// cannot join the lines around it. Each row keeps its whole title and
// aliases, changed or not, so a query mixing an unchanged title with old
// body wording still matches that revision. Unreadable revision files are
// returned as missing, so the record stays pending for a retry.
function olderRevisions(ctx, rec) {
  const out = []
  const missing = []
  const clean = text => typeof text === 'string' && text.trim() && !excludedHit(ctx.db, textKeys(text))
  for (const h of rec.history.slice(0, -1)) {
    const f = inspect(ctx.io, recordPath(h.hash), { fresh: true })
    if (!f.ok || f.hash !== h.hash) { missing.push(h.revision); continue }
    const title = f.meta && clean(f.meta.title) ? f.meta.title : null
    const aliases = (Array.isArray(f.meta?.aliases) ? f.meta.aliases : []).filter(a => clean(a))
    const segments = []
    let run = []
    for (const line of bodyOf(f.text).split('\n')) {
      if (clean(line)) run.push(line)
      else if (line.trim()) { if (run.length) segments.push(run.join('\n')); run = [] }
    }
    if (run.length) segments.push(run.join('\n'))
    if (title || aliases.length || segments.length) out.push({ title, aliases, segments })
  }
  return { revisions: out, missing }
}

function addDoc(ctx, idx, row) {
  let rec
  try { rec = toRecord(ctx.db, row) } catch (err) { return { error: err.message } }
  const check = verified(ctx, rec, allLinksActive, { fresh: true })
  if (!check.ok) return /owner excluded/.test(check.reason) ? { fenced: true } : { error: check.reason }
  const body = bodyOf(check.text)
  const info = idx.run('INSERT INTO docs (id, revision, hash, kind, valid_until) VALUES (?, ?, ?, ?, ?)', rec.id, rec.revision, rec.hash, rec.kind, rec.valid_until || null)
  const n = Number(info.lastInsertRowid)
  for (const link of rec.entity_ids || []) idx.run("INSERT OR IGNORE INTO links (n, kind, link) VALUES (?, 'entity', ?)", n, link)
  for (const link of rec.memory_ids || []) idx.run("INSERT OR IGNORE INTO links (n, kind, link) VALUES (?, 'memory', ?)", n, link)
  const name = (text, field, superseded) => { const key = nameKey(text); if (key) idx.run('INSERT OR IGNORE INTO names (key, n, field, superseded) VALUES (?, ?, ?, ?)', key, n, field, superseded) }
  name(rec.title, 'title', 0)
  for (const a of rec.aliases || []) name(a, 'alias', 0)
  idx.run('INSERT INTO fts (rowid, title, aliases, body) VALUES (?, ?, ?, ?)', n, indexText(rec.title), joined(rec.aliases || []), indexText(body))
  // One full-text row per earlier revision, so a phrase never spans two.
  // Exact-name rows mark only titles and aliases that changed.
  const older = olderRevisions(ctx, rec)
  for (const old of older.revisions) {
    if (old.title && old.title !== rec.title) name(old.title, 'title', 1)
    for (const a of old.aliases) if (!(rec.aliases || []).includes(a)) name(a, 'alias', 1)
    const p = Number(idx.run('INSERT INTO prior_docs (n) VALUES (?)', n).lastInsertRowid)
    idx.run('INSERT INTO prior (rowid, title, aliases, body) VALUES (?, ?, ?, ?)', p, old.title ? indexText(old.title) : '', joined(old.aliases), joined(old.segments))
  }
  // The current revision stays searchable; the record stays pending until
  // its whole history indexes.
  if (older.missing.length) return { n, error: `earlier revision ${older.missing.join(', ')} is missing or damaged; its wording is not searchable yet` }
  return { n }
}

// What the index was built from: every record's status and current hash,
// every fence, and the generation. Two vaults restored from one backup that
// each made different commits differ here even with equal counters.
export function stateFingerprint(db) {
  const h = createHash('sha256')
  h.update(`g:${generation(db)}\n`)
  for (const r of db.all('SELECT id, status, hash FROM records ORDER BY id')) h.update(`r:${r.id}:${r.status}:${r.hash}\n`)
  for (const f of db.all('SELECT text_key, kind FROM fences ORDER BY text_key')) h.update(`f:${f.text_key}:${f.kind}\n`)
  return h.digest('hex')
}

// Bring the index to the generation of the state snapshot the caller holds.
// Runs inside the caller's index write transaction. A full rebuild runs when
// asked, when the index is new, or when the set of excluded fences changed
// (an exclusion can fence wording inside other records and old revisions).
//
// The index is tied to the exact vault it was built from: the store's file
// identity (ctx.vault, from the host) and a fingerprint of the state rows.
// Another vault file (a restore or copy) or the same generation with other
// contents rebuilds it; it is never trusted on counters alone.
export function sync(ctx, idx, { full = false } = {}) {
  const g = generation(ctx.db)
  if (!Number.isInteger(g)) throw new StoreError('Knowledge state generation is damaged; nothing was indexed', 'state_unreadable')
  const fences = excludedFences(ctx.db)
  const vault = String(ctx.vault || '')
  const state = stateFingerprint(ctx.db)
  const indexedGen = Number(metaValue(idx, 'generation'))
  const indexedFences = Number(metaValue(idx, 'fences'))
  const sameVault = metaValue(idx, 'vault') === vault
  // Records a build could not index fully stay pending: every search retries
  // them and reports them until they index, even when nothing else changed.
  const pending = idx.all('SELECT id FROM pending').map(r => r.id)
  if (!full && sameVault && metaValue(idx, 'state') === state && !pending.length) return { synced: 'none', errors: [], epoch: metaValue(idx, 'epoch') }
  // Moving forward from the indexed generation in the same vault is
  // incremental; anything else (new index, other vault, same or older
  // generation with other contents, changed fences) rebuilds.
  const rebuild = full || !sameVault || indexedGen < 0 || indexedGen > g || indexedFences !== fences || (indexedGen === g && metaValue(idx, 'state') !== state)
  if (rebuild) clearIndex(idx)
  const current = new Map(ctx.db.all("SELECT * FROM records WHERE status = 'active'").map(r => [r.id, r]))
  const have = new Map(idx.all('SELECT n, id, hash FROM docs').map(d => [d.id, d]))
  const retry = new Set(pending)
  let changed = rebuild
  for (const [id, d] of have) {
    if (current.get(id)?.hash !== d.hash || retry.has(id)) { dropDoc(idx, d.n); have.delete(id); changed = true }
  }
  const errors = []
  for (const [id, row] of current) {
    if (have.has(id)) continue
    const out = addDoc(ctx, idx, row)
    if (out.n) changed = true
    if (out.error) errors.push({ id, reason: out.error })
  }
  idx.run('DELETE FROM pending')
  for (const e of errors) idx.run('INSERT INTO pending (id, reason) VALUES (?, ?)', e.id, e.reason)
  setMeta(idx, 'generation', g)
  setMeta(idx, 'fences', fences)
  setMeta(idx, 'vault', vault)
  setMeta(idx, 'state', state)
  // The epoch names the searchable contents: any change, a retried record
  // coming back included, makes older cursors stale.
  if (changed) setMeta(idx, 'epoch', randomUUID())
  return { synced: rebuild ? 'rebuilt' : 'incremental', errors, epoch: metaValue(idx, 'epoch') }
}

// Index work as one unit: the state snapshot outside, the index write
// transaction inside. A failure of the index itself is an error, never an
// empty result.
function withIndex(ctx, idx, fn) {
  return ctx.db.snapshot(() => {
    try {
      return idx.immediate(() => fn())
    } catch (err) {
      if (err instanceof StoreError || err instanceof PolicyError || err?.code === 'busy') throw err
      throw new StoreError(`the Knowledge search index failed (${err.message}); run knowledge_reindex. The vault is unchanged`, 'index_unavailable')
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
      const built = metaValue(idx, 'vault') === String(ctx.vault || '') && metaValue(idx, 'state') === stateFingerprint(ctx.db)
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
  const add = (row, match, extra = {}) => { if (seen.has(row.n) || out.length >= cap) return; seen.add(row.n); out.push({ n: row.n, id: row.id, match, ...extra }) }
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
      let current = ranked(idx, 'fts', strict, f, cap)
      let older = ranked(idx, 'prior', strict, f, cap)
      // Relax only when nothing matched at all, exact lookups included.
      if (how === 'all' && !out.length && !current.length && !older.length && terms.length > 1) {
        const loose = expression(terms, 'any')
        current = ranked(idx, 'fts', loose, f, cap)
        older = ranked(idx, 'prior', loose, f, cap)
        relaxed = current.length + older.length > 0
      }
      for (const r of current) add(r, 'ranked')
      for (const r of older) add(r, 'superseded')
    }
  }
  return { list: out, relaxed, ambiguous: exactCurrent > 1, truncated: out.length >= cap }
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
    while (lo < hi && hits[lo].start < start) { const w = hits[lo++].w; const n = counts.get(w) - 1; if (n) counts.set(w, n); else counts.delete(w) }
    if (hi < lo) hi = lo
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
    if (!got.ok) { reason = 'source unavailable'; continue }
    if (got.src.exposure !== 'agent_readable') { reason = 'the cited source is local_only; its text never reaches a model'; continue }
    if (got.src.provider !== facts.provider) { reason = 'the cited source was captured for another provider; its text is withheld'; continue }
    if (excludedHit(ctx.db, passageKeys(got, e))) { reason = 'the cited passage repeats wording the owner excluded'; continue }
    // A source title can repeat wording excluded after capture; it is then
    // left out while the checked passage stays.
    const titleFenced = excludedHit(ctx.db, textKeys(got.src.title))
    return { passage: { ...locator, ...(titleFenced ? { source_title_withheld: 'it repeats wording the owner excluded' } : { source_title: got.src.title }), complete: Boolean(got.src.complete), text: passage(got.text, e.start_line, e.end_line) } }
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
function readCursor(cursor, g, epoch, digest) {
  let c
  try { c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { c = null }
  if (!c || typeof c !== 'object' || Object.keys(c).sort().join() !== 'd,e,g,o,q' || !Number.isInteger(c.g) || !Number.isInteger(c.o) || c.o < 0 || typeof c.e !== 'string' || typeof c.q !== 'string' || typeof c.d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(c.d)) throw new PolicyError('cursor is not one this search returned')
  if (c.q !== digest) throw new PolicyError('cursor belongs to a different query; search again without it')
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
    const resume = args.cursor ? readCursor(args.cursor, g, epoch, digest) : null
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
    while (pos < c.list.length && out.results.length < limit && scanned < LIMITS.searchCandidates) {
      const cand = c.list[pos]
      pos++
      scanned++
      const row = ctx.db.get('SELECT * FROM records WHERE id = ?', cand.id)
      if (!row || row.status !== 'active') { out.withheld++; continue }
      let rec
      try { rec = toRecord(ctx.db, row) } catch { out.withheld++; continue }
      const check = verified(ctx, rec, linkStatus, { fresh: true })
      if (!check.ok) { out.withheld++; continue }
      const body = bodyOf(check.text)
      const snip = snippet(body, terms)
      const hit = {
        id: rec.id, kind: rec.kind, title: rec.title, ...(rec.claim_kind ? { claim_kind: rec.claim_kind } : {}),
        revision: rec.revision, hash: rec.hash, updated_at: rec.updated_at,
        ...(rec.aliases?.length ? { aliases: rec.aliases } : {}),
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
    }
    // The final cursor never encodes more digits than the one checked above.
    out.next_cursor = pos < c.list.length ? cursorFor(g, epoch, digest, today, pos) : null
    if (!fit(out)) throw new StoreError('search page does not fit in one response', 'too_large')
    return out
  })
}
