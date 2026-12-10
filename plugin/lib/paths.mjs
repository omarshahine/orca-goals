// Paths for one bot home and for the shared orca-goals folder.
// Every path here is absolute. Only botHome reads the disk (bot.json files).
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'
import { botFolder, checkBotName, plainBotFolder, sameBotName } from './bot-names.mjs'

export const PLUGIN_ID = 'goals'
export const MCP_NAME = 'orca-goals'
export const JOB_PREFIX = 'orca-goals:'

// Folders and files orca-goals may write inside a bot home (R1).
export const ALLOWED_ROOTS = ['USER.md', 'dreams', 'goals', 'cron.d', 'proposals', 'mind']

// Files Orca or the owner own. orca-goals never writes them (R2, R3).
export const FORBIDDEN = ['AGENTS.md', 'CLAUDE.md', 'bot.json', 'SOUL.md', 'MEMORY.md', 'skills', 'memory', '.claude', '.agents', '.orca']

export function botsRoot(env = process.env) {
  return env.ORCA_GOALS_BOTS_ROOT ? resolve(env.ORCA_GOALS_BOTS_ROOT) : join(homedir(), '.orca', 'bots')
}

// Shared folder for USER-CORE.md (R29). Only the owner edits USER-CORE.md.
export function sharedRoot(env = process.env) {
  return env.ORCA_GOALS_SHARED_ROOT ? resolve(env.ORCA_GOALS_SHARED_ROOT) : join(homedir(), '.orca-goals')
}

export function userCorePath(env = process.env) {
  return join(sharedRoot(env), 'USER-CORE.md')
}

// The bot ID in a home's bot.json, or null.
export function botIdIn(home) {
  try {
    const id = JSON.parse(readFileSync(join(home, 'bot.json'), 'utf8'))?.id
    return typeof id === 'string' && id ? id : null
  } catch {
    return null
  }
}

// The home an installed command acts on: the name's home, which must still
// carry the bot ID the command was written for. A renamed bot whose old name
// now belongs to another bot gets an error, never the other bot's home.
export function boundBotHome(name, id, env = process.env) {
  const home = botHome(name, env)
  if (id !== undefined && botIdIn(home) !== id) throw new Error(`${name} now names a home whose bot.json ID is not the one this command was written for; reconcile bots to refresh it`)
  return home
}

function nameIn(home) {
  try {
    const name = JSON.parse(readFileSync(join(home, 'bot.json'), 'utf8'))?.name
    return typeof name === 'string' ? name : null
  } catch {
    return null
  }
}

// The home of the bot with this name. The name is never part of the path: a
// home is a folder directly under the bots root, found by the name in its
// bot.json. The folder Orca derives from the name is read first (for a plain
// name that is the lowercased name, as before), then every other folder, so a
// name with spaces, a renamed bot and a folder with a -2 suffix all resolve.
// An exact name wins over one that differs only in case or Unicode
// composition, and such a folded match counts only when one home has it.
// When no bot.json carries the name, the answer is where that home would be,
// unless another bot already lives there: then this throws rather than hand
// back another bot's home (and its bot ID).
export function botHome(botName, env = process.env) {
  const name = checkBotName(botName)
  const root = botsRoot(env)
  const plain = plainBotFolder(name)
  // Folder names as the directory lists them, read once and without opening
  // any bot.json.
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter(e => isHomeEntry(root, e)).map(e => e.name).sort()
  } catch {}
  const derived = [...new Set([plain, botFolder(name)].filter(Boolean))]
  const first = [...new Set(derived.map(folder => entryFor(root, entries, folder)).filter(Boolean))]
  const read = new Map()
  const known = folder => {
    if (!read.has(folder)) read.set(folder, nameIn(join(root, folder)))
    return read.get(folder)
  }
  // The usual case: the derived folder holds this exact name.
  const preferred = first.find(folder => known(folder) === name)
  if (preferred) return join(root, preferred)
  const homes = [...first, ...entries.filter(e => !first.includes(e))].filter(folder => known(folder) !== null)
  const exact = homes.find(folder => known(folder) === name)
  if (exact) return join(root, exact)
  // A symlink or junction to a home listed beside it is the same home, so
  // ambiguity counts distinct physical homes, not folder names.
  const physical = folder => { try { return realpathSync(join(root, folder)) } catch { return join(root, folder) } }
  const folded = homes.filter(folder => sameBotName(known(folder), name)).filter((folder, i, all) => all.findIndex(other => physical(other) === physical(folder)) === i)
  if (folded.length === 1) return join(root, folded[0])
  if (folded.length > 1) throw new Error(`bot name ${JSON.stringify(name)} matches more than one bot home (${folded.join(', ')}); use the exact name from bot.json`)
  const fallback = first[0] || derived[0]
  if (existsSync(join(root, fallback, 'bot.json'))) throw new Error(`no bot home for ${JSON.stringify(name)}: its folder ${fallback} belongs to another bot`)
  return join(root, fallback)
}

// A folder under the bots root, or a symlink or Windows junction to one: an
// owner may keep a home elsewhere and link it in.
export function isHomeEntry(root, entry) {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false
  try {
    return statSync(join(root, entry.name)).isDirectory()
  } catch {
    return false
  }
}

// The listed spelling of a folder, so a case- or normalization-insensitive
// file system (APFS, NTFS) does not show one home under two names. null when
// the folder does not exist.
function entryFor(root, entries, folder) {
  if (entries.includes(folder)) return folder
  let target
  try {
    target = statSync(join(root, folder))
  } catch {
    return null
  }
  const fold = s => s.normalize('NFC').toLowerCase()
  return entries.find(e => {
    if (fold(e) !== fold(folder)) return false
    try {
      const st = statSync(join(root, e))
      return st.ino === target.ino && st.dev === target.dev
    } catch {
      return false
    }
  }) || null
}

// Whether a setting entry names this bot: the entry and the bot resolve to
// the same home by botHome's rules. An unresolvable entry names no bot.
export function namesBot(entry, bot, env = process.env) {
  if (entry === bot) return true
  if (!sameBotName(entry, bot)) return false
  try {
    return botHome(entry, env) === botHome(bot, env)
  } catch {
    return false
  }
}

// Claude Code keeps a bot's sessions under ~/.claude/projects/<home with / and . as ->.
// On Windows it also turns the drive colon and backslashes into '-'
// (C:\Users\example\.orca\bots\researchbot -> C--Users-example--orca-bots-researchbot).
// Only Claude bots have these files; Codex and Copilot bots are read through
// Orca instead (digest.mjs).
export function claudeProjectDir(home, env = process.env, platform = process.platform) {
  const p = platform === 'win32' ? win32 : posix
  const base = env.ORCA_GOALS_CLAUDE_PROJECTS ? p.resolve(env.ORCA_GOALS_CLAUDE_PROJECTS) : p.join(homedir(), '.claude', 'projects')
  const name = platform === 'win32' ? p.resolve(home).replace(/[^A-Za-z0-9]/g, '-') : p.resolve(home).replace(/[/.]/g, '-')
  return p.join(base, name)
}

export function mindPaths(home) {
  const mind = join(home, 'mind')
  return {
    mind,
    bin: join(mind, 'bin'),
    lib: join(mind, 'lib'),
    jobs: join(mind, 'jobs'),
    digest: join(mind, 'digest'),
    logs: join(mind, 'logs'),
    reports: join(mind, 'reports'),
    state: join(mind, 'state'),
    version: join(mind, 'VERSION'),
  }
}

export function jobName(job) {
  return `${JOB_PREFIX} ${job}`
}

// Local calendar date as YYYY-MM-DD.
export function localDate(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}
