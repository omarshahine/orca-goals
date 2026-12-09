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

// Open (creating if needed) one database file in WAL mode. readOnly opens an
// existing file without creating, converting or writing anything.
export async function openDatabase(path, { busyMs = 10000, nodeVersion, readOnly = false } = {}) {
  const { DatabaseSync } = await loadSqlite(nodeVersion)
  const db = readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path)
  const busy = err => err && (err.errcode === SQLITE_BUSY || (err.errcode & 0xff) === SQLITE_BUSY)
  const guard = fn => { try { return fn() } catch (err) { throw busy(err) ? new StorageBusy() : err } }
  // Close the handle if any setup step fails, so nothing leaks.
  try {
    guard(() => db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyMs))}`))
    if (!readOnly) {
      guard(() => db.exec('PRAGMA journal_mode = WAL'))
      guard(() => db.exec('PRAGMA synchronous = FULL'))
    }
  } catch (err) {
    try { db.close() } catch {}
    throw err
  }
  return {
    all: (sql, ...p) => guard(() => db.prepare(sql).all(...p)),
    get: (sql, ...p) => guard(() => db.prepare(sql).get(...p)),
    run: (sql, ...p) => guard(() => db.prepare(sql).run(...p)),
    exec: sql => guard(() => db.exec(sql)),
    immediate(fn) {
      guard(() => db.exec('BEGIN IMMEDIATE'))
      try {
        const out = fn()
        guard(() => db.exec('COMMIT'))
        return out
      } catch (err) {
        try { db.exec('ROLLBACK') } catch {}
        throw err
      }
    },
    // WAL readers see one consistent snapshot from their first read until
    // the transaction ends, so a concurrent commit cannot split a response.
    snapshot(fn) {
      if (db.isTransaction) return fn()
      guard(() => db.exec('BEGIN DEFERRED'))
      try { return fn() } finally { try { db.exec('COMMIT') } catch { try { db.exec('ROLLBACK') } catch {} } }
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
