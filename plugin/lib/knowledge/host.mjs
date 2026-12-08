// The orca-goals host adapter for the Knowledge module. This is the only file
// in lib/knowledge that imports the rest of the plugin; a standalone Knowledge
// plugin would supply its own adapter with the same contract (index.mjs).
//
// What the MCP server knows at launch, and how each fact is checked:
// - bot: the --bot launch argument (orca bot tools add), never a tool argument,
//   confirmed against that home's bot.json name and id.
// - provider: bot.json agent (claude, codex, copilot).
// - session: CLAUDE_CODE_SESSION_ID checked against this bot's own Claude
//   transcripts, or ORCA_AGENT_SESSION_ID checked against this bot's own open
//   chats (lib/approval.mjs sessionContext). orca-goals runs are recognized by
//   their automation title.
// - run: ORCA_AGENT_SESSION_ID matched against the run history of every
//   automation this bot owns, which also catches runs that are not orca-goals
//   jobs (other schedules and event-woken runs).
// - audience: Orca reports no participants or privacy for a chat, so this is
//   never verified here.
// - receipts: none yet. Owner-approved receipts are issued by knowledge_control
//   in PR-B through the existing item-ask approval (lib/approval.mjs gate).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultOrca, orcaSessionContext, sessionContext } from '../approval.mjs'
import { botAgentOf, readJson } from '../files.mjs'
import { HISTORY_LIMIT } from '../orca.mjs'
import { JOB_PREFIX } from '../paths.mjs'
import { isLiveRun } from '../run-status.mjs'
import { SESSION } from './policy.mjs'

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

export async function sessionFacts(home, env, { orca, bot }) {
  const agent = botAgentOf(home) || 'claude'
  const source = agent === 'claude' ? 'claude-transcript' : 'orca-chats'
  let ctx
  try { ctx = await sessionContext(home, env, { orca, bot }) } catch (err) { return { id: null, source, chat: false, background: false, reason: `session check failed: ${err && err.message}` } }
  const background = Boolean(ctx.title && ctx.title.startsWith(JOB_PREFIX))
  // An ID counts as bound only once it is verified: an open chat of this bot,
  // or a positively identified orca-goals run. A launch-supplied ID whose
  // transcript or chat is missing, closed or unreadable stays unbound.
  let chat = ctx.chat === true
  let reason = ctx.reason
  // A retained Claude transcript does not prove the chat is still open. Confirm
  // the Orca session is an open, non-background chat of this bot as well.
  if (chat && agent === 'claude') {
    let open
    try { open = await orcaSessionContext(home, env, { orca, bot, agent }) } catch (err) { open = { chat: false, reason: `session check failed: ${err && err.message}` } }
    if (!open.chat) { chat = false; reason = `cannot confirm an open Orca chat: ${open.reason}` }
  }
  const verified = chat || background
  return { id: verified && ctx.sessionId ? ctx.sessionId : null, source, chat, background, ...(reason ? { reason } : {}) }
}

export async function runFacts(env, botId, orca) {
  const sid = env.ORCA_AGENT_SESSION_ID
  if (typeof sid !== 'string' || !SESSION.test(sid)) return { state: 'unknown', reason: 'no Orca session id from the launch' }
  if (!botId) return { state: 'unknown', reason: 'launch bot identity unavailable' }
  let automations
  try { automations = (await orca.listAutomations()).filter(a => a?.bot?.botId === botId) } catch (err) { return { state: 'unknown', reason: `automation list unavailable: ${err && err.message}` } }
  if (automations.length > MAX_AUTOMATIONS) return { state: 'unknown', reason: `more than ${MAX_AUTOMATIONS} automations to check` }
  // Check every automation for a positive match before settling on unknown, so
  // the answer does not depend on list order.
  let inconclusive = null
  for (const a of automations) {
    let runs
    try { runs = await orca.automationRuns(a.id) } catch (err) { inconclusive ||= `automation history unavailable: ${err && err.message}`; continue }
    if (runs === null) { inconclusive ||= 'this Orca does not report automation history'; continue }
    if (!Array.isArray(runs) || runs.some(r => !r || typeof r !== 'object')) { inconclusive ||= 'automation history is malformed'; continue }
    const run = runs.find(r => r.chatSessionId === sid)
    if (run) return { state: 'bound', id: typeof run.id === 'string' ? run.id : null, automationId: a.id, trigger: typeof run.trigger === 'string' ? run.trigger : null, live: isLiveRun(run) }
    // Orca returns only the newest runs, with no cursor. A full page without a
    // match cannot rule out an older run of this automation.
    if (runs.length >= HISTORY_LIMIT) inconclusive ||= `automation history is limited to the newest ${HISTORY_LIMIT} runs and may omit this session`
  }
  return inconclusive ? { state: 'unknown', reason: inconclusive } : { state: 'none' }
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
