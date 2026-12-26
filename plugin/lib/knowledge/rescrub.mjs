// Clean text this vault retained before the credential filter learned a new
// pattern: source texts, every record revision, titles and other row text, and
// what SQLite keeps of the old rows (free pages, WAL, search index).
//
// Masking keeps each value's length and line breaks, so line locators stay
// valid. A changed text gets a new hash, so its file, its rows, and every
// revision that cites it change together in one transaction. A stop at any
// point leaves a consistent store: files are published before the commit, and
// unreferenced ones are collected on the next open.
//
// Progress is one meta row, 'redaction', which earlier versions ignore:
//   { version, phase: 'sweep' }             rows changed, old bytes may remain
//   { version, phase: 'done', generation }  clean at that generation
// Every content write moves the generation, also one from an older process
// that still runs, so the next pass sees it and checks the store again.
//
// Pure domain code: the host passes mask(text), the length-preserving filter.
import { StoreError, agrees, bodyOf, bump, collectGarbage, frontmatter, generation, lineCount, passage, publish, recordPath, sha256, sourcePath, textKey, toRecord } from './store.mjs'

const MARK = 'redaction'
const BATCH_FILES = 100

export function rescrubMark(db) {
  try {
    const mark = JSON.parse(db.get('SELECT value FROM meta WHERE key = ?', MARK)?.value)
    return Number.isInteger(mark?.version) ? mark : null
  } catch { return null }
}
const setMark = (db, mark) => db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', MARK, JSON.stringify(mark))

const damaged = what => new StoreError(`Knowledge ${what} is missing or damaged; nothing was cleaned`, 'state_unreadable')

// A retained file's exact text, or an error: bytes that cannot be verified
// are never rewritten, because their citations cannot be moved with them.
function intact(io, rel, row) {
  const text = io.read(rel)
  if (text === null || sha256(text) !== row.hash || Buffer.byteLength(text) !== row.bytes) throw damaged('file')
  return text
}

const maskDeep = (value, mask) => typeof value === 'string' ? mask(value) : Array.isArray(value) ? value.map(v => maskDeep(v, mask)) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, mask)])) : value
function maskJson(text, mask) {
  if (text === null) return null
  try { return JSON.stringify(maskDeep(JSON.parse(text), mask)) } catch { return mask(text) }
}
const maskNames = (names, mask) => ({ ...names, title: mask(names.title), ...(Array.isArray(names.aliases) ? { aliases: names.aliases.map(mask) } : {}) })
const sourceRow = (row, mask) => ({ title: mask(row.title), origin: maskJson(row.origin, mask), origin_key: mask(row.origin_key) })

function readRevision(io, row) {
  const text = intact(io, recordPath(row.hash), row)
  const meta = frontmatter(text)
  if (!meta || meta.id !== row.record_id || meta.revision !== row.revision || typeof meta.title !== 'string' || !Array.isArray(meta.evidence)) throw damaged('record file')
  return { meta, body: bodyOf(text) }
}

// Row text outside sources and records: retry results (their hashes follow
// the moved files), capture receipts and grants.
function otherRows(db, mask, moved = new Map()) {
  const out = []
  const follow = text => text.replace(/[0-9a-f]{64}/g, h => moved.get(h) ?? h)
  for (const r of db.all('SELECT rowid AS n, result FROM requests')) {
    const next = follow(maskJson(r.result, mask))
    if (next !== r.result) out.push(['UPDATE requests SET result = ? WHERE rowid = ?', next, r.n])
  }
  for (const r of db.all('SELECT rowid AS n, result, reason FROM captures')) {
    const result = maskJson(r.result, mask)
    const reason = r.reason === null ? null : mask(r.reason)
    if (result !== r.result || reason !== r.reason) out.push(['UPDATE captures SET result = ?, reason = ? WHERE rowid = ?', result, reason, r.n])
  }
  for (const r of db.all('SELECT rowid AS n, resource FROM grants')) {
    const resource = mask(r.resource)
    if (resource !== r.resource) out.push(['UPDATE grants SET resource = ? WHERE rowid = ?', resource, r.n])
  }
  return out
}

// Read and verify everything, and list what needs cleaning as batches that
// each keep the store consistent: a source text with all revisions citing it.
function scan(ctx, mask) {
  const { db, io } = ctx
  const dirty = new Map()
  const hashes = new Set()
  const byId = new Map()
  for (const row of db.all('SELECT * FROM sources')) {
    byId.set(row.id, row.hash)
    if (!hashes.has(row.hash)) {
      hashes.add(row.hash)
      const text = intact(io, sourcePath(row.hash), row)
      if (lineCount(text) !== row.lines) throw damaged('source row')
      if (mask(text) !== text) dirty.set(row.hash, [])
    }
    const next = sourceRow(row, mask)
    if (!dirty.has(row.hash) && Object.keys(next).some(k => next[k] !== row[k])) dirty.set(row.hash, [])
  }
  if (db.get('SELECT 1 AS x FROM revisions WHERE record_id NOT IN (SELECT id FROM records) LIMIT 1')) throw damaged('record row')
  const single = []
  for (const row of db.all('SELECT * FROM records')) {
    const rec = toRecord(db, row)
    for (const h of rec.history) {
      const { meta, body } = readRevision(io, { ...h, record_id: rec.id })
      if (h.revision === rec.revision && !agrees(meta, rec)) throw damaged('record row')
      const key = { id: rec.id, revision: h.revision }
      const cited = new Set(meta.evidence.map(e => byId.get(e.source_id)).filter(hash => dirty.has(hash)))
      for (const hash of cited) dirty.get(hash).push(key)
      if (!cited.size && (mask(body) !== body || JSON.stringify(maskNames(meta, mask)) !== JSON.stringify(meta))) single.push(key)
    }
  }
  const batches = []
  let batch = null
  const add = (hash, revisions) => {
    if (!batch || batch.files + revisions.length + 1 > BATCH_FILES) batches.push(batch = { files: 0, hashes: [], revisions: new Map() })
    if (hash) batch.hashes.push(hash)
    for (const r of revisions) batch.revisions.set(`${r.id}:${r.revision}`, r)
    batch.files += revisions.length + 1
  }
  for (const [hash, revisions] of dirty) add(hash, revisions)
  for (const r of single) add(null, [r])
  if (!batches.length && otherRows(db, mask).length) add(null, [])
  return { generation: generation(db), batches }
}

// Wording the owner excluded or corrected stays fenced in its masked form.
// Masking never touches whitespace, so the parts of both texts line up.
function carryFences(db, before, after) {
  if (before === after) return
  const parts = text => [text, ...text.split(/\n\s*\n/), ...text.split('\n')]
  const next = parts(after)
  for (const [i, part] of parts(before).entries()) {
    if (part === next[i] || !part.trim()) continue
    const fence = db.get('SELECT kind, record_id FROM fences WHERE text_key = ?', textKey(part))
    if (fence) db.run("INSERT INTO fences (text_key, kind, record_id) VALUES (?, ?, ?) ON CONFLICT (text_key) DO UPDATE SET kind = 'excluded', record_id = excluded.record_id WHERE excluded.kind = 'excluded'", textKey(next[i]), fence.kind, fence.record_id)
  }
}

function clean(ctx, batch, mask, version) {
  const { db, io } = ctx
  const moved = new Map()
  const cited = new Map()
  const last = {}
  const put = (kind, rel, text) => { publish(io, rel, text, { folder: false }); last[kind] = rel }
  for (const hash of batch.hashes) {
    const rows = db.all('SELECT * FROM sources WHERE hash = ?', hash)
    const before = intact(io, sourcePath(hash), rows[0])
    const after = mask(before)
    if (lineCount(after) !== lineCount(before)) throw new StoreError('masking changed the lines of a source; nothing was cleaned')
    const to = sha256(after)
    if (to !== hash) { put('source', sourcePath(to), after); moved.set(hash, to) }
    carryFences(db, before, after)
    for (const row of rows) {
      const next = sourceRow(row, mask)
      carryFences(db, row.title, next.title)
      // Two texts that differed only in the secret are now equal. Both rows
      // stay, because records cite them by id; the key keeps them unique.
      if (db.get('SELECT 1 AS x FROM sources WHERE provider = ? AND hash = ? AND origin_key = ? AND id <> ?', row.provider, to, next.origin_key, row.id)) next.origin_key += `\nmasked:${row.id}`
      db.run('UPDATE sources SET hash = ?, bytes = ?, title = ?, origin = ?, origin_key = ? WHERE id = ?', to, Buffer.byteLength(after), next.title, next.origin, next.origin_key, row.id)
      cited.set(row.id, { from: hash, to, before, after })
    }
  }
  const relink = evidence => evidence.map(e => cited.get(e.source_id)?.from === e.source_hash ? { ...e, source_hash: cited.get(e.source_id).to } : e)
  for (const { id, revision } of batch.revisions.values()) {
    const row = db.get('SELECT * FROM revisions WHERE record_id = ? AND revision = ?', id, revision)
    const { meta, body } = readRevision(io, row)
    const next = { ...maskNames(meta, mask), evidence: relink(meta.evidence) }
    const nextBody = mask(body)
    if (nextBody === body && JSON.stringify(next) === JSON.stringify(meta)) continue
    carryFences(db, body, nextBody)
    carryFences(db, meta.title, next.title)
    for (const [i, alias] of (meta.aliases || []).entries()) carryFences(db, alias, next.aliases[i])
    for (const e of meta.evidence) {
      const src = cited.get(e.source_id)
      if (src?.from === e.source_hash) carryFences(db, passage(src.before, e.start_line, e.end_line), passage(src.after, e.start_line, e.end_line))
    }
    const text = `---\n${JSON.stringify(next, null, 2)}\n---\n${nextBody}\n`
    const hash = sha256(text)
    put('record', recordPath(hash), text)
    moved.set(row.hash, hash)
    db.run('UPDATE revisions SET hash = ?, bytes = ?, text_key = ? WHERE record_id = ? AND revision = ?', hash, Buffer.byteLength(text), nextBody === body ? row.text_key : textKey(nextBody), id, revision)
    const record = db.get('SELECT revision, data FROM records WHERE id = ?', id)
    if (record.revision !== revision) continue
    const data = JSON.parse(record.data)
    db.run('UPDATE records SET hash = ?, data = ? WHERE id = ?', hash, JSON.stringify({ ...maskNames(data, mask), evidence: relink(data.evidence) }), id)
    if (!agrees(next, toRecord(db, db.get('SELECT * FROM records WHERE id = ?', id)))) throw damaged('record row')
  }
  for (const [sql, ...params] of otherRows(db, mask, moved)) db.run(sql, ...params)
  for (const rel of Object.values(last)) io.sync?.(rel)
  bump(db)
  setMark(db, { version, phase: 'sweep' })
}

// Clean the live rows and files. Returns { status }:
//   clean    nothing to do since the last completed pass
//   sweep    rows and files are clean; the caller removes what SQLite kept of
//            the old ones (compact), then calls finish with this generation
//   pending  the time is up; the next call continues
// older says that text needed cleaning after a completed pass of this version,
// which only a process of an earlier version can have written.
export function rescrub(ctx, { mask, version, deadline = Infinity }) {
  const { db } = ctx
  const mark = rescrubMark(db)
  if (mark && mark.version > version) return { status: 'clean' }
  const done = mark?.version === version && mark.phase === 'done'
  if (done && mark.generation === generation(db)) return { status: 'clean' }
  db.exec('PRAGMA secure_delete = ON')
  let changed = false
  for (;;) {
    const plan = db.snapshot(() => scan(ctx, mask))
    if (!plan.batches.length) {
      if (changed) collectGarbage(ctx)
      if (!done || changed) return { status: 'sweep', generation: plan.generation, older: done && changed }
      finish(ctx, { version, generation: plan.generation })
      return { status: 'clean' }
    }
    let expected = plan.generation
    for (const batch of plan.batches) {
      // At least one batch per call, so a long scan never blocks progress.
      if (changed && Date.now() > deadline) return { status: 'pending', older: done }
      // A write since the scan may cite a text this batch moves: scan again.
      const current = db.immediate(() => {
        if (generation(db) !== expected) return false
        clean(ctx, batch, mask, version)
        return true
      })
      if (!current) break
      changed = true
      expected++
    }
  }
}

export function finish(ctx, { version, generation }) {
  ctx.db.immediate(() => setMark(ctx.db, { version, phase: 'done', generation }))
}

// Rewrite one database without its free pages and empty its WAL. False when a
// reader still needs the WAL; the old bytes then stay until a later pass.
export function compact(db) {
  db.exec('PRAGMA secure_delete = ON')
  db.exec('VACUUM')
  return Number(db.get('PRAGMA wal_checkpoint(TRUNCATE)').busy) === 0
}
