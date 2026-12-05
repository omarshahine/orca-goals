// Guarded bot-home IO. Replacements publish a new file; appends and input moves
// also verify the opened file or the exact two-name hard-link pair.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { GuardError, resolveWritable } from './guard.mjs'
import { HOST, fsOps, retryTransient } from './platform.mjs'

let counter = 0
const NOFOLLOW = constants.O_NOFOLLOW || 0

// Write text to path atomically: exclusive temp file in the same folder, then rename.
// beforeRename runs last, right before the rename, and may throw to abort.
export function atomicWriteAbs(path, text, beforeRename = null) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${counter++}`
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o644)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
  try {
    // Windows refuses a rename over a file another process holds open
    // without share-delete (a scanner, the indexer) for a moment: retry. The
    // guard and parent check run before every attempt, not only the first,
    // so a folder swapped during a backoff fails the write (fail closed).
    retryTransient(() => {
      if (beforeRename) beforeRename()
      fsOps.rename(tmp, path)
    })
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw err
  }
  return path
}

// Make every folder of rel inside the bot home, one level at a time, refusing
// links. Returns the absolute folder path.
// rel uses '/' (and on Windows may also use '\\'); every level is checked.
export function splitRel(rel, platform = HOST.platform) {
  return rel.split(platform === 'win32' ? /[\\/]/ : '/').filter(Boolean)
}

export function ensureDirIn(home, rel, env = process.env) {
  const parts = splitRel(rel)
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join('/')
    const abs = resolveWritable(home, sub, env)
    if (!existsSync(abs)) {
      try {
        mkdirSync(abs)
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
    }
    const st = lstatSync(abs)
    if (st.isSymbolicLink() || !st.isDirectory()) throw new GuardError(`not a folder: ${sub}`)
  }
  return parts.length ? resolveWritable(home, parts.join('/'), env) : home
}

// Threat model: the guard stops orca-goals (and a bot steering its tools) from
// writing outside the allowed folders or through links. It does not defend
// against another process that can already write inside the bot home and races
// a folder swap between the check and the write; such a process could edit
// MEMORY.md directly anyway. As cheap hardening, the parent folder is
// re-checked (same inode, still a real folder, path still allowed) right
// before the rename, which shrinks that window to a few instructions.
//
// The identity is device, inode and birth time, read as bigints: on Windows
// the inode is NTFS's 64-bit file id, which a plain number can round, and on
// a file system with no file ids (ino 0) the birth time still tells a swapped
// folder apart.
export function folderIdentity(st) {
  return `${st.dev}:${st.ino}:${st.birthtimeNs ?? ''}`
}

export function parentIdentity(home, rel, env) {
  const dir = dirname(rel)
  const abs = dir && dir !== '.' ? resolveWritable(home, dir, env) : home
  const st = lstatSync(abs, { bigint: true })
  if (st.isSymbolicLink() || !st.isDirectory()) throw new GuardError(`not a folder: ${dir}`)
  return folderIdentity(st)
}

export function recheckParent(home, rel, env, identity) {
  return () => {
    resolveWritable(home, rel, env)
    if (parentIdentity(home, rel, env) !== identity) throw new GuardError(`folder changed during the write: ${dirname(rel)}`)
  }
}

// Guarded write inside a bot home. rel is relative to home.
export function writeInHome(home, rel, text, env = process.env) {
  const dir = dirname(rel)
  if (dir && dir !== '.') ensureDirIn(home, dir, env)
  const path = resolveWritable(home, rel, env)
  const identity = parentIdentity(home, rel, env)
  return atomicWriteAbs(path, text, recheckParent(home, rel, env, identity))
}

// Read a file without following a final symlink.
function readNoFollow(path) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW)
  } catch (err) {
    if (err.code === 'ENOENT') return ''
    throw err
  }
  try {
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(size)
    let off = 0
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off)
      if (n <= 0) break
      off += n
    }
    return buf.subarray(0, off).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

// Guarded append for small logs: read, add, keep the tail, replace atomically.
export function appendInHome(home, rel, text, { maxBytes = 256 * 1024, env = process.env } = {}) {
  const dir = dirname(rel)
  if (dir && dir !== '.') ensureDirIn(home, dir, env)
  const path = resolveWritable(home, rel, env)
  const identity = parentIdentity(home, rel, env)
  let body = readNoFollow(path) + text
  if (body.length > maxBytes) body = body.slice(body.length - maxBytes)
  return atomicWriteAbs(path, body, recheckParent(home, rel, env, identity))
}

// Exclusive create inside the bot home: true if this call made the file, false
// if it already existed. Used as a cross-process reservation.
export function createExclusiveInHome(home, rel, text = '', env = process.env) {
  const dir = dirname(rel)
  if (dir && dir !== '.') ensureDirIn(home, dir, env)
  const path = resolveWritable(home, rel, env)
  const identity = parentIdentity(home, rel, env)
  let fd
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o644)
  } catch (err) {
    if (err.code === 'EEXIST') return false
    throw err
  }
  try {
    recheckParent(home, rel, env, identity)()
  } catch (err) {
    closeSync(fd)
    try {
      unlinkSync(path)
    } catch {}
    throw err
  }
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
  return true
}

// Publish a fully written file only if its destination is absent. A crash
// cannot leave a partial owner document that a resumed setup would overwrite.
export function createAtomicExclusiveInHome(home, rel, text, env = process.env) {
  ensureDirIn(home, dirname(rel), env)
  const path = resolveWritable(home, rel, env)
  const identity = parentIdentity(home, rel, env)
  const staging = writeInHome(home, `${rel}.staging-${process.pid}-${counter++}`, text, env)
  try {
    retryTransient(() => {
      recheckParent(home, rel, env, identity)()
      fsOps.link(staging, path)
    })
    return true
  } catch (err) {
    if (err.code === 'EEXIST') return false
    throw err
  } finally {
    unlinkSync(staging)
  }
}

// Publish the pending inode without replacing an existing processed receipt.
// A crash between link and unlink is recovered only for this exact two-name pair.
export function moveExclusiveInHome(home, from, to, env = process.env) {
  ensureDirIn(home, dirname(to), env)
  const fromDir = resolveWritable(home, dirname(from), env)
  const toDir = resolveWritable(home, dirname(to), env)
  const fromPath = join(fromDir, from.split('/').at(-1))
  const toPath = join(toDir, to.split('/').at(-1))
  if (fromPath === toPath) return 'processed'
  const fromIdentity = parentIdentity(home, from, env)
  const toIdentity = parentIdentity(home, to, env)
  const stat = path => { try { return lstatSync(path, { bigint: true }) } catch (err) { if (err.code === 'ENOENT') return null; throw err } }
  let a = stat(fromPath)
  let b = stat(toPath)
  const paired = a && b && a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.nlink === 2n && b.nlink === 2n
  if (!paired) { resolveWritable(home, from, env); resolveWritable(home, to, env) }
  if (!a) return b ? 'processed' : 'missing'
  if (!b) {
    try { retryTransient(() => { recheckParent(home, from, env, fromIdentity)(); recheckParent(home, to, env, toIdentity)(); fsOps.link(fromPath, toPath) }) }
    catch (err) { if (err.code !== 'EEXIST' && err.code !== 'ENOENT') throw err }
    b = stat(toPath)
    if (!b) return 'missing'
  }
  // Do not run the ordinary single-link guard on our known linked pair.
  resolveWritable(home, dirname(from), env)
  resolveWritable(home, dirname(to), env)
  if (parentIdentity(home, from, env) !== fromIdentity || parentIdentity(home, to, env) !== toIdentity) throw new GuardError('input folder changed during move')
  a = stat(fromPath)
  b = stat(toPath)
  if (!b || !b.isFile() || b.isSymbolicLink()) throw new GuardError('processed input is not a regular file')
  if (a) {
    const same = a.dev === b.dev && a.ino === b.ino && a.nlink === 2n && b.nlink === 2n
    if (!a.isFile() || a.isSymbolicLink() || (!same && (a.nlink !== 1n || b.nlink !== 1n))) throw new GuardError('unexpected input hard link')
    try { unlinkSync(fromPath) } catch (err) { if (err.code !== 'ENOENT') throw err }
  }
  return 'processed'
}

// One append syscall preserves concurrent owner edits; a per-run claim owns retries.
export function appendAtomicInHome(home, rel, text, env = process.env, { create = true } = {}) {
  if (create) ensureDirIn(home, dirname(rel), env)
  const path = resolveWritable(home, rel, env)
  const identity = parentIdentity(home, rel, env)
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | NOFOLLOW | (create ? constants.O_CREAT : 0), 0o644)
  try {
    recheckParent(home, rel, env, identity)()
    const stat = fstatSync(fd, { bigint: true })
    const current = lstatSync(path, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== current.dev || stat.ino !== current.ino) throw new GuardError('append target is not a private regular file')
    if (writeSync(fd, text) !== Buffer.byteLength(text)) throw new Error('incomplete note append')
  } finally { closeSync(fd) }
}

// Remove a guarded path inside the bot home (a file or a folder tree of our own).
export function removeInHome(home, rel, env = process.env) {
  const path = resolveWritable(home, rel, env)
  if (!existsSync(path)) return false
  // maxRetries covers Windows' EBUSY/EPERM while a file is briefly held.
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  return true
}

export function readText(path, fallback = null) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return fallback
  }
}

export function readJson(path, fallback = null) {
  const t = readText(path)
  if (t == null) return fallback
  try {
    return JSON.parse(t)
  } catch {
    return fallback
  }
}

// The bot's agent as Orca recorded it in bot.json (claude, codex, copilot...),
// or null.
export function botAgentOf(home) {
  const b = readJson(join(home, 'bot.json'), null)
  return b && typeof b.agent === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(b.agent) ? b.agent : null
}

export function exists(path) {
  return existsSync(path)
}

// A YAML scalar that is always safe: JSON strings are valid YAML.
export function yamlScalar(v) {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'boolean' || typeof v === 'number') return String(v)
  return JSON.stringify(String(v))
}

// Flat or one-level-nested object to YAML.
export function toYaml(obj) {
  const lines = []
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      lines.push(`${k}:`)
      for (const [k2, v2] of Object.entries(v)) lines.push(`  ${k2}: ${yamlScalar(v2)}`)
    } else {
      lines.push(`${k}: ${yamlScalar(v)}`)
    }
  }
  return lines.join('\n') + '\n'
}

