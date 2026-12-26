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
import { closeSync, constants, lstatSync, openSync, readdirSync, renameSync, unlinkSync, utimesSync, writeSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { ensureDirIn, parentIdentity, readJson, writeInHome } from './files.mjs'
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
const KEEP = 3
const MAX_TRIES = 200
const HOUR = 3600000
const VERSION_FILE = /^(\d{12})\.json$/
const TMP_FILE = /^\.tmp-/
const NOFOLLOW = constants.O_NOFOLLOW || 0
// Committed tombstones cannot be refilled by any writer. Avoid rereading that
// immutable prefix on every receipt update; a replaced directory resets it.
const prunedThrough = new Map()

const fileName = (v) => `${String(v).padStart(12, '0')}.json`

function ages(env) {
  const num = (k, d) => (env[k] !== undefined ? Number(env[k]) : d)
  return {
    prune: num('ORCA_GOALS_STATE_PRUNE_AGE_MS', 0),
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
// With hydrate false the coverage ledger is left unread (coverageRef stays),
// for callers that only need top-level fields. With current true only the
// newest version counts: if it is unreadable this throws instead of falling
// back to an older version.
export function readVersioned(home, env = process.env, { hydrate = true, current = false } = {}) {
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
        if (f.state.version !== undefined && ![1, 2, 3].includes(f.state.version)) throw new Error(`unsupported orca-goals state schema ${f.state.version}; upgrade the runtime before reading or writing`)
        found = f
        break
      }
      if (current) break
    }
    if (current && !found) throw new Error('the newest orca-goals state version is unreadable')
    const loaded = { ...emptyState(), ...(found ? found.state : {}) }
    loaded.version = 1
    let hydrated = null
    if (loaded.coverageRef && hydrate) {
      try {
        hydrated = loadCoverage(home, loaded.coverageRef, env)
      } catch (err) {
        // A reader that listed an older top can find its parts already
        // collected after newer writers moved on. Read the new top instead.
        // A writer that committed after a collector's last check rewrites its
        // parts right after its link, so a short retry also covers that.
        if (err.code === 'COVERAGE_GONE' && (versions(home, env)[0] !== vs[0] || attempt < 3)) continue
        throw err
      }
      loaded.coverage = hydrated.coverage
      delete loaded.coverageRef
    }
    return { state: loaded, version: vs[0], topText, id: found ? found.id || null : null, coverageParts: hydrated?.parts || null, coverageEntries: hydrated?.entries || null, coverageRoot: found?.state.coverageRef }
  }
  throw new Error('orca-goals state kept changing while reading')
}

const gone = message => Object.assign(new Error(message), { code: 'COVERAGE_GONE' })
const sha = text => createHash('sha256').update(text).digest('hex')
const partRel = ref => `mind/coverage/state/${ref}.json`
const isRef = ref => typeof ref === 'string' && /^[a-f0-9]{64}$/.test(ref)

// The collector moves a candidate part aside under this name before it
// decides; readers and writers still find it there.
const quarantineRel = ref => `mind/coverage/state/.gc-${ref}.json`
const ABSENT = Object.freeze({ absent: true })
function readStored(home, ref, env) {
  const value = readJson(resolveWritable(home, partRel(ref), env), ABSENT)
  return value !== ABSENT ? value : readJson(resolveWritable(home, quarantineRel(ref), env), ABSENT)
}

// One coverage part, checked against its content address. A missing part
// raises COVERAGE_GONE, so a reader on an older top retries from the new one.
function readPart(home, ref, env) {
  if (!isRef(ref)) throw new Error('invalid coverage part reference')
  const value = readStored(home, ref, env)
  if (value === ABSENT) throw gone('coverage part missing or corrupt')
  if (sha(JSON.stringify(value)) !== ref) throw new Error('coverage part missing or corrupt')
  return value
}

// Coverage from its manifest. Format 1 and 2 keep one part per key. Format 3
// also splits the large per-job and per-batch maps into one part per entry,
// in order, so a receipt for one job rewrites only that job's part.
function loadCoverage(home, root, env) {
  if (!isRef(root)) throw new Error('invalid coverage reference')
  const manifest = readStored(home, root, env)
  if (manifest === ABSENT || !manifest) throw gone('coverage snapshot missing or corrupt')
  if (sha(JSON.stringify(manifest)) !== root) throw new Error('coverage snapshot missing or corrupt')
  if (![1, 2, 3].includes(manifest.format) || !manifest.parts) return { coverage: manifest, parts: null, entries: null }
  const coverage = {}
  const wrapped = manifest.format >= 2
  for (const [key, ref] of Object.entries(manifest.parts)) {
    const value = readPart(home, ref, env)
    if (wrapped && (!value || !Object.hasOwn(value, 'value'))) throw new Error('invalid coverage part')
    coverage[key] = wrapped ? value.value : value
  }
  const entries = {}
  if (manifest.format === 3) {
    for (const [key, list] of Object.entries(manifest.entries || {})) {
      if (!Array.isArray(list)) throw new Error('invalid coverage part')
      coverage[key] = {}
      entries[key] = {}
      for (const pair of list) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string') throw new Error('invalid coverage part')
        const value = readPart(home, pair[1], env)
        if (!value || !Object.hasOwn(value, 'value')) throw new Error('invalid coverage part')
        coverage[key][pair[0]] = value.value
        entries[key][pair[0]] = pair[1]
      }
    }
  }
  return { coverage, parts: manifest.format >= 2 ? manifest.parts : null, entries: manifest.format === 3 ? entries : null }
}

// Every part a manifest names, the manifest included.
// False when the manifest cannot be read, so its children are unknown.
function manifestRefs(home, root, env, into) {
  into.add(root)
  const manifest = readStored(home, root, env)
  if (![1, 2, 3].includes(manifest?.format)) return false
  for (const part of Object.values(manifest.parts || {})) into.add(part)
  for (const list of Object.values(manifest.entries || {})) if (Array.isArray(list)) for (const pair of list) if (Array.isArray(pair)) into.add(pair[1])
  return true
}

export function readState(home, env = process.env) {
  return readVersioned(home, env).state
}

// Top-level state fields without loading the coverage ledger: cheap enough
// for a check that runs every minute. Never write this state back.
export function readStateFields(home, env = process.env) {
  return readVersioned(home, env, { hydrate: false }).state
}

// The same, from the newest version only (throws when it is unreadable): for
// checks that must not trust an older version, such as Knowledge links to
// memory claims and people, where an older version may predate an exclusion.
export function readCurrentStateFields(home, env = process.env) {
  return readVersioned(home, env, { hydrate: false, current: true }).state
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

// Coverage maps whose entries change one at a time (one job's offsets, one
// batch). Format 3 stores each entry as its own part.
const SPLIT = new Set(['jobs', 'batches'])
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Try to commit body as version v on top of base (the number read and its
// exact text). True if this call created v. published maps part JSON to the
// ref this update already wrote, so a writer that loses a race and retries
// reuses its own fresh parts instead of writing them again.
function commit(home, v, base, body, env, published = new Map(), hooks = {}) {
  // A writer that already lost writes nothing: someone moved on.
  if (versions(home, env)[0] >= v) return false
  // Serialize first, so a bad state never leaves a temp file behind.
  const own = []
  const reused = []
  if (body.state.coverage) {
    // Announce this writer before its first part, so a collector holds off
    // until it has committed or gone.
    if (hooks.mark) hooks.mark()
    const publish = (value, wrap = true) => {
      const key = wrap ? JSON.stringify(value) : null
      let part = key !== null ? published.get(key) : null
      if (!part) {
        const json = JSON.stringify(wrap ? { nonce: randomBytes(16).toString('hex'), value } : value)
        part = { ref: sha(json), json }
        writeInHome(home, partRel(part.ref), json, env)
        if (key !== null) published.set(key, part)
      }
      own.push(part)
      return part.ref
    }
    // Reuse only a part protected by this CAS base. Reusing an old orphan
    // would race GC between its age check and this writer's commit. Changed
    // parts get a nonce, so they can never alias an orphan being collected.
    const same = (a, b) => b !== undefined && JSON.stringify(a) === JSON.stringify(b)
    const parts = {}
    const entries = {}
    for (const [key, value] of Object.entries(body.state.coverage)) if (value !== undefined) {
      const before = base.state.coverage?.[key]
      if (SPLIT.has(key) && plainObject(value)) {
        entries[key] = Object.entries(value).filter(([, item]) => item !== undefined).map(([id, item]) => {
          const ref = base.coverageEntries?.[key]?.[id]
          if (ref && plainObject(before) && same(item, before[id])) { reused.push(ref); return [id, ref] }
          return [id, publish(item)]
        })
      } else if (base.coverageParts?.[key] && same(value, before)) {
        reused.push(base.coverageParts[key])
        parts[key] = base.coverageParts[key]
      } else {
        parts[key] = publish(value)
      }
    }
    const ref = publish({ format: 3, parts, entries }, false)
    const { coverage, ...rest } = body.state
    body = { ...body, state: { ...rest, version: 3, coverageRef: ref } }
  }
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
    // Parts reused from this update's earlier tries, or a writer stalled past
    // the GC grace, may have been collected: rewrite them (same bytes, same
    // address) and touch every part the new version names, just before the
    // commit. updateState does it again right after the commit.
    freshen(home, own, reused, env)
    if (hooks.beforeLink) hooks.beforeLink()
    // A failed link() created nothing, so retrying a transient failure can
    // never commit twice.
    retryTransient(() => fsOps.link(tmp, join(dir, fileName(v))))
    return { own, reused }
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

// Make every part a version names present and fresh. This writer's own parts
// are rewritten when gone (content addressing makes that byte-identical);
// a part reused from the base that the collector moved aside is moved back.
// Touching keeps a fresh mtime on all of them, so a collector's later age
// check skips them.
function freshen(home, own, reused, env) {
  const now = new Date()
  for (const { ref, json } of own) {
    const path = resolveWritable(home, partRel(ref), env)
    try { utimesSync(path, now, now) } catch { writeInHome(home, partRel(ref), json, env) }
  }
  for (const ref of reused) {
    const path = resolveWritable(home, partRel(ref), env)
    try { utimesSync(path, now, now) } catch {
      try { renameSync(resolveWritable(home, quarantineRel(ref), env), path) } catch {}
    }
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
  const identity = parentIdentity(home, `${DIR}/${fileName(newest)}`, env)
  const cached = prunedThrough.get(dir)
  let through = cached?.identity === identity && cached.through < newest ? cached.through : 0
  const age = ages(env)
  const up = versions(home, env).sort((a, b) => a - b)

  // 1. Tombstone everything up to the highest version that is KEEP below the
  //    newest and old enough. All lower numbers go too, lowest first.
  let cutoff = 0
  for (const v of up) if (v <= newest - KEEP && mtimeAge(join(dir, fileName(v))) >= age.prune) cutoff = v
  for (const v of up) {
    if (v > cutoff) break
    if (v <= through) continue
    const text = readForPrune(home, v, env)
    if (text === undefined) break
    if (text === null || text === '') { through = v; continue }
    const tmp = writeTemp(dir, '')
    try {
      renameSync(tmp, join(dir, fileName(v)))
      through = v
    } catch {
      try {
        unlinkSync(tmp)
      } catch {}
      break
    }
  }
  prunedThrough.set(dir, { identity, through })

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

  // Unreferenced coverage parts, at most once a minute per process.
  collectCoverageParts(home, env)

  // 3. Temp files left by a crashed writer.
  for (const n of listDir(home, env)) {
    if (TMP_FILE.test(n) && mtimeAge(join(dir, n)) >= age.tmp) {
      try {
        unlinkSync(join(dir, n))
      } catch {}
    }
  }
}

// Immutable coverage parts are shared by unchanged state versions; a part no
// intact version names is garbage once it is older than the writer grace,
// which protects a writer between publishing a part and its CAS commit (and
// such a writer also rewrites any of its parts that went missing). Runs after
// a commit (throttled) and from maintenance, so an idle bot is collected too.
// A reader that held an older manifest retries from the newer top.
const GC_EVERY_MS = 60000
const lastCollected = new Map()
export function collectCoverageParts(home, env = process.env, { force = false, now = Date.now(), hooks = {} } = {}) {
  let sideDir
  try { sideDir = resolveWritable(home, 'mind/coverage/state', env) } catch { return 0 }
  if (!force && now - (lastCollected.get(sideDir) ?? -Infinity) < GC_EVERY_MS) return 0
  lastCollected.set(sideDir, now)
  const grace = env.ORCA_GOALS_COVERAGE_GRACE_MS !== undefined ? Number(env.ORCA_GOALS_COVERAGE_GRACE_MS) : 10 * 60000
  let files
  try { files = readdirSync(sideDir) } catch { return 0 }
  // A writer in flight may link a head naming any part: collect nothing.
  if (writersActive(home, sideDir, env, now)) return 0
  const before = liveRefs(home, env)
  if (!before) return 0
  // 1. Move aside every aged part no committed head names. Parts left aside
  //    by an interrupted pass are decided again below.
  const aside = new Set()
  for (const file of files) {
    const left = /^\.gc-([a-f0-9]{64})\.json$/.exec(file)
    if (left) { aside.add(left[1]); continue }
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
    const ref = file.slice(0, -5)
    if (before.has(ref) || mtimeAge(join(sideDir, file)) < grace) continue
    try { renameSync(resolveWritable(home, partRel(ref), env), resolveWritable(home, quarantineRel(ref), env)); aside.add(ref) } catch {}
  }
  if (hooks.afterAside) hooks.afterAside()
  // 2. Decide by reachability from the heads as they are now, after the move.
  //    A writer that committed meanwhile names its parts in a head read here,
  //    or, if it commits later still, rewrites or moves them back itself.
  const after = liveRefs(home, env)
  // A writer that started during the pass may reuse what was set aside.
  const keep = !after || writersActive(home, sideDir, env, now)
  let removed = 0
  for (const ref of aside) {
    // One file that cannot go now (held open, already gone) never ends the pass.
    try {
      const held = resolveWritable(home, quarantineRel(ref), env)
      if (keep || after.has(ref)) {
        try { lstatSync(resolveWritable(home, partRel(ref), env)); unlinkSync(held) } catch { renameSync(held, resolveWritable(home, partRel(ref), env)) }
      } else {
        unlinkSync(held)
        removed++
      }
    } catch {}
  }
  return removed
}

// Every part any committed head names: the intact versions and the newest
// readable state. null when any of it cannot be read right now (a version
// or a manifest unreadable or unparsable), so the collector keeps every part
// instead of guessing that nothing names it.
function liveRefs(home, env) {
  const refs = new Set()
  try {
    for (const v of versions(home, env)) {
      const text = readForPrune(home, v, env)
      if (text === undefined) return null
      if (text === null || text === '') continue
      const head = parse(text)
      if (!head) return null
      const root = head.state.coverageRef
      if (root && !manifestRefs(home, root, env, refs)) return null
    }
    const latest = readVersioned(home, env)
    if (latest.coverageRoot && !manifestRefs(home, latest.coverageRoot, env, refs)) return null
  } catch {
    return null
  }
  return refs
}

// Writers in flight announce themselves with an empty marker file next to
// the parts, named for the host, the process and a nonce. A marker counts
// while its process lives: in this process while its update runs, on this
// host while the process id exists (or cannot be checked), and from another
// host for a day. A marker whose writer is gone is removed. When unsure, the
// writer counts, so the collector keeps every part.
const WRITER_FILE = /^\.writer-([a-f0-9]{12})-(\d+)-[a-f0-9]+$/
const FOREIGN_WRITER_MS = 86400000
const HOST_ID = createHash('sha256').update(hostname()).digest('hex').slice(0, 12)
const ownWriters = new Set()
function coverageDirExists(home, env) {
  try { lstatSync(resolveWritable(home, 'mind/coverage/state', env)); return true } catch { return false }
}
function markWriter(home, env) {
  const name = `.writer-${HOST_ID}-${process.pid}-${randomBytes(6).toString('hex')}`
  ownWriters.add(name)
  try { writeInHome(home, `mind/coverage/state/${name}`, '', env) } catch {}
  return name
}
function unmarkWriter(home, name, env) {
  if (!name) return
  try { unlinkSync(resolveWritable(home, `mind/coverage/state/${name}`, env)) } catch {}
  ownWriters.delete(name)
}
function writersActive(home, sideDir, env, now) {
  let files
  try { files = readdirSync(sideDir) } catch { return true }
  let active = false
  for (const file of files) {
    const m = WRITER_FILE.exec(file)
    if (!m) continue
    const pid = Number(m[2])
    let alive
    if (m[1] !== HOST_ID) {
      const age = mtimeAge(join(sideDir, file))
      alive = age < 0 || age < FOREIGN_WRITER_MS
    } else if (pid === process.pid) {
      alive = ownWriters.has(file)
    } else {
      try { process.kill(pid, 0); alive = true } catch (err) { alive = err.code !== 'ESRCH' }
    }
    if (alive) active = true
    else try { unlinkSync(join(sideDir, file)) } catch {}
  }
  return active
}

// fn gets a copy of the current state and returns the next one. It runs again
// only when this writer lost the race (nothing was committed), so a committed
// change is never applied twice. hooks.beforeCommit runs between the read and
// the commit, hooks.afterCommit right after a successful commit (tests use them
// to force interleavings).
//
// An update that changes nothing commits nothing: the state read is already
// current, so no version or coverage part is written for it.
export function updateState(home, fn, env = process.env, hooks = {}) {
  const published = new Map()
  // A writer marks itself before it reads the base whose parts it may reuse,
  // and unmarks once its commit is final and its parts restored.
  let mark = null
  const markOnce = () => { if (!mark) mark = markWriter(home, env) }
  if (coverageDirExists(home, env)) markOnce()
  try {
    for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
      const base = readVersioned(home, env)
      const next = fn(structuredClone(base.state)) || base.state
      if (base.version > 0 && base.topText && JSON.stringify(next) === JSON.stringify(base.state)) return next
      if (hooks.beforeCommit) hooks.beforeCommit(attempt)
      const id = randomBytes(8).toString('hex')
      const committed = commit(home, base.version + 1, base, { id, baseId: base.id, state: next }, env, published, { mark: markOnce, beforeLink: hooks.beforeLink && (() => hooks.beforeLink(attempt)) })
      if (!committed) continue
      // The commit is final from here on: nothing below may report it failed
      // or run fn again. Restore any part a collector took meanwhile.
      try {
        if (committed !== true) freshen(home, committed.own, committed.reused, env)
      } catch {}
      unmarkWriter(home, mark, env)
      mark = null
      if (hooks.afterCommit) hooks.afterCommit(attempt)
      // The commit is final. Pruning is upkeep: an error there must never make
      // the caller think the update failed and apply it again.
      try {
        prune(home, base.version + 1, env)
      } catch {}
      return next
    }
    throw new Error('orca-goals state update kept losing the race')
  } finally {
    unmarkWriter(home, mark, env)
  }
}

export function writeState(home, state, env = process.env) {
  return updateState(home, () => state, env)
}
