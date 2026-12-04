// The allowed-path guard (R1, R2, R3, R29). Every bot-home write goes through
// resolveWritable, and files.mjs only ever writes by temp file plus rename, so a
// write never lands in an existing inode.
import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { ALLOWED_ROOTS, FORBIDDEN } from './paths.mjs'

export class GuardError extends Error {
  constructor(message) {
    super(message)
    this.name = 'GuardError'
  }
}

function lstatOrNull(p) {
  try {
    return lstatSync(p)
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
}

// Names Windows maps to devices in any folder, with or without an extension.
const WIN_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i

// The lexical half of the guard: no disk access, so it runs with path.win32
// on any machine. Returns { target, parts } or throws GuardError.
// - rel must be relative: no leading slash or backslash, no drive letter
//   ("C:\x", and the drive-relative "C:x" that path.win32 does not call
//   absolute), no UNC or \\?\ prefix.
// - it must stay inside the home after resolving "..", compared by path.relative.
// - On Windows a ':' (an NTFS stream, "x.md:hidden"), a device name (CON,
//   NUL...), and a part ending in a dot or space (Windows strips those, so
//   "MEMORY.md." would open MEMORY.md) are refused. ':' is refused everywhere,
//   since no orca-goals path has one.
// - The first part must be an allowed root and never a forbidden one,
//   compared case-insensitively (NTFS and APFS fold case).
export function checkRel(rel, realHome, p = path) {
  if (typeof rel !== 'string' || rel.length === 0) throw new GuardError('empty path')
  if (rel.includes('\0')) throw new GuardError('bad path')
  const win = p === path.win32 || p.sep === '\\'
  if (p.isAbsolute(rel) || /^[\\/]/.test(rel) || (win && /^[A-Za-z]:/.test(rel))) throw new GuardError(`absolute path refused: ${rel}`)
  if (rel.includes(':')) throw new GuardError(`bad path: ${rel}`)
  const target = p.resolve(realHome, rel)
  const r = p.relative(realHome, target)
  if (r === '' || r === '..' || r.startsWith(`..${p.sep}`) || p.isAbsolute(r)) throw new GuardError(`outside the bot home: ${rel}`)
  const parts = r.split(p.sep)
  if (win) {
    for (const part of parts) {
      if (WIN_DEVICE.test(part)) throw new GuardError(`a Windows device name is not a file: ${rel}`)
      if (/[. ]$/.test(part)) throw new GuardError(`bad path: ${rel}`)
    }
  }
  const first = parts[0]
  if (FORBIDDEN.some((f) => f.toLowerCase() === first.toLowerCase())) throw new GuardError(`orca-goals never writes ${first}`)
  if (!ALLOWED_ROOTS.includes(first)) throw new GuardError(`not an orca-goals path: ${rel}`)
  if (first === 'USER.md' && parts.length !== 1) throw new GuardError(`bad path: ${rel}`)
  return { target, parts }
}

// Returns the absolute path to write, or throws GuardError.
// rel is a path relative to the bot home, such as "dreams/alignment/latest.md".
// Every part of the path is checked with lstat: a symlink anywhere (dangling or
// not, and on Windows a junction, which Node reports as a symlink) is refused,
// every parent must be a real folder, and an existing file with more than one
// hard link is refused.
export function resolveWritable(home, rel, env = process.env) {
  const realHome = realpathSync(home)
  const { target, parts } = checkRel(rel, realHome)
  let cur = realHome
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i])
    const st = lstatOrNull(cur)
    if (!st) break
    if (st.isSymbolicLink()) throw new GuardError(`refusing a symlink: ${path.relative(realHome, cur)}`)
    const last = i === parts.length - 1
    if (!last && !st.isDirectory()) throw new GuardError(`not a folder: ${path.relative(realHome, cur)}`)
    if (last && !st.isDirectory() && !st.isFile()) throw new GuardError(`not a regular file: ${rel}`)
    if (last && st.isFile() && st.nlink > 1) throw new GuardError(`refusing a file with other hard links: ${rel}`)
  }
  return target
}
