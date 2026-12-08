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
// - receipts: none yet. Owner-approved receipts are issued by knowledge_control
//   in PR-B through the existing item-ask approval (lib/approval.mjs gate).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { claudeSessionContext, defaultOrca } from '../approval.mjs'
import { botAgentOf, readJson } from '../files.mjs'
import { JOB_PREFIX } from '../paths.mjs'
import { isLiveRun } from '../run-status.mjs'
import { SESSION } from './policy.mjs'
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
  const ok = json && typeof json.id === 'string' && json.id && typeof json.name === 'string' && json.name.toLowerCase() === String(bot).toLowerCase()
  return { bot, botId: ok ? json.id : null }
}

const unknownRun = reason => ({ state: 'unknown', reason })

// The session is the Orca chat Orca launched the agent in (ORCA_AGENT_SESSION_ID).
// It is bound only when a valid chat list shows it as an open chat of this
// bot. The bound ID is always that Orca chat ID: a Claude transcript ID is a
// separate fact that Orca does not map to a chat, so it only adds a check
// (the transcript must exist and not be a background run), never the identity.
export async function sessionFacts(home, env, { orca, bot }) {
  const provider = providerOf(home)
  const source = provider === 'claude' ? 'orca-chat+claude-transcript' : 'orca-chat'
  const unbound = reason => ({ id: null, source, chat: false, background: false, reason })
  const sid = env.ORCA_AGENT_SESSION_ID
  if (typeof sid !== 'string' || !SESSION.test(sid)) return unbound('no Orca session id from the launch')
  let raw
  try { raw = await orca.botChatsRaw(bot) } catch (err) { return unbound(`could not read the bot's chats: ${err && err.message}`) }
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
    if (!transcript.file || !existsSync(transcript.file)) return unbound(`Claude transcript check failed: ${transcript.reason || 'no transcript for this session'}`)
    if (orcaRun || transcript.title?.startsWith(JOB_PREFIX)) return background('this is an orca-goals background run')
    if (!transcript.chat) return unbound(`Claude transcript check failed: ${transcript.reason}`)
    return { id: sid, source, chat: true, background: false }
  }
  if (orcaRun) return background('this is an orca-goals background run')
  return { id: sid, source, chat: true, background: false }
}

export const SCAN_DEADLINE_MS = 20000
const RUN_PAGE = 100
class DeadlineError extends Error {}

// Whether an automation run of this bot owns the session. bound needs a valid
// run row with this session; none needs valid, complete histories (paged to
// the end) for every automation of a valid list; everything else is unknown.
// The whole scan shares one deadline.
export async function runFacts(env, botId, orca, { deadlineMs = SCAN_DEADLINE_MS } = {}) {
  const sid = env.ORCA_AGENT_SESSION_ID
  if (typeof sid !== 'string' || !SESSION.test(sid)) return unknownRun('no Orca session id from the launch')
  if (!botId) return unknownRun('launch bot identity unavailable')
  const deadline = Date.now() + deadlineMs
  const timed = promise => {
    let timer
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new DeadlineError()), Math.max(0, deadline - Date.now())) })
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
  }
  const late = `automation history scan exceeded ${deadlineMs / 1000} s`
  let raw
  try { raw = await timed(orca.automationsRaw()) } catch (err) { return unknownRun(err instanceof DeadlineError ? late : `automation list unavailable: ${err && err.message}`) }
  const list = validAutomations(raw, botId)
  if (!list.ok) return unknownRun(`automation list unreadable: ${list.reason}`)
  if (list.value.length > MAX_AUTOMATIONS) return unknownRun(`more than ${MAX_AUTOMATIONS} automations to check`)
  let inconclusive = null
  for (const automation of list.value) {
    const cursors = new Set()
    let cursor = null
    for (;;) {
      let page
      try { page = await timed(orca.automationRunsPage(automation.id, cursor, RUN_PAGE)) } catch (err) {
        if (err instanceof DeadlineError) return unknownRun(late)
        inconclusive ||= `automation history unavailable: ${err && err.message}`
        break
      }
      const valid = validRunsPage(page, automation.id)
      if (!valid.ok) { inconclusive ||= `automation history unreadable: ${valid.reason}`; break }
      const run = valid.value.runs.find(r => r.chatSessionId === sid)
      if (run) return { state: 'bound', id: run.id, automationId: automation.id, trigger: run.trigger, live: isLiveRun(run) }
      if (valid.value.nextCursor === null) break
      if (cursors.has(valid.value.nextCursor)) { inconclusive ||= 'automation history pagination repeated'; break }
      cursors.add(valid.value.nextCursor)
      cursor = valid.value.nextCursor
    }
  }
  return inconclusive ? unknownRun(inconclusive) : { state: 'none' }
}

export const NO_AUDIENCE = Object.freeze({ verified: false, kind: null, reason: 'Orca reports no participants or privacy for a chat; a private owner conversation cannot be verified.' })

export function orcaGoalsHost({ bot, home, env = process.env, session = {}, orca = null, clock = () => new Date() }) {
  let cli = orca
  const getOrca = () => (cli ||= defaultOrca(env))
  let enabled
  return {
    enabled() {
      if (enabled === undefined) enabled = knowledgeFlag(home)
      return enabled
    },
    storePath: () => storePath(home),
    storeExists: () => existsSync(storePath(home)),
    clock,
    async facts() {
      if (!session.knowledgeFacts) {
        session.knowledgeFacts = (async () => {
          const launch = launchFacts(bot, home)
          const orcaApi = getOrca()
          const [sessionInfo, run] = await Promise.all([sessionFacts(home, env, { orca: orcaApi, bot }), runFacts(env, launch.botId, orcaApi)])
          return { launch, provider: providerOf(home), session: sessionInfo, run, audience: NO_AUDIENCE, receipts: [] }
        })()
        session.knowledgeFacts.catch(() => { session.knowledgeFacts = null })
      }
      return session.knowledgeFacts
    },
  }
}
