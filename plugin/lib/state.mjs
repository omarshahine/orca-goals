// Bot state (watermarks, pause, job settings) as numbered versions in
// mind/state/ (KTD7, KTD10, KTD11). There is no lock.
//
// An update reads the newest version N, builds the next state, writes it to a
// temp file, checks that N is still exactly what it read, and commits it as
// version N+1 with link(), which fails if N+1 exists. A successful link() is
// final: the commit counts, and the transform never runs again. A writer that
// loses re-reads and retries, so no update is lost.
//
// Version numbers are never freed while a writer could still aim at them:
// - Pruning first turns old versions into empty tombstones by rename, so the
//   name stays taken (link() on it still fails).
// - Tombstones and deletions go strictly upward from the lowest number, and a
//   tombstone is deleted only when every lower number is already gone and it
//   is a week old.
// So while version N is intact, N+1 cannot have been deleted, and the pre-link
// check that N is unchanged means N+1 is a fresh number when link() succeeds.
// A writer would have to stall for a week between that check and its link()
// to reuse a number.
import { closeSync, constants, lstatSync, openSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { ensureDirIn, parentIdentity } from './files.mjs'
import { resolveWritable } from './guard.mjs'
import { HOST, TRANSIENT, fsOps, retryTransient } from './platform.mjs'

// Windows notes (NTFS). link() makes a hard link and fails with EEXIST when
// the name exists, as on APFS, so the commit is the same. A file another
// process holds without share-delete (a scanner, the indexer) can make
// open, rename and link fail with EPERM, EBUSY or EACCES for a moment; those
// are retried a few times (retryTransient, a no-op off Windows). A deleted
// file whose handle someone still holds stays listed, unreadable (EPERM),
// until that handle closes. An unreadable version is never taken for a gone
// one: a read that stays refused after the retries fails (the caller retries
// later), because skipping it could hand an older snapshot to the next
// commit. Pruning, which runs after a commit, stops at such a file instead.
// A volume without hard links (FAT, exFAT) cannot hold mind/state and fails
// closed with a clear error.
const NO_HARD_LINKS = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EISDIR', 'EINVAL'])

const DIR = 'mind/state'
const KEEP = 10
const MAX_TRIES = 200
const HOUR = 3600000
const VERSION_FILE = /^(\d{12})\.json$/
const TMP_FILE = /^\.tmp-/
const NOFOLLOW = constants.O_NOFOLLOW || 0

const fileName = (v) => `${String(v).padStart(12, '0')}.json`

function ages(env) {
  const num = (k, d) => (env[k] !== undefined ? Number(env[k]) : d)
  return {
    prune: num('ORCA_GOALS_STATE_PRUNE_AGE_MS', HOUR),
    tombstone: num('ORCA_GOALS_STATE_TOMBSTONE_AGE_MS', 7 * 24 * HOUR),
    tmp: num('ORCA_GOALS_STATE_TMP_AGE_MS', HOUR),
  }
}

export function emptyState() {
  return { version: 1, watermarks: {}, pendingActivity: {}, lastMessageDate: null, paused: false }
}

function stateDir(home, env) {
  return resolveWritable(home, DIR, env)
}

function listDir(home, env) {
  try {
    return readdirSync(stateDir(home, env))
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
}

function versions(home, env) {
  return listDir(home, env)
    .map((n) => VERSION_FILE.exec(n))
    .filter(Boolean)
    .map((m) => Number(m[1]))
    .sort((a, b) => b - a)
}

// A version's exact text, or null only when it is gone (ENOENT). Anything
// else, including EPERM/EBUSY/EACCES still refused after the Windows
// retries, throws.
function readText(home, v, env, { platform = HOST.platform } = {}) {
  const file = join(stateDir(home, env), fileName(v))
  try {
    return retryTransient(() => fsOps.readFile(file, 'utf8'), { platform })
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
}

// For pruning only: undefined when the file cannot be read right now, so the
// caller stops instead of guessing.
function readForPrune(home, v, env) {
  try {
    return readText(home, v, env)
  } catch {
    return undefined
  }
}

function parse(text) {
  if (!text) return null
  try {
    const f = JSON.parse(text)
    return f && typeof f === 'object' && f.state && typeof f.state === 'object' ? f : null
  } catch {
    return null
  }
}

// Newest readable state, the newest number on disk, and that file's exact text.
export function readVersioned(home, env = process.env) {
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const vs = versions(home, env)
    if (vs.length === 0) return { state: emptyState(), version: 0, topText: null, id: null }
    const topText = readText(home, vs[0], env)
    // A missing top means the listing is stale: list again. A tombstoned top
    // normally means the same (pruning never tombstones the newest versions),
    // but a folder whose top stays a tombstone (damaged by hand) is accepted
    // after a few tries and treated like a corrupt top: the state falls back to
    // the newest readable version, or empty, and the next commit goes above it.
    if (topText === null) continue
    if (topText === '' && attempt < 3) continue
    let found = null
    for (const v of vs) {
      const f = parse(v === vs[0] ? topText : readText(home, v, env))
      if (f) {
        if (f.state.version !== undefined && f.state.version !== 1) throw new Error(`unsupported orca-goals state schema ${f.state.version}; upgrade the runtime before reading or writing`)
        found = f
        break
      }
    }
    return { state: { ...emptyState(), ...(found ? found.state : {}) }, version: vs[0], topText, id: found ? found.id || null : null }
  }
  throw new Error('orca-goals state kept changing while reading')
}

export function readState(home, env = process.env) {
  return readVersioned(home, env).state
}

// Write text to a new temp file in the state folder. The temp file is removed
// if the write fails.
export function writeTemp(dir, text, write = writeSync) {
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o644)
  try {
    write(fd, text)
  } catch (err) {
    closeSync(fd)
    try {
      unlinkSync(tmp)
    } catch {}
    throw err
  }
  closeSync(fd)
  return tmp
}

// Try to commit body as version v on top of base (the number read and its
// exact text). True if this call created v.
function commit(home, v, base, body, env) {
  // Serialize first, so a bad state never leaves a temp file behind.
  const text = JSON.stringify(body, null, 2) + '\n'
  // The folder goes through the guard. File names are built from a number,
  // and version files are only ever created (link) or replaced whole
  // (rename), never written through, so they are not resolved one by one.
  const dir = ensureDirIn(home, DIR, env)
  const rel = `${DIR}/${fileName(v)}`
  const identity = parentIdentity(home, rel, env)
  const tmp = writeTemp(dir, text)
  try {
    // Commit only to a number nobody has used. If any version or tombstone
    // at or above v exists, someone moved on (or v was used and freed): retry
    // from the current state. This also covers a writer that read an empty
    // folder (base 0). A number is freed only when at least KEEP newer intact
    // versions sit above it, so "nothing at or above v" means v is new, and no
    // number above v can appear before v itself exists.
    if (versions(home, env)[0] >= v) return false
    if (base.version > 0 && readText(home, base.version, env) !== base.topText) return false
    if (parentIdentity(home, rel, env) !== identity) throw new Error('mind/state changed during the write')
    // A failed link() created nothing, so retrying a transient failure can
    // never commit twice.
    retryTransient(() => fsOps.link(tmp, join(dir, fileName(v))))
    return true
  } catch (err) {
    if (err.code === 'EEXIST') return false
    // Still held by another process after the retries: nothing was
    // committed, so start over from a fresh read.
    if (TRANSIENT.has(err.code) && HOST.platform === 'win32') return false
    if (NO_HARD_LINKS.has(err.code)) throw new Error(`mind/state needs a file system with hard links (NTFS or APFS); link() failed with ${err.code}`)
    throw err
  } finally {
    try {
      unlinkSync(tmp)
    } catch {}
  }
}

function mtimeAge(path) {
  try {
    return Date.now() - lstatSync(path).mtimeMs
  } catch {
    return -1
  }
}

// Tombstone old versions, delete old tombstones, clean abandoned temp files.
function prune(home, newest, env) {
  const dir = stateDir(home, env)
  const age = ages(env)
  const up = versions(home, env).sort((a, b) => a - b)

  // 1. Tombstone everything up to the highest version that is KEEP below the
  //    newest and old enough. All lower numbers go too, lowest first.
  let cutoff = 0
  for (const v of up) if (v <= newest - KEEP && mtimeAge(join(dir, fileName(v))) >= age.prune) cutoff = v
  for (const v of up) {
    if (v > cutoff) break
    const text = readForPrune(home, v, env)
    if (text === undefined) break
    if (text === null || text === '') continue
    const tmp = writeTemp(dir, '')
    try {
      renameSync(tmp, join(dir, fileName(v)))
    } catch {
      try {
        unlinkSync(tmp)
      } catch {}
    }
  }

  // 2. Delete tombstones, lowest first, stopping at the first number that is
  //    still a real version or a tombstone younger than the tombstone age.
  for (const v of versions(home, env).sort((a, b) => a - b)) {
    const text = readForPrune(home, v, env)
    if (text === undefined) break
    if (text === null) continue
    if (text !== '' || mtimeAge(join(dir, fileName(v))) < age.tombstone) break
    try {
      unlinkSync(join(dir, fileName(v)))
    } catch {}
  }

  // 3. Temp files left by a crashed writer.
  for (const n of listDir(home, env)) {
    if (TMP_FILE.test(n) && mtimeAge(join(dir, n)) >= age.tmp) {
      try {
        unlinkSync(join(dir, n))
      } catch {}
    }
  }
}

// fn gets a copy of the current state and returns the next one. It runs again
// only when this writer lost the race (nothing was committed), so a committed
// change is never applied twice. hooks.beforeCommit runs between the read and
// the commit, hooks.afterCommit right after a successful commit (tests use them
// to force interleavings).
export function updateState(home, fn, env = process.env, hooks = {}) {
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const base = readVersioned(home, env)
    const next = fn(structuredClone(base.state)) || base.state
    if (hooks.beforeCommit) hooks.beforeCommit(attempt)
    const id = randomBytes(8).toString('hex')
    if (!commit(home, base.version + 1, base, { id, baseId: base.id, state: next }, env)) continue
    if (hooks.afterCommit) hooks.afterCommit(attempt)
    // The commit is final. Pruning is upkeep: an error there must never make
    // the caller think the update failed and apply it again.
    try {
      prune(home, base.version + 1, env)
    } catch {}
    return next
  }
  throw new Error('orca-goals state update kept losing the race')
}

export function writeState(home, state, env = process.env) {
  return updateState(home, () => state, env)
}
