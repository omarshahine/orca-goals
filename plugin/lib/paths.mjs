// Paths for one bot home and for the shared orca-goals folder.
// Every path here is absolute. Only botHome reads the disk (bot.json files).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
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
  const first = [...new Set([plain, botFolder(name)].filter(Boolean))]
  let rest = []
  try {
    rest = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !first.includes(e.name)).map(e => e.name).sort()
  } catch {}
  const homes = [...first, ...rest].map(folder => ({ folder, known: nameIn(join(root, folder)) })).filter(x => x.known !== null)
  const exact = homes.find(x => x.known === name)
  if (exact) return join(root, exact.folder)
  const folded = homes.filter(x => sameBotName(x.known, name))
  if (folded.length === 1) return join(root, folded[0].folder)
  if (folded.length > 1) throw new Error(`bot name ${JSON.stringify(name)} matches more than one bot home (${folded.map(x => x.folder).join(', ')}); use the exact name from bot.json`)
  const fallback = join(root, first[0])
  if (existsSync(join(fallback, 'bot.json'))) throw new Error(`no bot home for ${JSON.stringify(name)}: its folder ${first[0]} belongs to another bot`)
  return fallback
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
