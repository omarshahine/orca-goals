// The Knowledge SQLite adapter. Node's built-in node:sqlite, imported lazily
// so a bot without Knowledge never loads it, and refused with a clear message
// on Node older than NODE_FLOOR (the rest of the plugin keeps its own floor).
// A later PR can swap in a pinned native module behind the same interface:
//   all(sql, ...params) -> rows      get(sql, ...params) -> row | undefined
//   run(sql, ...params) -> info      exec(sql)
//   immediate(fn) -> fn's result, inside one BEGIN IMMEDIATE transaction
//   snapshot(fn)  -> fn's result, inside one read transaction (one snapshot)
//   close()
//
// Pure domain code: no imports outside lib/knowledge and Node built-ins.

import { pathToFileURL } from 'node:url'

export const NODE_FLOOR = '22.13.0'

export class StorageUnavailable extends Error {
  constructor(message) {
    super(message)
    this.name = 'StorageUnavailable'
    this.code = 'storage_unavailable'
  }
}

export class StorageBusy extends Error {
  constructor() {
    super('the Knowledge store is busy with another writer; try again')
    this.name = 'StorageBusy'
    this.code = 'busy'
  }
}

const parts = v => String(v).split('.').map(n => Number.parseInt(n, 10) || 0)
export function nodeSupported(version = process.versions.node) {
  const [a, b, c] = parts(version)
  const [x, y, z] = parts(NODE_FLOOR)
  return a !== x ? a > x : b !== y ? b > y : c >= z
}

let loaded = null
export async function loadSqlite(version = process.versions.node) {
  if (!nodeSupported(version)) throw new StorageUnavailable(`Knowledge storage needs Node.js ${NODE_FLOOR} or newer (this host runs ${version}). The rest of the plugin still works; point the Node path setting at a newer Node to use Knowledge.`)
  try {
    loaded ||= await import('node:sqlite')
  } catch (err) {
    throw new StorageUnavailable(`Knowledge storage could not load node:sqlite: ${err.message}`)
  }
  return loaded
}

const SQLITE_BUSY = 5

function fileUrl(path, params) {
  const url = pathToFileURL(path)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return url
}

// Whether node:sqlite takes URI file names (Node 22.15+, not 22.13, 22.14 or
// 23.0). A read-only open needs them for immutable and readonly_shm. The
// probe is an in-memory database: it creates no file.
let uriKnown = null
export async function uriSupported(nodeVersion) {
  if (uriKnown !== null) return uriKnown
  const { DatabaseSync } = await loadSqlite(nodeVersion)
  try {
    new DatabaseSync(new URL('file:knowledge-uri-probe?mode=memory'), { readOnly: true }).close()
    uriKnown = true
  } catch {
    uriKnown = false
  }
  return uriKnown
}

// Open (creating if needed) one database file in WAL mode. readOnly opens an
// existing file without converting or writing it, and makes the connection
// query-only. immutable (read-only, URI file names only) also takes no locks
// and opens no -wal or -shm file: only for a database without sidecars, whose
// caller checks afterwards that no writer appeared. readonlyShm (read-only,
// URI file names only) maps an existing -shm read-only and never writes or
// creates it; SQLite still reads the current WAL.
export async function openDatabase(path, { busyMs = 10000, nodeVersion, readOnly = false, immutable = false, readonlyShm = false } = {}) {
  const { DatabaseSync } = await loadSqlite(nodeVersion)
  if (immutable || readonlyShm) readOnly = true
  const target = immutable ? fileUrl(path, { immutable: '1' }) : readonlyShm ? fileUrl(path, { readonly_shm: '1' }) : path
  const db = readOnly ? new DatabaseSync(target, { readOnly: true }) : new DatabaseSync(path)
  const busy = err => err && (err.errcode === SQLITE_BUSY || (err.errcode & 0xff) === SQLITE_BUSY)
  const guard = fn => { try { return fn() } catch (err) { throw busy(err) ? new StorageBusy() : err } }
  // Close the handle if any setup step fails, so nothing leaks.
  try {
    guard(() => db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyMs))}`))
    if (!readOnly) {
      guard(() => db.exec('PRAGMA journal_mode = WAL'))
      guard(() => db.exec('PRAGMA synchronous = FULL'))
    } else guard(() => db.exec('PRAGMA query_only = 1'))
  } catch (err) {
    try { db.close() } catch {}
    throw err
  }
  let depth = 0
  return {
    all: (sql, ...p) => guard(() => db.prepare(sql).all(...p)),
    get: (sql, ...p) => guard(() => db.prepare(sql).get(...p)),
    run: (sql, ...p) => guard(() => db.prepare(sql).run(...p)),
    exec: sql => guard(() => db.exec(sql)),
    immediate(fn) {
      guard(() => db.exec('BEGIN IMMEDIATE'))
      depth++
      try {
        const out = fn()
        guard(() => db.exec('COMMIT'))
        return out
      } catch (err) {
        try { db.exec('ROLLBACK') } catch {}
        throw err
      } finally {
        depth--
      }
    },
    // WAL readers see one consistent snapshot from their first read until
    // the transaction ends, so a concurrent commit cannot split a response.
    // A nested call joins the open transaction. The depth is counted here:
    // DatabaseSync.isTransaction only exists from Node 22.16.
    snapshot(fn) {
      if (depth > 0 || db.isTransaction === true) return fn()
      guard(() => db.exec('BEGIN DEFERRED'))
      depth++
      try { return fn() } finally {
        depth--
        try { db.exec('COMMIT') } catch { try { db.exec('ROLLBACK') } catch {} }
      }
    },
    close: () => db.close(),
  }
}

// Whether this SQLite build has FTS5 (PR-C's ranked search depends on it).
export async function hasFts5() {
  const { DatabaseSync } = await loadSqlite()
  const db = new DatabaseSync(':memory:')
  try { db.exec("CREATE VIRTUAL TABLE t USING fts5(title, body, tokenize='unicode61')"); return true } catch { return false } finally { db.close() }
}
