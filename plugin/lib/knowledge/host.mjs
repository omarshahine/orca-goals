// The orca-goals host adapter for the Knowledge module. This is the only file
// in lib/knowledge that imports the rest of the plugin; a standalone Knowledge
// plugin would supply its own adapter with the same contract (index.mjs).
//
// Default is unknown. Only a response that validate.mjs accepts in full can
// produce a bound session or run, or "none"; anything unreadable, malformed,
// missing, unverifiable or late stays unknown and fails closed.
// - bot: the --bot launch argument (orca bot tools add), never a tool argument,
//   confirmed against that home's bot.json name and id.
// - provider: bot.json agent (claude, codex, copilot), or null.
// - session: ORCA_AGENT_SESSION_ID, bound only as an open chat in this bot's
//   valid chat list. For a Claude bot the transcript named by
//   CLAUDE_CODE_SESSION_ID must also exist and not be a background run.
// - run: ORCA_AGENT_SESSION_ID searched in the complete, paged run history of
//   every automation this bot owns (orca-goals jobs and any other schedule or
//   event-woken automation), under one overall deadline.
// - audience: Orca reports no participants or privacy for a chat, so this is
//   never verified here.
// - receipts: owner receipts that knowledge_control issued through the
//   existing item-ask approval (lib/approval.mjs gate), read from the store.
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { claudeSessionContext, defaultOrca, gate } from '../approval.mjs'
import { parseBotList, sameBotName } from '../bot-names.mjs'
import { botAgentOf, ensureDirIn, readJson, removeInHome, writeInHome } from '../files.mjs'
import { resolveWritable } from '../guard.mjs'
import { explainMemoryIn, relationshipArchiveIndex } from '../memory.mjs'
import { JOB_PREFIX, jobName, localDate, namesBot } from '../paths.mjs'
import { REDACT_VERSION, redact } from '../privacy.mjs'
import { readCurrentStateFields } from '../state.mjs'
import { readCoverageChunk } from '../coverage.mjs'
import { fetchUrl } from './fetch.mjs'
import { isLiveRun } from '../run-status.mjs'
import { PolicyError, SESSION } from './policy.mjs'
import { loadSqlite, openDatabase, uriSupported } from './sqlite.mjs'
import { compact, finish, rescrub, stateCompacted, vacuumMs } from './rescrub.mjs'
import { INDEX_FILE, prepareIndex } from './search.mjs'
import { ACQUISITION, DB_FILE, REQUIRED_TABLES, STATE_SCHEMA, StoreError, collectGarbage, generation, prepare, receipts as storedReceipts, vaultHasFiles } from './store.mjs'
import { validAutomations, validChats, validRunsPage } from './validate.mjs'

const MAX_AUTOMATIONS = 64

// The per-bot flag lives in its own small file that enrollment writes, so a
// launch reads one JSON file instead of the versioned bot state (and its
// coverage parts). Only a readable { enabled: true } turns Knowledge on.
export const FLAG_FILE = 'mind/knowledge.json'

// 'on', 'off', 'missing' (never recorded) or 'unknown' (unreadable or
// malformed). Reconcile rewrites an unknown flag instead of trusting it.
export function knowledgeFlagState(home) {
  let text
  try { text = readFileSync(join(home, FLAG_FILE), 'utf8') } catch (err) { return err && err.code === 'ENOENT' ? 'missing' : 'unknown' }
  let value
  try { value = JSON.parse(text) } catch { return 'unknown' }
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.enabled !== 'boolean') return 'unknown'
  return value.enabled ? 'on' : 'off'
}

// The per-bot flag from the owner's knowledgeBots setting: a bot list
// (lib/bot-names.mjs). An entry names the bot it resolves to by botHome's
// rules: an exact name first, a case- or composition-folded one only when one
// home has it. undefined means the setting was not supplied, is not a
// string or does not parse, so the recorded flag stays.
export function flagFromSetting(bot, value, env = process.env) {
  // The manifest declares a string. Anything else is unreadable, not a choice.
  if (typeof value !== 'string') return undefined
  let names
  try {
    names = parseBotList(value)
  } catch {
    return undefined
  }
  return names.some(name => namesBot(name, bot, env))
}

export function knowledgeFlag(home) {
  return knowledgeFlagState(home) === 'on'
}

// The pinned provider is bot.json's agent, or null when it is missing or
// malformed. Other tools default to claude; authority never does.
export function providerOf(home) {
  return botAgentOf(home)
}

export function storePath(home) {
  return join(home, 'mind', 'knowledge')
}

export function launchFacts(bot, home) {
  const json = readJson(join(home, 'bot.json'), null)
  const ok = json && typeof json.id === 'string' && json.id && typeof json.name === 'string' && sameBotName(json.name, bot)
  return { bot, botId: ok ? json.id : null }
}

const unknownRun = reason => ({ state: 'unknown', reason })

// Host error text in status is capped, so a verbose CLI error cannot flood the
// response or echo long host details.
export const ERROR_CHARS = 200
export function brief(err) {
  const text = String(err && err.message !== undefined ? err.message : err).replace(/\s+/g, ' ').trim()
  return text.length > ERROR_CHARS ? `${text.slice(0, ERROR_CHARS)}...` : text
}

export const SCAN_DEADLINE_MS = 20000
class DeadlineError extends Error {}

// One overall deadline shared by every Orca call that gathers facts.
export function deadlineFor(ms = SCAN_DEADLINE_MS) {
  const at = Date.now() + ms
  const timed = promise => {
    let timer
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new DeadlineError()), Math.max(0, at - Date.now())) })
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
  }
  return { at, ms, timed, expired: () => Date.now() >= at, late: `fact gathering exceeded ${ms / 1000} s` }
}

// The session is the Orca chat Orca launched the agent in (ORCA_AGENT_SESSION_ID).
// It is bound only when a valid chat list shows it as an open chat of this
// bot. The bound ID is always that Orca chat ID: a Claude transcript ID is a
// separate fact that Orca does not map to a chat, so it only adds a check
// (the transcript must exist and not be a background run), never the identity.
export async function sessionFacts(home, env, { orca, botId, deadline = deadlineFor() }) {
  const provider = providerOf(home)
  const source = provider === 'claude' ? 'orca-chat+claude-transcript' : 'orca-chat'
  const unbound = reason => ({ id: null, source, chat: false, background: false, reason })
  const sid = env.ORCA_AGENT_SESSION_ID
  if (typeof sid !== 'string' || !SESSION.test(sid)) return unbound('no Orca session id from the launch')
  let raw
  try { raw = await deadline.timed(orca.botChatsRaw(botId)) } catch (err) { return unbound(err instanceof DeadlineError ? deadline.late : `could not read the bot's chats: ${brief(err)}`) }
  const chats = validChats(raw)
  if (!chats.ok) return unbound(`chat list unreadable: ${chats.reason}`)
  const chat = chats.value.find(c => c.id === sid)
  if (!chat || chat.closed) return unbound("this session is not one of the bot's open chats")
  const background = reason => ({ id: sid, source, chat: false, background: true, reason })
  const orcaRun = chat.title.startsWith(JOB_PREFIX)
  // A Claude bot's transcript must exist for every session, background runs
  // included, before the session is bound.
  if (provider === 'claude') {
    const transcript = claudeSessionContext(home, env)
    // claudeSessionContext sets title (string or null) only after it read the
    // transcript; an unreadable path (a folder, no permission) has none.
    if (!transcript.file || !existsSync(transcript.file) || !Object.hasOwn(transcript, 'title')) return unbound(`Claude transcript check failed: ${transcript.reason || 'no readable transcript for this session'}`)
    if (orcaRun || transcript.title?.startsWith(JOB_PREFIX)) return background('this is an orca-goals background run')
    if (!transcript.chat) return unbound(`Claude transcript check failed: ${transcript.reason}`)
    return { id: sid, source, chat: true, background: false }
  }
  if (orcaRun) return background('this is an orca-goals background run')
  return { id: sid, source, chat: true, background: false }
}

const RUN_PAGE = 100

// Whether an automation run of this bot owns the session. bound needs a valid
// run row with this session; none needs valid, complete histories (paged to
// the end) for every automation of a valid list; everything else is unknown.
// The whole scan shares one deadline.
export async function runFacts(env, botId, orca, { deadlineMs = SCAN_DEADLINE_MS, deadline = deadlineFor(deadlineMs) } = {}) {
  const sid = env.ORCA_AGENT_SESSION_ID
  if (typeof sid !== 'string' || !SESSION.test(sid)) return unknownRun('no Orca session id from the launch')
  return scanRuns(botId, orca, deadline, r => r.chatSessionId === sid)
}

// One exact automation run of this bot, for a run receipt: bound with its
// chat session, none, or unknown. Same complete, paged scan as runFacts.
export async function runById(runId, botId, orca, { deadlineMs = SCAN_DEADLINE_MS, deadline = deadlineFor(deadlineMs) } = {}) {
  if (typeof runId !== 'string' || !runId) return unknownRun('no run id')
  return scanRuns(botId, orca, deadline, r => r.id === runId)
}

async function scanRuns(botId, orca, deadline, match) {
  if (!botId) return unknownRun('launch bot identity unavailable')
  const { timed, late } = deadline
  let raw
  try { raw = await timed(orca.automationsRaw()) } catch (err) { return unknownRun(err instanceof DeadlineError ? late : `automation list unavailable: ${brief(err)}`) }
  const list = validAutomations(raw, botId)
  if (deadline.expired()) return unknownRun(late)
  if (!list.ok) return unknownRun(`automation list unreadable: ${list.reason}`)
  if (list.value.length > MAX_AUTOMATIONS) return unknownRun(`more than ${MAX_AUTOMATIONS} automations to check`)
  let inconclusive = null
  for (const automation of list.value) {
    const cursors = new Set()
    let cursor = null
    for (;;) {
      if (deadline.expired()) return unknownRun(late)
      let page
      try { page = await timed(orca.automationRunsPage(automation.id, cursor, RUN_PAGE)) } catch (err) {
        if (err instanceof DeadlineError) return unknownRun(late)
        inconclusive ||= `automation history unavailable: ${brief(err)}`
        break
      }
      const valid = validRunsPage(page, automation.id)
      if (deadline.expired()) return unknownRun(late)
      if (!valid.ok) { inconclusive ||= `automation history unreadable: ${valid.reason}`; break }
      const run = valid.value.runs.find(match)
      if (run) return { state: 'bound', id: run.id, automationId: automation.id, automation: automation.name, trigger: run.trigger, live: isLiveRun(run), chatSessionId: run.chatSessionId }
      if (valid.value.nextCursor === null) break
      if (cursors.has(valid.value.nextCursor)) { inconclusive ||= 'automation history pagination repeated'; break }
      cursors.add(valid.value.nextCursor)
      cursor = valid.value.nextCursor
    }
  }
  return inconclusive ? unknownRun(inconclusive) : { state: 'none' }
}

export const NO_AUDIENCE = Object.freeze({ verified: false, kind: null, reason: 'Orca reports no participants or privacy for a chat; a private owner conversation cannot be verified.' })

export const STORE_REL = 'mind/knowledge'

// File operations rooted at the store folder, through the guarded bot-home IO
// (no symlinks, no hard-linked files, nothing outside the home). Vault files
// are content-addressed and write-once, so no lock is involved.
export function storeIo(home, env = process.env) {
  const rel = name => `${STORE_REL}/${name}`
  return {
    read(name) {
      let path
      try { path = resolveWritable(home, rel(name), env) } catch (err) { if (err && err.code === 'ENOENT') return null; throw err }
      try { return readFileSync(path, 'utf8') } catch (err) { if (err.code === 'ENOENT') return null; throw err }
    },
    write: (name, text) => { writeInHome(home, rel(name), text, env) },
    sync(name, { folder = true } = {}) {
      const path = resolveWritable(home, rel(name), env)
      const fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW || 0))
      try { fsyncSync(fd) } finally { closeSync(fd) }
      // Directory handles cannot be opened this way on Windows.
      if (folder && process.platform !== 'win32') {
        // Persist both the file entry and a records/ or sources/ directory
        // that this first publication may have created in the store.
        for (const parent of new Set([dirname(path), resolveWritable(home, STORE_REL, env)])) {
          const dir = openSync(parent, constants.O_RDONLY)
          try { fsyncSync(dir) } finally { closeSync(dir) }
        }
      }
    },
    remove: name => { removeInHome(home, rel(name), env) },
    // File names in one store folder (records or sources), or [] when absent.
    list(dir) {
      try { return readdirSync(resolveWritable(home, rel(dir), env)) } catch (err) { if (err && err.code === 'ENOENT') return []; throw err }
    },
    stat(name) {
      try { const st = lstatSync(resolveWritable(home, rel(name), env)); return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev, ctimeMs: st.ctimeMs } : null } catch { return null }
    },
  }
}

// The credential filter for retained text: it keeps every length and line.
const mask = text => redact(text, [], true)

// Open this bot's store: state.sqlite through the SQLite adapter (loaded only
// here, so a bot without Knowledge never loads it), plus the file IO. Files that
// no row names are collected, unless collect is false or the store is damaged.
export async function openStore(home, env = process.env, { busyMs, nodeVersion, collect = true } = {}) {
  // Check the adapter before touching the disk, so an unsupported Node never
  // creates the store folder or database.
  await loadSqlite(nodeVersion)
  const io = storeIo(home, env)
  // A missing or zero-byte database next to vault files is damage: refuse
  // before SQLite creates an empty one, and never collect files then.
  const file = join(storePath(home), DB_FILE)
  let size = null
  try { size = lstatSync(file).size } catch {}
  if ((size === null || size === 0) && vaultHasFiles(io)) throw new StoreError('Knowledge state is missing or empty while the vault holds files; nothing was changed. Restore state.sqlite (with its -wal file) from a backup.', 'state_unreadable')
  const db = await openDatabase(dbPath(home, env), { ...(busyMs === undefined ? {} : { busyMs }), nodeVersion })
  const ctx = { db, io, mask, vault: vaultIdentity(file) }
  try {
    prepare(db, io)
    if (collect) try { collectGarbage(ctx) } catch (err) { if (err?.code !== 'damaged') throw err }
  } catch (err) {
    try { db.close() } catch {}
    throw err
  }
  return ctx
}

function dbPath(home, env) {
  ensureDirIn(home, STORE_REL, env)
  return guardedDatabasePath(home, DB_FILE, env)
}

// The vault's identity for the search index and the review: this
// state.sqlite file's device and inode. A restored or copied vault is
// another file.
const vaultIdentity = file => { try { const st = lstatSync(file); return `${st.dev}:${st.ino}` } catch { return '' } }

function guardedDatabasePath(home, name, env) {
  for (const suffix of ['-journal', '-wal', '-shm']) resolveWritable(home, `${STORE_REL}/${name}${suffix}`, env)
  return resolveWritable(home, `${STORE_REL}/${name}`, env)
}

export const dbExists = home => existsSync(join(storePath(home), DB_FILE))

// A review read of this bot's store (the owner's panel): nothing is migrated,
// repaired, collected or indexed, and no file is written. Without sidecars
// the database opens immutable (no locks, no -wal or -shm), and
// stillCurrent() afterwards says whether a writer touched it meanwhile; the
// caller discards the read if one did. With both sidecars (a bot session has
// the store open, or a crash left them) it opens with readonly_shm: SQLite
// reads the current WAL and maps the existing -shm without writing it. If
// the last writer closes between the check and the open, SQLite removes both
// sidecars, and that open can leave one empty -wal file behind (the open then
// fails and the review says busy). An empty -wal without -shm holds no
// content, so it reads as no sidecars: immutable, and stillCurrent() also
// asks that the -wal stayed the same or went away. A -wal with content and
// no -shm, or a -shm alone, is busy. Both URI modes need Node 22.15+; an
// older Node has no open that leaves the files unchanged, so the review
// refuses every store there (review_node), even before looking for one.
// Returns null when there is no store. Errors carry a code and no path.
export const REVIEW_URI_FLOOR = '22.15.0'
export async function openStoreReadOnly(home, env = process.env, { busyMs = 2000, nodeVersion } = {}) {
  await loadSqlite(nodeVersion)
  if (!(await uriSupported(nodeVersion))) throw new StoreError(`the review needs Node ${REVIEW_URI_FLOOR} to open this store without changing it`, 'review_node')
  let io, path, before, wal, walBefore = null
  try {
    if (!existsSync(storePath(home))) return null
    io = readOnlyIo(storeIo(home, env))
    path = guardedDatabasePath(home, DB_FILE, env)
    before = io.stat(DB_FILE)
    wal = existsSync(`${path}-wal`)
    const shm = existsSync(`${path}-shm`)
    if (wal && !shm) {
      walBefore = sidecarStat(`${path}-wal`)
      if (!walBefore || walBefore.size !== 0) throw new StoreError('the Knowledge store is between writes', 'busy')
      wal = false
    } else if (wal !== shm) throw new StoreError('the Knowledge store is between writes', 'busy')
    // With an open writer the main file can still be empty: its pages are
    // in the WAL until a checkpoint.
    if (!before || (before.size === 0 && !wal)) {
      if (vaultHasFiles(io)) throw new StoreError('Knowledge state is missing or empty', 'state_unreadable')
      return null
    }
  } catch (err) { throw reviewError(err) }
  const statOf = name => io.stat(name)
  const immutable = !wal
  let db
  try {
    db = await openDatabase(path, { busyMs, nodeVersion, readOnly: true, immutable, readonlyShm: wal })
    checkSchema(db)
  } catch (err) {
    try { db?.close() } catch {}
    // The sidecars went away during the open: the last writer closed.
    if (wal && !(existsSync(`${path}-wal`) && existsSync(`${path}-shm`)) && !(err instanceof StoreError)) throw new StoreError('the Knowledge store is between writes', 'busy')
    throw reviewError(err)
  }
  const same = (a, b) => Boolean(a && b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino && a.dev === b.dev
  // A stamp of the record and source files for the review basis: each
  // folder's identity and each file's size, times and inode. Adding,
  // removing, replacing or editing a file in place changes it; no file is
  // read, so it costs one stat per file, as a list already does.
  const folders = () => ['records', 'sources'].map(dir => {
    try {
      const abs = resolveWritable(home, `${STORE_REL}/${dir}`, env)
      const st = lstatSync(abs)
      if (!st.isDirectory()) return 'other'
      const files = readdirSync(abs).sort().map(name => {
        try { const f = lstatSync(join(abs, name)); return [name, f.size, f.mtimeMs, f.ctimeMs, f.ino] } catch { return [name, null] }
      })
      return [st.mtimeMs, st.ctimeMs, st.ino, st.dev, files]
    } catch { return null }
  })
  return {
    ctx: { db, io, mask, vault: vaultIdentity(path), folders },
    immutable,
    stillCurrent: () => !immutable || (same(before, statOf(DB_FILE)) && sameWal(walBefore, sidecarStat(`${path}-wal`)) && !existsSync(`${path}-shm`)),
    close: () => { try { db.close() } catch {} },
  }
}

const sidecarStat = file => { try { return lstatSync(file) } catch { return null } }
// A leftover empty -wal may stay as it was or go; any other -wal is a writer.
const sameWal = (a, b) => !b || Boolean(a && a.isFile() && b.isFile() && b.size === 0 && a.ino === b.ino && a.dev === b.dev && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs)

// File reads only: a review never writes, syncs or removes a vault file.
function readOnlyIo(io) {
  const refuse = () => { throw new StoreError('a review never writes', 'read_only') }
  return { read: io.read, list: io.list, stat: io.stat, write: refuse, sync: refuse, remove: refuse }
}

// What prepare() checks, read-only: a store this version would migrate or
// refuse is reported, never changed.
function checkSchema(db) {
  const tables = new Set(db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(r => r.name))
  if (!tables.size) throw new StoreError('Knowledge state is empty', 'state_unreadable')
  if (REQUIRED_TABLES.some(t => !tables.has(t))) throw new StoreError('Knowledge state is damaged', 'state_unreadable')
  const schema = db.get("SELECT value FROM meta WHERE key = 'schema'")?.value
  if (schema !== STATE_SCHEMA) throw new StoreError('Knowledge state has another schema', 'state_unreadable')
  if (!Number.isInteger(generation(db))) throw new StoreError('Knowledge state is damaged', 'state_unreadable')
  const marked = db.get("SELECT value FROM meta WHERE key = 'acquisition'")?.value === '1'
  const columns = new Set(db.all('PRAGMA table_info(sources)').map(c => c.name))
  if (!marked || ACQUISITION.some(t => !tables.has(t)) || !columns.has('origin_key')) {
    if (marked) throw new StoreError('Knowledge state is damaged', 'state_unreadable')
    throw new StoreError('the Knowledge store needs its bot to upgrade it first', 'outdated')
  }
}

function reviewError(err) {
  if (err instanceof StoreError) return err
  if (err && err.code === 'busy') return err
  const code = err && typeof err.errcode === 'number' ? err.errcode & 0xff : null
  // 5 busy, 6 locked, 8 read-only WAL that cannot start yet (readonly_shm).
  if (code === 5 || code === 6 || code === 8) return new StoreError('the Knowledge store is busy', 'busy')
  if (damagedFile(err)) return new StoreError('Knowledge state is damaged', 'state_unreadable')
  return new StoreError('Knowledge state could not be opened', 'unavailable')
}

const indexFile = home => join(storePath(home), INDEX_FILE)
const inodeOf = path => { try { const st = lstatSync(path); return st.isFile() ? st.ino : null } catch { return null } }
export const indexExists = home => inodeOf(indexFile(home)) !== null

// SQLite result codes for a file that is not, or no longer, a database.
const NOT_A_DATABASE = new Set([11, 26])
const damagedFile = err => err && (NOT_A_DATABASE.has(err.errcode) || NOT_A_DATABASE.has(err.errcode & 0xff) || /not a database|malformed/i.test(err.message || ''))

// A read-only look at an existing index for knowledge_status: nothing is
// created, rebuilt or removed. Returns null when there is no index file;
// the caller closes the handle.
export async function inspectIndex(home, env = process.env, { nodeVersion } = {}) {
  if (!indexExists(home)) return null
  return openDatabase(guardedDatabasePath(home, INDEX_FILE, env), { nodeVersion, readOnly: true, busyMs: 2000 })
}

// Open the disposable search index (index.sqlite in the store folder). A file
// SQLite cannot read is removed and rebuilt: it holds only derived data. Any
// other failure is an error, never an empty index. Returns { db, ino }.
export async function openIndex(home, env = process.env, { busyMs, nodeVersion } = {}) {
  const io = storeIo(home, env)
  const path = guardedDatabasePath(home, INDEX_FILE, env)
  const opts = { ...(busyMs === undefined ? {} : { busyMs }), nodeVersion }
  for (let attempt = 0; ; attempt++) {
    let db = null
    try {
      db = await openDatabase(path, opts)
      prepareIndex(db)
      return { db, ino: inodeOf(path) }
    } catch (err) {
      try { db?.close() } catch {}
      if (attempt === 0 && damagedFile(err)) {
        for (const name of [INDEX_FILE, `${INDEX_FILE}-wal`, `${INDEX_FILE}-shm`]) { try { io.remove(name) } catch {} }
        continue
      }
      if (err && (err.code === 'busy' || err.code === 'storage_unavailable')) throw err
      throw new StoreError(`the Knowledge search index could not be opened (${err?.message || err}); the vault is unchanged`, 'index_unavailable')
    }
  }
}

// Upkeep, for every bot with a store, also one whose Knowledge is off now:
// clean text retained under an earlier redaction version (rescrub.mjs), once
// per version. It never creates a store, turns Knowledge on or throws. A
// damaged store stays as it is. The time is checked between steps: none starts
// after budgetMs, and unitMs ends a source that has started and a VACUUM. Returns
// { status, older? }: none, clean, pending (busy or out of time; the next job
// continues), large (pending, and one source did not fit in the full time),
// damaged, unsupported (this Node has no SQLite) or failed.
export async function rescrubStore(home, env = process.env, { nodeVersion, busyMs = 1000, budgetMs = 15000, unitMs = budgetMs } = {}) {
  const deadline = Date.now() + budgetMs
  const unitDeadline = Date.now() + unitMs
  let ctx = null
  let older = false
  try {
    if (!existsSync(storePath(home))) return { status: 'none' }
    let size = null
    try { size = lstatSync(join(storePath(home), DB_FILE)).size } catch (err) { if (err.code !== 'ENOENT') throw err }
    if (!size && !existsSync(join(storePath(home), `${DB_FILE}-wal`))) return { status: vaultHasFiles(storeIo(home, env)) || indexExists(home) ? 'damaged' : 'none' }
    ctx = await openStore(home, env, { busyMs, nodeVersion, collect: false })
    const out = rescrub(ctx, { mask, version: REDACT_VERSION, deadline, unitDeadline })
    older = Boolean(out.older)
    // A VACUUM cannot be stopped, so it starts only with time to spare.
    const room = db => Date.now() <= deadline && Date.now() + vacuumMs(db) <= unitDeadline
    if (out.status === 'sweep') {
      // The state first: a search writes the index while it holds its snapshot
      // of the state, so after this no index text can come from an old one.
      if (!out.compacted && room(ctx.db) && compact(ctx.db)) {
        stateCompacted(ctx.db, out.stamp)
        out.compacted = true
      }
      const swept = out.compacted ? await sweepIndex(home, env, { busyMs, nodeVersion, room, empty: !out.again }) : null
      out.status = swept && swept === indexSeen(home) && finish(ctx, { version: REDACT_VERSION, stamp: out.stamp }) ? 'clean' : 'pending'
    }
    // Files a crash left since the last pass; a damaged store is reported.
    else if (out.status === 'clean') collectGarbage(ctx)
    return { status: out.status === 'pending' && out.large ? 'large' : out.status, ...(older ? { older } : {}) }
  } catch (err) {
    const status = err?.code === 'busy' ? 'pending' : err?.code === 'storage_unavailable' ? 'unsupported' : ['state_unreadable', 'damaged'].includes(err?.code) || damagedFile(err) ? 'damaged' : 'failed'
    return { status, reason: brief(err), ...(older ? { older } : {}) }
  } finally {
    try { ctx?.db.close() } catch {}
  }
}

// The index file as it is now; null while its WAL holds writes.
function indexSeen(home) {
  const of = name => { try { return lstatSync(join(storePath(home), name)) } catch { return null } }
  const st = of(INDEX_FILE)
  return of(`${INDEX_FILE}-wal`)?.size ? null : st ? `${st.size}:${st.mtimeMs}` : 'none'
}

// Remove old bytes from the search index in place, so a process that has it
// open keeps a valid file. The first pass of a redaction version empties it,
// and the next search fills it from the cleaned vault. Later the current schema
// holds only masked wording and stays; opening drops any other. An index that
// cannot be opened or rewritten (damaged, or a Node without FTS5) is removed:
// it holds only derived data. Returns the file as its sweep left it, or null.
async function sweepIndex(home, env, { busyMs, nodeVersion, room, empty }) {
  if (!indexExists(home)) return indexSeen(home)
  let db = null
  try {
    db = (await openIndex(home, env, { busyMs, nodeVersion })).db
    if (!room(db)) return null
    prepareIndex(db, { empty })
    return compact(db) ? indexSeen(home) : null
  } catch (err) {
    if (err?.code === 'busy') throw err
    try { db?.close() } catch {}
    const io = storeIo(home, env)
    for (const name of [INDEX_FILE, `${INDEX_FILE}-wal`, `${INDEX_FILE}-shm`]) io.remove(name)
    return indexSeen(home)
  } finally {
    try { db?.close() } catch {}
  }
}

// Status of linked memory-bank claims and relationship IDs, from the bot's
// own state. active, superseded, merged, excluded, missing or unknown. Each
// call reads the state once.
export function linkStatusFor(home, env = process.env, clock = () => new Date()) {
  return links => {
    if (!links.memory_ids?.length && !links.entity_ids?.length) return { memory: {}, entity: {} }
    let state = null
    try { state = readCurrentStateFields(home, env) } catch {}
    return linkStatusIn(home, env, state, clock())(links)
  }
}

// The same statuses from one state already read (null: unreadable, so every
// link is unknown and its record is withheld).
function linkStatusIn(home, env, state, now) {
  return ({ memory_ids = [], entity_ids = [] }) => {
    const out = { memory: {}, entity: {} }
    for (const id of memory_ids) {
      try {
        if (!state) throw new Error('state unreadable')
        const m = explainMemoryIn(home, state, id, env, now)
        out.memory[id] = m.excluded ? 'excluded' : !m.claim ? 'missing' : m.active ? 'active' : 'superseded'
      } catch { out.memory[id] = 'unknown' }
    }
    const entities = state?.relationships?.entities
    for (const id of entity_ids) out.entity[id] = !state ? 'unknown' : entityStatus(entities, id)
    return out
  }
}

// For the review: one read of the bot's state gives both the link checks of
// every view and a stamp of everything those checks read: the memory bank,
// the relationships, each retained archive file a claim may be read from,
// and the local day (a claim's valid_until). The stamp changes whenever a
// check could answer differently; an unreadable state has a stamp of its own.
export function reviewLinks(home, env = process.env, now = new Date()) {
  let state = null
  try { state = readCurrentStateFields(home, env) } catch {}
  const h = createHash('sha256')
  if (!state) h.update('unreadable')
  else {
    let archives
    try {
      archives = [...relationshipArchiveIndex(state, { includeDeleted: true })].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, slot]) => {
        let st = null
        try { const f = lstatSync(resolveWritable(home, String(slot?.path), env)); st = f.isFile() ? [f.size, f.mtimeMs, f.ctimeMs, f.ino, f.dev] : 'other' } catch {}
        return [id, slot?.path ?? null, st]
      })
    } catch { archives = 'unreadable' }
    h.update(JSON.stringify(['readable', state.memoryBank ?? null, state.relationships ?? null, archives, localDate(now)]))
  }
  return { linkStatus: linkStatusIn(home, env, state, now), stamp: h.digest('hex') }
}

// A relationship ID's status after following its merge chain to the
// surviving entity: the survivor's exclusion or deletion applies to every ID
// merged into it. A merged ID whose survivor is current is 'merged'.
export function entityStatus(entities, id) {
  const get = key => entities && typeof key === 'string' && Object.hasOwn(entities, key) ? entities[key] : null
  let e = get(id)
  const seen = new Set()
  while (e) {
    if (e.excluded) return 'excluded'
    if (e.deleted) return 'missing'
    if (!e.mergedInto) return e === get(id) ? 'active' : 'merged'
    if (seen.has(e.mergedInto) || seen.size > 64) return 'unknown'
    seen.add(e.mergedInto)
    e = get(e.mergedInto)
  }
  return 'missing'
}

// True when the local credential filter would change the text.
export const looksSecret = text => redact(text) !== text

// The memory-upkeep job's automation name; only its verified runs may
// capture chat passages automatically.
export const UPKEEP_JOB = 'memory-upkeep'
export const UPKEEP_AUTOMATION = jobName(UPKEEP_JOB)

// fetchOptions ({ resolve, allow, ca }) exists for tests with a local server;
// production uses the system resolver, the public-address policy and the
// system certificate store.
export function orcaGoalsHost({ bot, home, env = process.env, session = {}, orca = null, clock = () => new Date(), deadlineMs = SCAN_DEADLINE_MS, nodeVersion, fetchOptions = {} }) {
  let cli = orca
  const getOrca = () => (cli ||= defaultOrca(env))
  let enabled
  let opened = null
  // One store per server process, opened on first use. Opening creates the
  // store folder and state.sqlite, so only content tools and an existing
  // store call it.
  const store = () => (opened ||= openStore(home, env, { nodeVersion }).catch(err => { opened = null; throw err }))
  // The search index, opened after the store. When its file was deleted or
  // replaced underneath this process, the old handle is closed and the index
  // is opened (and rebuilt) again.
  //
  // Opening, reopening and resetting run one at a time, so concurrent calls
  // never race to open the file or leak a handle.
  let indexHandle = null
  let indexQueue = Promise.resolve()
  const serial = fn => {
    const run = indexQueue.then(fn, fn)
    indexQueue = run.catch(() => {})
    return run
  }
  const closeIndex = () => { if (indexHandle) { try { indexHandle.db.close() } catch {} } indexHandle = null }
  const index = () => serial(async () => {
    await store()
    if (indexHandle && indexHandle.ino !== null && indexHandle.ino === inodeOf(indexFile(home))) return indexHandle.db
    closeIndex()
    indexHandle = await openIndex(home, env, { nodeVersion })
    return indexHandle.db
  })
  // A damaged index (SQLite reported it corrupt): close the handle, remove
  // the file with its -wal and -shm, and open a fresh one. Derived data only.
  const resetIndex = () => serial(async () => {
    await store()
    closeIndex()
    const io = storeIo(home, env)
    for (const name of [INDEX_FILE, `${INDEX_FILE}-wal`, `${INDEX_FILE}-shm`]) { try { io.remove(name) } catch {} }
    indexHandle = await openIndex(home, env, { nodeVersion })
    return indexHandle.db
  })
  return {
    enabled() {
      if (enabled === undefined) enabled = knowledgeFlag(home)
      return enabled
    },
    // The flag as it is now, for write-time checks: a disable after launch
    // stops the next acquisition write.
    enabledNow: () => knowledgeFlag(home),
    upkeepAutomation: UPKEEP_AUTOMATION,
    // One HTTPS page (fetch.mjs): DNS and every redirect checked, the
    // connection pinned to the checked address, bytes and time bounded.
    fetchPage: (url, { maxTextBytes } = {}) => fetchUrl(url, { secret: looksSecret, ...fetchOptions, now: clock, maxTextBytes }),
    // One of this bot's chats by exact ID, or null. orca-goals job chats are
    // never grantable sources.
    async botChat(id) {
      const launch = launchFacts(bot, home)
      if (!launch.botId) throw new StoreError('launch bot identity unavailable', 'access_denied')
      const deadline = deadlineFor(deadlineMs)
      let raw
      try { raw = await deadline.timed(getOrca().botChatsRaw(launch.botId)) } catch (err) { throw new StoreError(`could not read the bot's chats: ${err instanceof DeadlineError ? deadline.late : brief(err)}`, 'host_unavailable') }
      const chats = validChats(raw)
      if (!chats.ok) throw new StoreError(`chat list unreadable: ${chats.reason}`, 'host_unavailable')
      const chat = chats.value.find(c => c.id === id)
      if (!chat || chat.title.startsWith(JOB_PREFIX)) return null
      return { id: chat.id, title: chat.title }
    },
    // Whether this session read a memory-upkeep digest chunk with digest_read.
    upkeepChunkRead: (batch, chunk) => Boolean(session.readChunks?.has(`${UPKEEP_JOB}:${batch}:${chunk}`)),
    // One memory-upkeep digest chunk this session already read, reduced at
    // once to the ranges of chats keep(chatId) accepts. The archive stores
    // chunks of many chats together; the ranges of every other chat are
    // dropped here, before anything checks, counts, logs or returns them,
    // and only their number leaves. Ranges tied to no exact chat leave as a
    // count too.
    upkeepChunk(batch, chunk, keep) {
      if (!session.readChunks?.has(`${UPKEEP_JOB}:${batch}:${chunk}`)) throw new PolicyError('read this memory-upkeep chunk with digest_read in this session before capturing it')
      const messages = []
      let other = 0
      let unattributed = 0
      const chatOf = m => (typeof m.chat === 'string' && m.chat && m.reference === `chat:${m.chat}` ? m.chat : null)
      // Filtered on range metadata, so another chat's archive file is never
      // opened (and a missing one cannot stop this capture).
      const only = r => { const chat = chatOf(r); return Boolean(chat && keep(chat)) }
      for (const m of readCoverageChunk(home, UPKEEP_JOB, batch, chunk, env, { whole: true, only }).messages) {
        const chat = chatOf(m)
        if (!chat) { unattributed++; continue }
        if (m.dropped) { other++; continue }
        messages.push({ chat, title: m.title, text: m.text, whole: m.whole, from: m.from, to: m.to, provenance: m.provenance, eventAt: m.eventAt, timeBasis: m.timeBasis })
      }
      return { messages, other, unattributed }
    },
    // Relative to the bot home, so status never shows host paths.
    storePath: () => STORE_REL,
    storeExists: () => existsSync(storePath(home)),
    clock,
    store,
    dbExists: () => dbExists(home),
    index,
    resetIndex,
    indexExists: () => indexExists(home),
    inspectIndex: () => inspectIndex(home, env, { nodeVersion }),
    // Whether the SQLite adapter can load here, without creating anything.
    storageReady: () => loadSqlite(nodeVersion),
    linkStatus: linkStatusFor(home, env, clock),
    secretCheck: looksSecret,
    mask,
    // The existing owner item-ask approval, bound to this chat session.
    approve: ({ item, verb, target, params, describe }) => gate({ home, env, clock, orca: getOrca(), item, verb, target, params, describe }),
    async findRun(runId) {
      const launch = launchFacts(bot, home)
      return runById(runId, launch.botId, getOrca(), { deadlineMs })
    },
    // Local facts (bot.json identity and provider) are re-read on every call.
    // Only verified Orca results are kept for the process: a bound session,
    // and a bound or none run. Unknown and error results are retried.
    async facts() {
      const launch = launchFacts(bot, home)
      const provider = providerOf(home)
      // Receipts come from an existing store only; a missing store, an old
      // Node or an unreadable database means no receipts (fail closed).
      let receipts = []
      if (launch.botId && dbExists(home)) {
        try { receipts = storedReceipts(await store(), clock()) } catch {}
      }
      const base = { launch, provider, audience: NO_AUDIENCE, receipts }
      if (!launch.botId) return { ...base, session: { id: null, source: null, chat: false, background: false, reason: 'launch bot identity unavailable' }, run: unknownRun('launch bot identity unavailable') }
      const cache = (session.knowledgeVerified ||= {})
      const key = `${launch.botId}:${provider}`
      if (cache.key !== key) { cache.key = key; delete cache.session; delete cache.run }
      const orcaApi = getOrca()
      const deadline = deadlineFor(deadlineMs)
      const [sessionInfo, run] = await Promise.all([
        cache.session || sessionFacts(home, env, { orca: orcaApi, botId: launch.botId, deadline }),
        cache.run || runFacts(env, launch.botId, orcaApi, { deadline }),
      ])
      if (sessionInfo.id) cache.session = sessionInfo
      if (run.state === 'bound' || run.state === 'none') cache.run = run
      return { ...base, session: sessionInfo, run }
    },
  }
}
