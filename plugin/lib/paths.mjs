// Paths for one bot home and for the shared orca-goals folder.
// Every path here is absolute. Nothing in this file touches the disk.
import { homedir } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'

export const PLUGIN_ID = 'orca-goals'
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

// Bot folder names are the lowercased configured bot name.
export function botHome(botName, env = process.env) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(botName)) throw new Error(`bad bot name: ${botName}`)
  return join(botsRoot(env), botName.toLowerCase())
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
