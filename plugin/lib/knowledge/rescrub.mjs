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
//   { version, phase: 'sweep', again?, stamp?, late? }  not finished: replaced files
//       and old bytes may remain. again: a pass had completed before. stamp:
//       rows and files are clean at this stamp, only the old bytes remain.
//       late: the sources that ran out of time, with how often (see rescrub).
//   { version, phase: 'done', stamp }            clean at that stamp
// Every write of text moves the stamp, also one from an older process that
// still runs, so the next pass sees it and checks the store again.
//
// Files are immutable, so each is read once per version: redaction_files says
// which hashes were read, whether they need cleaning and what they cite. A
// scan that runs out of time goes on from there, and so does a later pass.
//
// Pure domain code: the host passes mask(text), the length-preserving filter.
import { StoreError, agrees, bodyOf, bump, digestOf, frontmatter, generation, lineCount, maskDeep, passage, publish, recordPath, removeUnreferenced, rescrubMark, sha256, sourcePath, textKey, toRecord } from './store.mjs'

const STEP_FILES = 100
// A step (one write transaction) ends after the file or unit that passes this.
const STEP_MS = 500
const FILES = 'CREATE TABLE IF NOT EXISTS redaction_files (kind TEXT NOT NULL, hash TEXT NOT NULL, version INTEGER NOT NULL, dirty INTEGER NOT NULL, cites TEXT NOT NULL, PRIMARY KEY (kind, hash)) STRICT'

// A failed capture changes its receipt without a new generation, so the stamp
// covers the receipts themselves.
const stampOf = db => `${generation(db)}:${digestOf(db.all('SELECT batch, chunk, result, reason, attempts FROM captures ORDER BY batch, chunk'))}`
const setMark = (db, mark) => db.run("INSERT INTO meta (key, value) VALUES ('redaction', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(mark))
const setFile = (db, version, kind, hash, dirty, cites = []) => db.run('INSERT OR REPLACE INTO redaction_files (kind, hash, version, dirty, cites) VALUES (?, ?, ?, ?, ?)', kind, hash, version, dirty ? 1 : 0, JSON.stringify(cites))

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
const sourceRow = (row, mask) => ({ title: mask(row.title), origin: maskJson(row.origin, mask), origin_key: mask(row.origin_key) })

function readRevision(io, row) {
  const text = intact(io, recordPath(row.hash), row)
  const meta = frontmatter(text)
  if (!meta || meta.id !== row.record_id || meta.revision !== row.revision || typeof meta.title !== 'string' || !Array.isArray(meta.evidence)) throw damaged('record file')
  return { meta, body: bodyOf(text) }
}

// A receipt that names a moved file: its new hash, and its new size too.
function follow(value, moved) {
  if (typeof value === 'string') return moved.get(value)?.hash ?? value
  if (Array.isArray(value)) return value.map(v => follow(v, moved))
  if (!value || typeof value !== 'object') return value
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, follow(v, moved)]))
  if ('bytes' in out && moved.has(value.hash)) out.bytes = moved.get(value.hash).bytes
  return out
}

// Row text outside sources and records: retry results (they follow the moved
// files), capture receipts and grants.
function otherRows(db, mask, moved = new Map()) {
  const out = []
  for (const r of db.all('SELECT rowid AS n, result FROM requests')) {
    let next = maskJson(r.result, mask)
    if (moved.size) try { next = JSON.stringify(follow(JSON.parse(next), moved)) } catch {}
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
        const text = intact(io, sourcePath(row.hash), row)
        if (lineCount(text) !== row.lines) throw damaged('source row')
        setFile(db, version, kind, row.hash, mask(text) !== text)
        continue
      }
      const { meta, body } = readRevision(io, row)
      const record = db.get('SELECT * FROM records WHERE id = ?', row.record_id)
      if (!record || (record.revision === row.revision && !agrees(meta, toRecord(db, record)))) throw damaged('record row')
      setFile(db, version, kind, row.hash, mask(body) !== body || JSON.stringify(maskNames(meta, mask)) !== JSON.stringify(meta), [...new Set(meta.evidence.map(e => e.source_id))])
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
// keep the store consistent (a source text with all revisions citing it).
// Null when a file is not read yet.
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
  if (db.get('SELECT 1 AS x FROM revisions WHERE record_id NOT IN (SELECT id FROM records) LIMIT 1')) throw damaged('record row')
  for (const row of db.all('SELECT * FROM records')) toRecord(db, row)
  const single = []
  for (const row of db.all('SELECT record_id AS id, revision, hash FROM revisions')) {
    const file = records.get(row.hash)
    if (!file) return null
    const cited = new Set(JSON.parse(file.cites).map(id => byId.get(id)).filter(hash => dirty.has(hash)))
    for (const hash of cited) dirty.get(hash).push(row)
    if (!cited.size && file.dirty) single.push(row)
  }
  const units = [...[...dirty].map(([hash, revisions]) => ({ hash, revisions })), ...single.map(row => ({ hash: null, revisions: [row] }))]
  if (!units.length && otherRows(db, mask).length) units.push({ hash: null, revisions: [] })
  return { stamp: stampOf(db), units }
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

// One step, inside the caller's transaction: clean units from index at on.
// Returns the index of the first unit left. Out of time inside one unit, the
// step rolls back, but the files it published stay (nothing is collected before
// the pass ends), so the next try is faster.
function clean(ctx, units, at, mask, version, deadline) {
  const { db, io } = ctx
  const until = Math.min(deadline, Date.now() + STEP_MS)
  const moved = new Map()
  const last = {}
  const put = (kind, rel, text) => {
    if (Date.now() > deadline) throw Object.assign(new StoreError('the time for cleaning is up', 'busy'), { late: units[at - 1].hash })
    publish(io, rel, text, { folder: false })
    last[kind] = rel
  }
  // A file can move twice in one step, when two of its sources change.
  const move = (from, hash, text) => {
    const to = { hash, bytes: Buffer.byteLength(text) }
    for (const [key, value] of moved) if (value.hash === from) moved.set(key, to)
    moved.set(from, to)
  }
  do cleanUnit(db, io, units[at++], mask, version, put, move)
  while (at < units.length && Date.now() <= until)
  for (const [sql, ...params] of otherRows(db, mask, moved)) db.run(sql, ...params)
  for (const rel of Object.values(last)) io.sync?.(rel)
  bump(db)
  return at
}

function cleanUnit(db, io, unit, mask, version, put, move) {
  const cited = new Map()
  if (unit.hash) {
    const hash = unit.hash
    const rows = db.all('SELECT * FROM sources WHERE hash = ?', hash)
    const before = intact(io, sourcePath(hash), rows[0])
    const after = mask(before)
    if (lineCount(after) !== lineCount(before)) throw new StoreError('masking changed the lines of a source; nothing was cleaned')
    const to = sha256(after)
    if (to !== hash) { put('source', sourcePath(to), after); move(hash, to, after) }
    setFile(db, version, 'source', to, false)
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
    const row = db.get('SELECT * FROM revisions WHERE record_id = ? AND revision = ?', id, revision)
    const { meta, body } = readRevision(io, row)
    const cites = [...new Set(meta.evidence.map(e => e.source_id))]
    const next = { ...maskNames(meta, mask), evidence: relink(meta.evidence) }
    const nextBody = mask(body)
    if (nextBody === body && JSON.stringify(next) === JSON.stringify(meta)) { setFile(db, version, 'record', row.hash, false, cites); continue }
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
    move(row.hash, hash, text)
    setFile(db, version, 'record', hash, false, cites)
    db.run('UPDATE revisions SET hash = ?, bytes = ?, text_key = ? WHERE record_id = ? AND revision = ?', hash, Buffer.byteLength(text), nextBody === body ? row.text_key : textKey(nextBody), id, revision)
    const record = db.get('SELECT revision, data FROM records WHERE id = ?', id)
    if (record.revision !== revision) continue
    const data = JSON.parse(record.data)
    db.run('UPDATE records SET hash = ?, data = ? WHERE id = ?', hash, JSON.stringify({ ...maskNames(data, mask), evidence: relink(data.evidence) }), id)
    if (!agrees(next, toRecord(db, db.get('SELECT * FROM records WHERE id = ?', id)))) throw damaged('record row')
  }
}

// Clean the live rows and files. Returns { status }:
//   clean    nothing to do since the last completed pass
//   sweep    rows and files are clean; the caller removes what SQLite kept of
//            the old ones (compact), then calls finish with this stamp
//   pending  the time is up; the next call continues
// older says that text needed cleaning after a completed pass of this version,
// which only a process of an earlier version can have written.
//
// A source changes together with every revision that cites it. One that ran out
// of time goes first in the next call, alone, until aloneDeadline. If that is
// not enough either, large says so, and it goes last from then on.
export function rescrub(ctx, { mask, version, deadline = Infinity, aloneDeadline = deadline }) {
  const { db } = ctx
  const mine = () => { const mark = rescrubMark(db); return mark?.version === version ? mark : null }
  if (rescrubMark(db)?.version > version || (mine()?.phase === 'done' && mine().stamp === stampOf(db))) return { status: 'clean' }
  let changed = false
  let again = false
  const result = (status, stamp) => ({ status, stamp, older: again && changed, large: Object.values(mine()?.late || {}).some(n => n > 1) })
  try {
    if (Date.now() > deadline) return result('pending')
    db.exec('PRAGMA secure_delete = ON')
    db.exec(FILES)
    for (;;) {
      const at = db.snapshot(() => ({ mark: mine(), stamp: stampOf(db) }))
      if (at.mark?.phase === 'sweep' && at.mark.stamp === at.stamp) return result('sweep', at.stamp)
      if (!readFiles(ctx, mask, version, deadline)) return result('pending')
      const plan = db.snapshot(() => planOf(ctx, mask, version))
      if (!plan) continue
      const tries = mine()?.late || {}
      const late = Object.fromEntries(plan.units.filter(u => tries[u.hash]).map(u => [u.hash, tries[u.hash]]))
      const rank = unit => ({ 1: 0 })[late[unit.hash]] ?? (late[unit.hash] ? 2 : 1)
      plan.units.sort((a, b) => rank(a) - rank(b))
      // The mark is read again with the write lock: another job may clean
      // the same store. Only an unchanged store takes the plan's result.
      const begun = db.immediate(() => {
        if (stampOf(db) !== plan.stamp) return null
        const mark = mine()
        again = mark?.phase === 'done' || Boolean(mark?.again)
        if (mark?.phase === 'done' && !plan.units.length) { setMark(db, { ...mark, stamp: plan.stamp }); return 'clean' }
        setMark(db, { version, phase: 'sweep', ...(again ? { again } : {}), ...(plan.units.length ? { late } : { stamp: plan.stamp }) })
        return 'sweep'
      })
      if (!begun) continue
      if (!plan.units.length) return result(begun, plan.stamp)
      let expected = plan.stamp
      for (let at = 0; at < plan.units.length;) {
        if (Date.now() > deadline) return result('pending')
        const alone = late[plan.units[at].hash] === 1
        const [units, until] = alone ? [plan.units.slice(0, at + 1), aloneDeadline] : [plan.units, deadline]
        // A write since the plan may cite a text a unit moves: plan again.
        const next = db.immediate(() => stampOf(db) === expected ? { at: clean(ctx, units, at, mask, version, until), stamp: stampOf(db) } : null)
        if (!next) break
        changed = true
        ;({ at, stamp: expected } = next)
      }
    }
  } catch (err) {
    if (err?.code !== 'busy') throw err
    if (err.late) db.immediate(() => {
      const mark = mine()
      if (mark?.phase === 'sweep') setMark(db, { ...mark, late: { ...mark.late, [err.late]: (mark.late?.[err.late] || 0) + 1 } })
    })
    return result('pending')
  }
}

// The end of a pass, after compact: no reader holds a snapshot from before it,
// so the replaced files can go. False when one of them cannot be removed, or
// when the store changed since the sweep; the next job then goes on.
export function finish(ctx, { version, stamp }) {
  const { db } = ctx
  return db.immediate(() => {
    const mark = rescrubMark(db)
    if (mark?.version !== version || mark.stamp !== stamp || stampOf(db) !== stamp) return false
    if (removeUnreferenced(ctx).left) return false
    db.run("DELETE FROM redaction_files WHERE version <> ? OR (kind = 'source' AND hash NOT IN (SELECT hash FROM sources)) OR (kind = 'record' AND hash NOT IN (SELECT hash FROM revisions))", version)
    setMark(db, { version, phase: 'done', stamp })
    return true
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
