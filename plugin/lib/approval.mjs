// Owner approval for goal and lead decisions (R11, R14, R16).
//
// A quote the model supplies is not authorization. An approval is a comment
// the owner posts on an Orca item, and Orca itself records who wrote it:
// `orca bot item show <n> --json` lists the item's events, and each event has
// an `actor` Orca sets, {kind: 'owner'} for the owner and {kind: 'bot', ...} for a
// bot. The MCP server runs inside the bot's session (registered with
// `orca bot tools add --bot <Name>`), so the CLI answers for that bot's items.
//
// 1. Launch context, not the model, says which session this is. Claude Code
//    starts every MCP server with CLAUDE_CODE_SESSION_ID, the id of the session
//    transcript. Without it, or without that transcript, every gated tool
//    refuses. A session titled "orca-goals: ..." is one of our background runs
//    (Orca titles a run after its automation) and is refused from its first
//    call. The transcript is read only for this; it never approves anything.
//    A bot on another agent (Codex, Copilot) has no Claude transcript: there
//    the session is ORCA_AGENT_SESSION_ID, which Orca sets when it launches
//    the agent, and its title comes from Orca's own list of the bot's chats
//    (`orca bot chats`). No id, an id that is not one of the bot's open chats,
//    or a CLI error all refuse (fail closed).
// 2. The first call needs an item number. It reads the item through the CLI
//    (fail closed if that fails), records a one-time phrase in the bot's
//    versioned state, bound to this session, the item, the action and its exact
//    parameters, and returns it: "approve close learn-swift 7KQ2MX".
// 3. The bot asks the owner to comment that phrase on the item. A later call with
//    the same parameters passes only when the item has an event with
//    actor.kind "owner", kind "commented" (or "answered"), `at` after the
//    challenge, whose whole text (trimmed) is exactly the phrase, case and
//    all. Anything else (a bot comment, an older comment, another phrase, a
//    comment that quotes, negates or adds words to the phrase, a CLI error,
//    no such event) fails
//    closed. The phrase is used once, and the event id is stored with the
//    decision.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { botAgentOf, readJson } from './files.mjs'
import { createOrca, execRunner, findOrca } from './orca.mjs'
import { JOB_PREFIX, claudeProjectDir } from './paths.mjs'
import { readState, updateState } from './state.mjs'

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const TTL_MS = 24 * 3600000
const MAX_PAGES = 50
const APPROVAL_KINDS = new Set(['commented', 'answered'])

export class ApprovalError extends Error {}

function readLines(path) {
  try {
    return readFileSync(path, 'utf8').split('\n')
  } catch {
    return null
  }
}

function records(lines) {
  const out = []
  for (const line of lines) {
    if (!line) continue
    try {
      out.push(JSON.parse(line))
    } catch {}
  }
  return out
}

// Who is calling, for a Claude bot: { sessionId, file, title, chat, reason }.
// chat is true only for a known, non-background session.
export function claudeSessionContext(home, env = process.env) {
  const sessionId = env.CLAUDE_CODE_SESSION_ID
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return { chat: false, reason: 'no session id from the launch; this tool works only in a chat with the owner' }
  const file = join(claudeProjectDir(home, env), `${sessionId}.jsonl`)
  const lines = readLines(file)
  if (!lines) return { sessionId, file, chat: false, reason: 'this session is not one of the bot\'s chats' }
  let title = null
  for (const d of records(lines)) if (d.type === 'custom-title' && typeof d.customTitle === 'string') title = d.customTitle
  if (title && title.startsWith(JOB_PREFIX)) return { sessionId, file, title, chat: false, reason: 'this is an orca-goals background run; goals and lead decisions happen only in a chat with the owner' }
  return { sessionId, file, title, chat: true }
}

// The same for a bot on any other agent, through Orca: the session is the
// Orca chat id Orca launched the agent with.
export async function orcaSessionContext(home, env = process.env, { orca = null, bot = null, agent = null } = {}) {
  const sessionId = env.ORCA_AGENT_SESSION_ID
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    return { chat: false, reason: `no Orca session id reached this tool (the ${agent || 'bot'}'s agent started it without ORCA_AGENT_SESSION_ID); this tool works only in a chat with the owner` }
  }
  const name = bot || readJson(join(home, 'bot.json'), {})?.name
  if (typeof name !== 'string' || !name) return { sessionId, chat: false, reason: 'bot.json has no name' }
  let chats
  try {
    chats = await (orca || defaultOrca(env)).botChats(name)
  } catch (err) {
    return { sessionId, chat: false, reason: `could not read the bot's chats to check this session: ${err && err.message}` }
  }
  const c = (Array.isArray(chats) ? chats : []).find((x) => x && x.id === sessionId)
  if (!c || c.closed === true) return { sessionId, chat: false, reason: "this session is not one of the bot's open chats" }
  const title = typeof c.title === 'string' ? c.title : null
  if (title && title.startsWith(JOB_PREFIX)) return { sessionId, title, chat: false, reason: 'this is an orca-goals background run; goals and lead decisions happen only in a chat with the owner' }
  return { sessionId, title, chat: true }
}

// Which session this is, for the bot's agent (bot.json). A Claude bot keeps
// the Claude Code transcript check; every other agent goes through Orca.
export async function sessionContext(home, env = process.env, opts = {}) {
  const agent = botAgentOf(home) || 'claude'
  if (agent === 'claude') return claudeSessionContext(home, env)
  return orcaSessionContext(home, env, { ...opts, agent })
}

export async function requireChat(home, env, opts = {}) {
  const ctx = await sessionContext(home, env, opts)
  if (!ctx.chat) throw new ApprovalError(ctx.reason)
  return ctx
}

function eventText(e) {
  const d = e && e.data
  if (!d || typeof d !== 'object') return null
  for (const k of ['text', 'answer', 'body']) if (typeof d[k] === 'string') return d[k]
  return null
}

// The owner event on the item that approves this phrase, or null. Throws
// (fail closed) when the item cannot be read.
export async function findOwnerApproval(orca, item, phrase, sinceMs) {
  const want = String(phrase)
  let after = null
  for (let page = 0; page < MAX_PAGES; page++) {
    let r
    try {
      r = await orca.itemShow(item, after)
    } catch (err) {
      throw new ApprovalError(`could not read item #${item} to check the owner's approval: ${err && err.message}`)
    }
    if (!r || typeof r !== 'object' || !r.item || !Array.isArray(r.events)) throw new ApprovalError(`item #${item} gave no readable events`)
    for (const e of r.events) {
      if (!e || typeof e !== 'object' || typeof e.id !== 'string') continue
      if (!e.actor || e.actor.kind !== 'owner') continue
      if (!APPROVAL_KINDS.has(e.kind)) continue
      const at = Number(e.at)
      if (!Number.isFinite(at) || at <= sinceMs) continue
      const t = eventText(e)
      // The phrase must be the complete reply: "no, don't <phrase>" or a
      // quote of it inside a longer comment never approves.
      if (t !== null && t.trim() === want) return { event: e.id, at: new Date(at).toISOString() }
    }
    if (typeof r.nextCursor !== 'string' || !r.nextCursor) return null
    after = r.nextCursor
  }
  return null
}

export function defaultOrca(env = process.env) {
  return createOrca(execRunner(findOrca(env)))
}

function itemNumber(v) {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v
  if (!Number.isInteger(n) || n < 1) throw new ApprovalError('an approval needs the Orca item number where the owner will answer')
  return n
}

function digest(params) {
  return createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16)
}

function newCode() {
  const b = randomBytes(6)
  return [...b].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('')
}

// Gate one action. verb and target name it for the owner; params are everything the
// approval covers (a change in any of them needs a new approval); item is the
// Orca item the owner answers on. Returns { approved: true, evidence } or
// { approved: false, phrase, ask }.
export async function gate({ home, env = process.env, clock = () => new Date(), orca = null, item, verb, target, params, describe }) {
  const cli = orca || defaultOrca(env)
  const ctx = await requireChat(home, env, { orca: cli })
  const n = itemNumber(item)
  const action = `${verb}:${target}`
  const dg = digest({ params, item: n })
  const now = clock().getTime()
  const pending = Object.entries(readState(home, env).approvals || {}).find(
    ([, a]) => a && a.action === action && a.digest === dg && a.session === ctx.sessionId && a.item === n && now - a.requestedAt < TTL_MS,
  )
  if (pending) {
    const [code, a] = pending
    const hit = await findOwnerApproval(cli, n, a.phrase, a.requestedAt)
    if (hit) {
      let consumed = false
      updateState(
        home,
        (s) => {
          const approvals = { ...(s.approvals || {}) }
          consumed = Object.hasOwn(approvals, code)
          delete approvals[code]
          return { ...s, approvals }
        },
        env,
      )
      if (!consumed) throw new ApprovalError('that approval was already used; ask again')
      return { approved: true, evidence: { phrase: a.phrase, item: n, event: hit.event, at: hit.at, session: ctx.sessionId } }
    }
    return { approved: false, phrase: a.phrase, ask: askText(n, a.phrase, describe) }
  }
  // The item must be readable before a challenge is issued (fail closed).
  await findOwnerApproval(cli, n, '\u0000no phrase\u0000', now)
  const code = newCode()
  const phrase = `approve ${verb} ${target} ${code}`
  updateState(
    home,
    (s) => {
      const approvals = {}
      for (const [k, a] of Object.entries(s.approvals || {})) if (a && now - a.requestedAt < TTL_MS) approvals[k] = a
      approvals[code] = { action, digest: dg, session: ctx.sessionId, item: n, phrase, requestedAt: now }
      return { ...s, approvals }
    },
    env,
  )
  return { approved: false, phrase, ask: askText(n, phrase, describe) }
}

function askText(item, phrase, describe) {
  return `Needs the owner's approval on item #${item}. Tell them what this does (${describe}) and ask them to comment on item #${item} with exactly this line and nothing else: ${phrase}. Then call this tool again with the same arguments. Never comment the line yourself: only the owner's own comment counts.`
}
