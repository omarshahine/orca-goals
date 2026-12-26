// Clean text this vault retained before the credential filter learned a new
// pattern: source texts, every record revision, titles and other row text, and
// what SQLite keeps of the old rows (free pages, WAL, search index).
//
// Masking keeps each value's length and line breaks, so line locators stay
// valid. A changed text gets a new hash, so its file, its rows, and every
// revision that cites it change together in one transaction. A stop at any
// point leaves a consistent store: files are published before the commit.
//
// This module is the only one that removes vault files, in two places:
//   finish            the exact files that the cleaning replaced, by name
//                     (redaction_replaced, written with the new rows)
//   collectLeftovers  files that no row names, after a crash or a failed write,
//                     only in a run that checked the whole store
//
// Progress is one meta row, 'redaction', which earlier versions ignore:
//   { version, phase: 'sweep', again?, stamp?, compacted? }  not finished: replaced
//       files and old bytes may remain. again: a pass had completed before.
//       stamp: rows and files are clean at this stamp, only the old bytes
//       remain; compacted: the state database holds none of them any more.
//   { version, phase: 'done', stamp }            clean at that stamp
// Every write of text moves the stamp, also one from an older process that
// still runs, so the next pass sees it and checks the store again.
//
// Files are immutable, so each is read once per version: redaction_files says
// which hashes were read, whether they need cleaning and what they cite. A
// scan that runs out of time goes on from there, and so does a later pass. A
// file whose size or time changed since, or that is missing, is read again
// before the store counts as clean; one with wrong bytes is only reported. The
// look at size and time gets a third of a job at most; the meta row
// 'redaction_check' says where the next job goes on with it.
//
// Pure domain code: the host passes mask(text), the length-preserving filter.
import { StoreError, agrees, bodyOf, bump, digestOf, frontmatter, generation, lineCount, maskDeep, passage, publish, recordPath, rescrubMark, sha256, sourcePath, textKey, toRecord } from './store.mjs'

// A reading step (one write transaction) ends after the file that passes this.
const STEP_FILES = 100
const STEP_MS = 500
// A unit that had this long and did not fit is reported as too large.
const FULL_MS = 30000
const FILES = 'CREATE TABLE IF NOT EXISTS redaction_files (kind TEXT NOT NULL, hash TEXT NOT NULL, version INTEGER NOT NULL, dirty INTEGER NOT NULL, cites TEXT NOT NULL, seen TEXT, PRIMARY KEY (kind, hash)) STRICT'
const REPLACED = 'CREATE TABLE IF NOT EXISTS redaction_replaced (kind TEXT NOT NULL, hash TEXT NOT NULL, next TEXT NOT NULL, PRIMARY KEY (kind, hash)) STRICT'

// A failed capture changes its receipt without a new generation, so the stamp
// covers the receipts themselves.
const stampOf = db => `${generation(db)}:${digestOf(db.all('SELECT batch, chunk, result, reason, attempts FROM captures ORDER BY batch, chunk'))}`
const setMark = (db, mark) => db.run("INSERT INTO meta (key, value) VALUES ('redaction', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(mark))
// A file's size and time, or null when it is missing.
const pathOf = (kind, hash) => kind === 'source' ? sourcePath(hash) : recordPath(hash)
const seenOf = (io, kind, hash) => { const st = io.stat(pathOf(kind, hash)); return st && `${st.size}:${st.mtimeMs}` }
const setFile = ({ db, io }, version, kind, hash, dirty, cites = []) => db.run('INSERT OR REPLACE INTO redaction_files (kind, hash, version, dirty, cites, seen) VALUES (?, ?, ?, ?, ?, ?)', kind, hash, version, dirty ? 1 : 0, JSON.stringify(cites), seenOf(io, kind, hash))

const damaged = what => new StoreError(`Knowledge ${what} is missing or damaged; nothing was cleaned`, 'state_unreadable')

// A retained file's exact text, or an error: bytes that cannot be verified
// are never rewritten, because their citations cannot be moved with them.
function intact(io, rel, row) {
  const text = io.read(rel)
  if (text === null || sha256(text) !== row.hash || Buffer.byteLength(text) !== row.bytes) throw damaged('file')
  return text
}

function maskJson(text, mask) {
  if (text === null) return null
  try { return JSON.stringify(maskDeep(JSON.parse(text), mask)) } catch { return mask(text) }
}
const maskNames = (names, mask) => ({ ...names, title: mask(names.title), ...(Array.isArray(names.aliases) ? { aliases: names.aliases.map(mask) } : {}) })
// The key of a chat source starts with chat:<chat id> on a line of its own.
function maskKey(key, mask) {
  const [, chat, rest] = /^chat:(.*)([^]*)$/.exec(key) || []
  return chat === undefined ? mask(key) : `chat:${maskDeep({ chat }, mask).chat}${mask(rest)}`
}
const sourceRow = (row, mask) => ({ title: mask(row.title), origin: maskJson(row.origin, mask), origin_key: maskKey(row.origin_key, mask) })

function readRevision(io, row) {
  const text = intact(io, recordPath(row.hash), row)
  const meta = frontmatter(text)
  if (!meta || meta.id !== row.record_id || meta.revision !== row.revision || typeof meta.title !== 'string' || !Array.isArray(meta.evidence)) throw damaged('record file')
  return { meta, body: bodyOf(text) }
}

// The complete check of one row with its file: the bytes, for a revision also
// its record, and the source row of each citation. Returns the text.
function checkSource(io, row) {
  const text = intact(io, sourcePath(row.hash), row)
  if (lineCount(text) !== row.lines) throw damaged('source row')
  return text
}
function checkRevision({ db, io }, row) {
  const { meta, body } = readRevision(io, row)
  const record = db.get('SELECT * FROM records WHERE id = ?', row.record_id)
  if (!record || (record.revision === row.revision && !agrees(meta, toRecord(db, record)))) throw damaged('record row')
  if (meta.evidence.some(e => db.get('SELECT hash FROM sources WHERE id = ?', e.source_id)?.hash !== e.source_hash)) throw damaged('source row')
  return { meta, body }
}
// Every record has its complete history, and every revision its record.
function checkRecords(db) {
  if (db.get('SELECT 1 AS x FROM revisions WHERE record_id NOT IN (SELECT id FROM records) LIMIT 1')) throw damaged('record row')
  for (const row of db.all('SELECT * FROM records')) toRecord(db, row)
}

// A retry result that names a moved file: its new hash, and its new size too.
function follow(value, moved) {
  if (typeof value === 'string') return moved.get(value)?.hash ?? value
  if (Array.isArray(value)) return value.map(v => follow(v, moved))
  if (!value || typeof value !== 'object') return value
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, follow(v, moved)]))
  if ('bytes' in out && moved.has(value.hash)) out.bytes = moved.get(value.hash).bytes
  return out
}

function followResults(db, moved) {
  for (const r of moved.size ? db.all('SELECT rowid AS n, result FROM requests') : []) {
    if (!r.result.match(/[0-9a-f]{64}/g)?.some(hash => moved.has(hash))) continue
    try { db.run('UPDATE requests SET result = ? WHERE rowid = ?', JSON.stringify(follow(JSON.parse(r.result), moved)), r.n) } catch (err) { if (!(err instanceof SyntaxError)) throw err }
  }
}

// Row text outside sources and records, as the updates it needs: retry
// results, capture receipts and grants. A grant is for one exact resource, so
// one whose resource changes is revoked and keeps the masked text for display.
function otherRows(db, mask) {
  const out = []
  for (const r of db.all('SELECT rowid AS n, result FROM requests')) {
    const result = maskJson(r.result, mask)
    if (result !== r.result) out.push(['UPDATE requests SET result = ? WHERE rowid = ?', result, r.n])
  }
  for (const r of db.all('SELECT rowid AS n, result, reason FROM captures')) {
    const result = maskJson(r.result, mask)
    const reason = r.reason === null ? null : mask(r.reason)
    if (result !== r.result || reason !== r.reason) out.push(['UPDATE captures SET result = ?, reason = ? WHERE rowid = ?', result, reason, r.n])
  }
  for (const r of db.all('SELECT rowid AS n, kind, resource FROM grants')) {
    const { resource } = maskDeep({ kind: r.kind, resource: r.resource }, mask)
    if (resource !== r.resource) out.push(['UPDATE grants SET resource = ?, revoked = COALESCE(revoked, ?) WHERE rowid = ?', resource, JSON.stringify({ masked: true, at: new Date().toISOString() }), r.n])
  }
  return out
}

// Files that are missing or changed since they were read count as unread.
function checkFiles({ db, io }, version, deadline) {
  const until = Date.now() + (deadline - Date.now()) / 3
  const from = db.get("SELECT value FROM meta WHERE key = 'redaction_check'")?.value || ''
  const rows = db.all("SELECT kind, hash, seen, kind || hash AS at FROM redaction_files WHERE version = ? ORDER BY kind || hash <= ?, kind, hash", version, from)
  for (const { kind, hash, seen, at } of rows) {
    const st = seenOf(io, kind, hash)
    if (!st || st !== seen) db.run('DELETE FROM redaction_files WHERE kind = ? AND hash = ?', kind, hash)
    if (Date.now() > until) return db.run("INSERT INTO meta (key, value) VALUES ('redaction_check', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", at)
  }
  if (from) db.run("DELETE FROM meta WHERE key = 'redaction_check'")
}

// Read and verify the files not read at this version yet, in steps that each
// keep what they learned. False when the time is up first. Each step holds the
// write lock, so no other cleaner removes a file it is about to read.
function readFiles(ctx, mask, version, deadline) {
  const { db, io } = ctx
  const unread = kind => `NOT EXISTS (SELECT 1 FROM redaction_files f WHERE f.kind = '${kind}' AND f.hash = t.hash AND f.version = ${version})`
  const step = () => {
    const until = Date.now() + STEP_MS
    const rows = [
      ...db.all(`SELECT t.* FROM sources t WHERE ${unread('source')} LIMIT ?`, STEP_FILES).map(row => ['source', row]),
      ...db.all(`SELECT t.* FROM revisions t WHERE ${unread('record')} LIMIT ?`, STEP_FILES).map(row => ['record', row]),
    ]
    for (const [i, [kind, row]] of rows.entries()) {
      if (Date.now() > deadline) return 'late'
      if (i && Date.now() > until) return 'more'
      if (kind === 'source') {
        const text = checkSource(io, row)
        setFile(ctx, version, kind, row.hash, mask(text) !== text)
        continue
      }
      const { meta, body } = checkRevision(ctx, row)
      setFile(ctx, version, kind, row.hash, mask(body) !== body || JSON.stringify(maskNames(meta, mask)) !== JSON.stringify(meta), [...new Set(meta.evidence.map(e => e.source_id))])
    }
    return rows.length ? 'more' : 'all'
  }
  for (;;) {
    if (Date.now() > deadline) return false
    const got = db.immediate(step)
    if (got !== 'more') return got === 'all'
  }
}

// What needs cleaning, from the rows and the files read: units that each
// keep the store consistent (a source text with all revisions citing it, a
// source row, one revision, or the other rows). Smallest first, so one that is too large for a
// job holds up nothing else. Null when a file is not read yet.
function planOf({ db }, mask, version) {
  const files = kind => new Map(db.all('SELECT hash, dirty, cites FROM redaction_files WHERE kind = ? AND version = ?', kind, version).map(f => [f.hash, f]))
  const [sources, records] = [files('source'), files('record')]
  const dirty = new Map()
  const byId = new Map()
  for (const row of db.all('SELECT * FROM sources')) {
    byId.set(row.id, row.hash)
    if (!sources.has(row.hash)) return null
    const next = sourceRow(row, mask)
    if (!dirty.has(row.hash) && (sources.get(row.hash).dirty || Object.keys(next).some(k => next[k] !== row[k]))) dirty.set(row.hash, [])
  }
  checkRecords(db)
  const single = []
  for (const row of db.all('SELECT record_id AS id, revision, hash FROM revisions')) {
    const file = records.get(row.hash)
    if (!file) return null
    const cites = JSON.parse(file.cites).map(id => byId.get(id))
    if (cites.includes(undefined)) throw damaged('source row')
    const cited = new Set(cites.filter(hash => sources.get(hash).dirty))
    for (const hash of cited) dirty.get(hash).push(row)
    if (!cited.size && file.dirty) single.push(row)
  }
  const units = [...[...dirty].map(([hash, revisions]) => ({ hash, revisions })), ...single.map(row => ({ hash: null, revisions: [row] }))]
  if (otherRows(db, mask).length) units.push({ hash: null, revisions: [] })
  return { stamp: stampOf(db), units: units.sort((a, b) => a.revisions.length - b.revisions.length) }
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

// Clean one unit, inside the caller's transaction. Out of time, it rolls back,
// but the files it published stay (none is collected before the pass ends),
// so the next try is faster.
function cleanUnit(ctx, unit, mask, version, deadline) {
  const { db, io } = ctx
  const moved = new Map()
  const last = {}
  const checkTime = () => { if (Date.now() > deadline) throw Object.assign(new StoreError('the time for cleaning is up', 'busy'), { late: true }) }
  const put = (kind, rel, text, from, hash) => {
    checkTime()
    publish(io, rel, text, { folder: false })
    db.run('INSERT OR REPLACE INTO redaction_replaced (kind, hash, next) VALUES (?, ?, ?)', kind, from, hash)
    last[kind] = rel
    moved.set(from, { hash, bytes: Buffer.byteLength(text) })
  }
  const cited = new Map()
  if (unit.hash) {
    const hash = unit.hash
    const rows = db.all('SELECT * FROM sources WHERE hash = ?', hash)
    const before = intact(io, sourcePath(hash), rows[0])
    const after = mask(before)
    if (lineCount(after) !== lineCount(before)) throw new StoreError('masking changed the lines of a source; nothing was cleaned')
    const to = sha256(after)
    if (to !== hash) put('source', sourcePath(to), after, hash, to)
    setFile(ctx, version, 'source', to, false)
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
  for (const { id, revision } of unit.revisions) {
    checkTime()
    const row = db.get('SELECT * FROM revisions WHERE record_id = ? AND revision = ?', id, revision)
    const { meta, body } = readRevision(io, row)
    const cites = [...new Set(meta.evidence.map(e => e.source_id))]
    const next = { ...maskNames(meta, mask), evidence: relink(meta.evidence) }
    const nextBody = mask(body)
    if (nextBody === body && JSON.stringify(next) === JSON.stringify(meta)) { setFile(ctx, version, 'record', row.hash, false, cites); continue }
    carryFences(db, body, nextBody)
    carryFences(db, meta.title, next.title)
    for (const [i, alias] of (meta.aliases || []).entries()) carryFences(db, alias, next.aliases[i])
    for (const e of meta.evidence) {
      const src = cited.get(e.source_id)
      if (src?.from === e.source_hash) carryFences(db, passage(src.before, e.start_line, e.end_line), passage(src.after, e.start_line, e.end_line))
    }
    const text = `---\n${JSON.stringify(next, null, 2)}\n---\n${nextBody}\n`
    const hash = sha256(text)
    put('record', recordPath(hash), text, row.hash, hash)
    setFile(ctx, version, 'record', hash, false, cites)
    db.run('UPDATE revisions SET hash = ?, bytes = ?, text_key = ? WHERE record_id = ? AND revision = ?', hash, Buffer.byteLength(text), nextBody === body ? row.text_key : textKey(nextBody), id, revision)
    const record = db.get('SELECT revision, data FROM records WHERE id = ?', id)
    if (record.revision !== revision) continue
    const data = JSON.parse(record.data)
    db.run('UPDATE records SET hash = ?, data = ? WHERE id = ?', hash, JSON.stringify({ ...maskNames(data, mask), evidence: relink(data.evidence) }), id)
    if (!agrees(next, toRecord(db, db.get('SELECT * FROM records WHERE id = ?', id)))) throw damaged('record row')
  }
  if (!unit.hash && !unit.revisions.length) for (const [sql, ...params] of otherRows(db, mask)) db.run(sql, ...params)
  followResults(db, moved)
  for (const rel of Object.values(last)) io.sync?.(rel)
  return bump(db)
}

// Clean the live rows and files. Returns { status }:
//   clean    nothing changed since the last completed pass, also no file
//   sweep    rows and files are clean; the caller removes what SQLite kept of
//            old ones (compact), then calls finish with this stamp. First the
//            state, when it is not compacted yet: that ends only when no reader
//            has a snapshot from before the cleaning, so no process can write
//            old text to the index after it. Then the index. Also when no live row needed a change: an
//            old text may have been replaced since the last pass.
//   pending  the time is up; the next call continues. large: a unit that had
//            the full time did not fit.
// older says that text needed cleaning after a completed pass of this version,
// which only a process of an earlier version can have written.
//
// Each unit is one transaction, so running out of time undoes only that unit.
// None starts after deadline; one that started may go on until unitDeadline.
export function rescrub(ctx, { mask, version, deadline = Infinity, unitDeadline = deadline }) {
  const { db } = ctx
  const mine = () => { const mark = rescrubMark(db); return mark?.version === version ? mark : null }
  if (rescrubMark(db)?.version > version) return { status: 'clean' }
  let changed = false
  let again = false
  let started = Infinity
  const result = (status, more) => ({ status, older: again && changed, ...more })
  try {
    if (Date.now() > deadline) return result('pending')
    db.exec('PRAGMA secure_delete = ON')
    db.exec(FILES)
    db.exec(REPLACED)
    checkFiles(ctx, version, deadline)
    for (;;) {
      if (!readFiles(ctx, mask, version, deadline)) return result('pending')
      const at = db.snapshot(() => ({ mark: mine(), stamp: stampOf(db) }))
      if (at.mark?.stamp === at.stamp) return result(at.mark.phase === 'done' ? 'clean' : 'sweep', { stamp: at.stamp, compacted: Boolean(at.mark.compacted), again: Boolean(at.mark.again) })
      const plan = db.snapshot(() => planOf(ctx, mask, version))
      if (!plan) continue
      // The mark is read again with the write lock: another job may clean
      // the same store. Only an unchanged store takes the plan's result.
      let expected = db.immediate(() => {
        if (stampOf(db) !== plan.stamp) return null
        const mark = mine()
        again = mark?.phase === 'done' || Boolean(mark?.again)
        setMark(db, { version, phase: 'sweep', ...(again ? { again } : {}), ...(plan.units.length ? {} : { stamp: plan.stamp }) })
        return generation(db)
      })
      if (expected === null) continue
      for (const unit of plan.units) {
        started = Date.now()
        if (started > deadline) return result('pending')
        // A write since the plan may cite a text a unit moves: plan again.
        expected = db.immediate(() => generation(db) === expected ? cleanUnit(ctx, unit, mask, version, unitDeadline) : null)
        if (expected === null) break
        changed = true
      }
    }
  } catch (err) {
    if (err?.code !== 'busy') throw err
    return result('pending', { large: Boolean(err.late) && unitDeadline - started >= FULL_MS })
  }
}

// The state was compacted for this stamp: the next job starts with the index.
export function stateCompacted(db, stamp) {
  db.immediate(() => {
    const mark = rescrubMark(db)
    if (mark?.phase === 'sweep' && mark.stamp === stamp) setMark(db, { ...mark, compacted: true })
  })
}

// The end of a pass, after compact: no reader holds a snapshot from before it,
// so the replaced files can go. False when one of them cannot be removed yet,
// or when the store changed since the sweep; the next job then goes on.
export function finish(ctx, { version, stamp }) {
  const { db } = ctx
  return db.immediate(() => {
    const mark = rescrubMark(db)
    if (mark?.version !== version || mark.stamp !== stamp || stampOf(db) !== stamp) return false
    if (!removeReplaced(ctx)) return false
    db.run("DELETE FROM redaction_files WHERE version <> ? OR (kind = 'source' AND hash NOT IN (SELECT hash FROM sources)) OR (kind = 'record' AND hash NOT IN (SELECT hash FROM revisions))", version)
    setMark(db, { version, phase: 'done', stamp })
    return true
  })
}

// The hashes that rows name now.
const namedBy = db => ({ record: new Set(db.all('SELECT hash FROM revisions').map(r => r.hash)), source: new Set(db.all('SELECT hash FROM sources').map(r => r.hash)) })

// Remove exactly the files that the cleaning replaced, whatever else the
// folders hold. Nothing goes while a replacement is missing or changed since it
// was written; a next job reads it. A file that a row names again stays.
function removeReplaced({ db, io }) {
  const rows = db.all('SELECT kind, hash, next FROM redaction_replaced')
  if (!rows.length) return true
  const named = namedBy(db)
  const seen = new Map(db.all('SELECT kind, hash, seen FROM redaction_files').map(f => [f.kind + f.hash, f.seen]))
  for (const { kind, next } of rows) if (named[kind].has(next) && (!seen.get(kind + next) || seenOf(io, kind, next) !== seen.get(kind + next))) return false
  let all = true
  for (const { kind, hash } of rows) {
    try { if (!named[kind].has(hash)) io.remove(pathOf(kind, hash)) } catch { all = false; continue }
    db.run('DELETE FROM redaction_replaced WHERE kind = ? AND hash = ?', kind, hash)
  }
  return all
}

// Vault files that no row names: left by a crash or a failed write. Only our
// own content-addressed names and their temp files.
function leftovers({ db, io }) {
  const out = []
  const named = namedBy(db)
  for (const kind of ['record', 'source']) {
    for (const name of io.list(`${kind}s`)) {
      const [, hash, temp] = (kind === 'record' ? /^([0-9a-f]{64})\.md(\.tmp-.*)?$/ : /^([0-9a-f]{64})\.txt(\.tmp-.*)?$/).exec(name) || []
      if (hash && (temp || !named[kind].has(hash))) out.push(`${kind}s/${name}`)
    }
  }
  return out
}

// Remove the leftovers of a clean store, in one run that first reads and checks
// every record, revision, citation and source file. Damage throws; without
// time for all of it, or with a write meanwhile, nothing is removed, and the
// result is false: a later run starts again. Writers publish inside their
// transaction, so an unchanged stamp under the write lock means that no
// leftover belongs to a write.
export function collectLeftovers(ctx, { deadline = Infinity } = {}) {
  const { db, io } = ctx
  const idle = () => rescrubMark(db)?.phase === 'done'
  if (!idle()) return true
  const found = db.snapshot(() => {
    const stamp = stampOf(db)
    const files = leftovers(ctx)
    if (!files.length) return { files }
    checkRecords(db)
    for (const [check, sql] of [[row => checkSource(io, row), 'SELECT * FROM sources'], [row => checkRevision(ctx, row), 'SELECT * FROM revisions']]) {
      for (const row of db.all(sql)) {
        if (Date.now() > deadline) return null
        check(row)
      }
    }
    return Date.now() > deadline ? null : { files, stamp }
  })
  if (!found?.files.length) return Boolean(found)
  return db.immediate(() => {
    if (!idle() || stampOf(db) !== found.stamp) return false
    let all = true
    for (const rel of found.files) try { io.remove(rel) } catch { all = false }
    return all
  })
}

// Rewrite one database without its free pages and empty its WAL. False when a
// reader still needs the WAL; the old bytes then stay until a later pass.
export function compact(db) {
  db.exec('PRAGMA secure_delete = ON')
  db.exec('VACUUM')
  return Number(db.get('PRAGMA wal_checkpoint(TRUNCATE)').busy) === 0
}

// How long to allow for compact: a second, and 20 MB of database per second,
// which a slow disk still reaches.
export const vacuumMs = db => 1000 + Number(db.get('PRAGMA page_count').page_count) * Number(db.get('PRAGMA page_size').page_size) / 20000
