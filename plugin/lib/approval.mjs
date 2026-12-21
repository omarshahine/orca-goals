// Owner approval for goal and lead decisions (R11, R14, R16).
//
// A quote the model supplies is not authorization. An approval is a comment
// the owner posts on an Orca item, and Orca itself records who wrote it:
// `orca bot item show <n> --json` lists the item's events, and each event has
// an `actor` Orca sets. Human item actions use {kind: 'owner'} and can
// carry a person identifying the account that acted. The MCP server runs inside the bot's session (registered with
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
// 3. The bot posts the returned item question with Approve and Not now buttons.
//    An owner answer must name that exact bot-authored ask in data.answers,
//    after the challenge, with its expected context and options. The original
//    exact typed phrase is still accepted as a fallback. Bot, unknown, stale,
//    unbound and differently worded replies never approve. Only an interactive
//    bot chat can consume the challenge; its ask and answer IDs are recorded.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { botAgentOf, readJson, writeInHome } from './files.mjs'
import { orcaBotArgs } from './bot-names.mjs'
import { createOrca, execRunner, findOrca } from './orca.mjs'
import { JOB_PREFIX, claudeProjectDir } from './paths.mjs'
import { readState, updateState } from './state.mjs'
import { botCommandLine, botShell } from './platform.mjs'

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const TTL_MS = 24 * 3600000
const MAX_PAGES = 1000
export function isOwnerActor(actor, ownerAccountId) {
  return actor?.kind === 'owner' && (!Object.hasOwn(actor, 'person') ||
    (typeof ownerAccountId === 'string' && ownerAccountId.trim() !== '' &&
      actor.person?.accountId === ownerAccountId))
}

export function isAttributedOwnerActor(actor) {
  return actor?.kind === 'owner' && typeof actor.person?.accountId === 'string' && actor.person.accountId.trim() !== ''
}

export async function ownerAccountForEvents(orca, events) {
  if (!events.some(e => isAttributedOwnerActor(e?.actor))) return null
  try {
    const status = await orca.call(['auth', 'status'], { timeout: 3000 })
    return status?.state === 'signed-in' && typeof status.userId === 'string' && status.userId.trim() !== '' ? status.userId : null
  } catch {
    return null
  }
}
export const ITEM_BUTTON_GUIDANCE = 'Use the buttons on this card to answer.'
const APPROVAL_KINDS = new Set(['commented', 'answered'])

export class ApprovalError extends Error {}
class ClosedReviewError extends ApprovalError {}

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
  const id = readJson(join(home, 'bot.json'), {})?.id
  if (typeof id !== 'string' || !id) return { sessionId, chat: false, reason: 'bot.json has no id' }
  let chats
  try {
    chats = await (orca || defaultOrca(env)).botChats(id)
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
export async function itemHistory(orca, item) {
  const events = []
  const deadline = Date.now() + 20000
  let bytes = 0
  let after = null
  let snapshot
  const cursors = new Set()
  for (let page = 0; page < MAX_PAGES; page++) {
    if (Date.now() > deadline) throw new ApprovalError('item event read budget exceeded; approval refused')
    let r
    try {
      r = await orca.itemShow(item, after)
    } catch (err) {
      throw new ApprovalError(`could not read item #${item} to check the owner's approval: ${err && err.message}`)
    }
    if (!r || typeof r !== 'object' || !r.item || !Array.isArray(r.events)) throw new ApprovalError(`item #${item} gave no readable events`)
    snapshot ??= r.item
    bytes += Buffer.byteLength(JSON.stringify(r.events))
    if (bytes > 2 * 1024 * 1024) throw new ApprovalError('item event read budget exceeded; approval refused')
    events.push(...r.events)
    if (typeof r.nextCursor !== 'string' || !r.nextCursor) return { item: snapshot, events }
    if (cursors.has(r.nextCursor)) throw new ApprovalError('item event pagination repeated; approval refused')
    cursors.add(r.nextCursor)
    after = r.nextCursor
  }
  throw new ApprovalError(`item #${item} has more events than can be verified; approval refused`)
}

export async function itemEvents(orca, item) {
  return (await itemHistory(orca, item)).events
}

export function itemAsk(events, { question, legacyQuestion, context, legacyContext, olderContext, options, botId, sinceMs = 0, askId = null }) {
  if (typeof botId !== 'string' || !botId) return null
  const asks = events.filter(e => {
    const ask = e?.data?.ask
    const q = ask?.questions?.[0]
    return e?.actor?.kind === 'bot' && e.actor.botId === botId && e.kind === 'commented' &&
      Number(e.at) > sinceMs && typeof e.id === 'string' && (!askId || e.id === askId) &&
      ask && typeof ask.context === 'string' && [context.trim(), legacyContext?.trim(), olderContext?.trim()].includes(ask.context.trim()) && ask.questions?.length === 1 &&
      (q?.prompt === question || (legacyQuestion && q?.prompt === legacyQuestion)) && !q.multi &&
      JSON.stringify(q.options?.map(o => o.label)) === JSON.stringify(options)
  })
  return asks.at(-1) || null
}

export function latestItemAsk(events) {
  return events.reduce((latest, event) => event?.data?.ask && event.actor?.kind === 'bot' &&
    (!latest || Number(event.at) >= Number(latest.at)) ? event : latest, null)
}

export async function itemQuestionArgs(orca, questions) {
  const recommend = questions.some(q => q.recommended) && await orca.supportsFlag?.(['bot', 'item', 'set'], 'recommended')
  return questions.flatMap(q => ['--ask', q.prompt, ...q.options.flatMap(option => ['--option', option]),
    ...(recommend && q.recommended ? ['--recommended', String(q.recommended)] : [])])
}

export function boundItemAnswer(events, spec, matchesActor) {
  const ask = itemAsk(events, spec)
  if (!ask) return null
  let latest = null
  for (const e of events) {
    const answer = eventText(e)?.trim()
    if (matchesActor(e?.actor) && APPROVAL_KINDS.has(e.kind) && typeof e.id === 'string' &&
        Number(e.at) > Number(ask.at) && e.data?.answers === ask.id && spec.options.includes(answer)) {
      latest = newestItemAnswer(latest, { answer, askEvent: ask.id, event: e.id, at: new Date(Number(e.at)).toISOString() })
    }
  }
  return latest
}

export function newestItemAnswer(first, second) {
  if (!first || !second) return first ?? second
  const elapsed = Date.parse(second.at) - Date.parse(first.at)
  // Prefer Not now when timestamps cannot establish which choice came last.
  return elapsed > 0 || (elapsed === 0 && second.answer === 'Not now') ? second : first
}

export function resolveOwnerAnswer(ownerAccountId, findAnswer) {
  const answer = findAnswer(actor => isOwnerActor(actor, ownerAccountId))
  const unverified = ownerAccountId === null ? findAnswer(isAttributedOwnerActor) : null
  if (unverified && newestItemAnswer(answer, unverified) === unverified) return { answer: null, identityPending: true }
  return { answer, identityPending: false }
}

function approvalAnswer(events, phrase, sinceMs, challenge, matchesActor) {
  const button = challenge && boundItemAnswer(events, { ...challenge, sinceMs }, matchesActor)
  if (challenge?.buttonsOnly) return button
  let typed = null
  for (const e of events) {
    if (!matchesActor(e?.actor) || !APPROVAL_KINDS.has(e.kind) || typeof e.id !== 'string') continue
    const at = Number(e.at)
    if (Number.isFinite(at) && at > sinceMs && eventText(e)?.trim() === String(phrase)) {
      typed = newestItemAnswer(typed, { answer: 'Approve', event: e.id, at: new Date(at).toISOString() })
    }
  }
  return newestItemAnswer(button, typed)
}

async function readApprovalAnswer(orca, events, approval, challenge) {
  const ownerAccountId = await ownerAccountForEvents(orca, events)
  return resolveOwnerAnswer(ownerAccountId, matchesActor =>
    approvalAnswer(events, approval.phrase, approval.requestedAt, challenge, matchesActor))
}

export function defaultOrca(env = process.env, options) {
  return createOrca(execRunner(findOrca(env)), options)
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

export const itemInProgress = item => ['in_progress', 'in-progress', 'working'].includes(item?.status)

export const itemClosed = item => ['done', 'canceled'].includes(item?.status)

export async function finishItem(orca, number, note, expectedVersion) {
  const { item } = await orca.itemShow(number)
  if (itemClosed(item)) return
  if (!Number.isInteger(item?.version)) throw new ApprovalError('item version unavailable; refusing to close the item')
  if (expectedVersion !== undefined && item.version !== expectedVersion) return
  await orca.call(['bot', 'item', 'set', String(number), '--expected-version', String(item.version), '--status', ...(note ? ['canceled', '--reason', note] : ['done'])])
}

export async function finishGoalReview(orca, evidence) {
  if (evidence?.reviewItem) await finishItem(orca, evidence.item)
}

function abandonReview(home, env, [code, expected]) {
  updateState(home, s => {
    const { [code]: current, ...approvals } = s.approvals || {}
    if (!isDeepStrictEqual(current, expected)) throw new ApprovalError('the goal review changed; retry')
    return { ...s, approvals }
  }, env)
}

// Recover a review by its exact context link. An in-flight legacy challenge
// remains answerable on its original item, which may hold other decisions.
export async function goalReview({ legacyItem, title, legacyParams, ...args }) {
  const { home, env, orca, clock, verb, target, params, describe } = args
  const { sessionId } = await requireChat(home, env, { orca })
  const now = clock().getTime()
  const approvals = Object.entries(readState(home, env).approvals || {})
  const old = legacyItem && approvals.find(([, a]) => a?.action === `${verb}:${target}` &&
    a.session === sessionId && a.item === legacyItem && now - a.requestedAt < TTL_MS &&
    a.digest === digest({ params: legacyParams || params, item: legacyItem }))
  if (old) {
    try { return { item: legacyItem, ...await gate({ ...args, item: legacyItem, params: legacyParams || params, guardItem: true }) } }
    catch (error) {
      if (!(error instanceof ClosedReviewError)) throw error
      abandonReview(home, env, old)
    }
  }

  const botId = readJson(join(home, 'bot.json'), {}).id
  if (!botId) throw new ApprovalError('bot identity unavailable')
  const key = digest({ sessionId, verb, target, params })
  const token = randomUUID()
  updateState(home, s => {
    const leases = Object.fromEntries(Object.entries(s.goalReviewLeases || {}).filter(([, lease]) => lease.until > now))
    if (leases[key]) throw new ApprovalError('this goal review is already running; retry after its lease expires')
    return { ...s, goalReviewLeases: { ...leases, [key]: { token, until: now + 5 * 60000 } } }
  }, env)
  try {
    // A saved challenge can already have an answer on a done item. Let gate
    // verify its original events before considering any new item.
    const pending = Object.entries(readState(home, env).approvals || {}).find(([, a]) => a?.reviewKey === key && now - a.requestedAt < TTL_MS)
    const link = writeInHome(home, `mind/approvals/review-${key}.md`, describe + '\n', env)
    let item = pending?.[1].item
    const request = async () => {
      itemNumber(item)
      const result = await gate({ ...args, item, guardItem: true, reviewKey: key })
      if (result.deferred) await finishItem(orca, item)
      return { item, ...result }
    }
    if (pending) {
      try { return await request() }
      catch (error) {
        if (!(error instanceof ClosedReviewError)) throw error
        abandonReview(home, env, pending)
      }
    }
    const listed = await orca.call(['bot', 'item', 'list', ...orcaBotArgs(botId), '--link', link, '--limit', '2'])
    const open = listed.items?.filter(row => !itemClosed(row))
    if (!open || listed.nextCursor || open.length > 1) throw new ApprovalError('could not uniquely recover the goal review item')
    item = open[0]?.number
    if (!item) item = (await orca.call(['bot', 'item', 'add', '--title', title.slice(0, 200), '--description-file', link, '--done-means', 'The owner decides on this goal request.', '--link', link])).item?.number
    return await request()
  } finally {
    updateState(home, s => {
      if (s.goalReviewLeases?.[key]?.token !== token) return s
      const { [key]: _current, ...goalReviewLeases } = s.goalReviewLeases
      return { ...s, goalReviewLeases }
    }, env)
  }
}

function approvalChallenge(request, code, describe, sinceMs, botId) {
  const suffix = `\n\n${ITEM_BUTTON_GUIDANCE}`
  return {
    ...request, sinceMs, botId, legacyQuestion: `Approve this action (${code})?`,
    legacyContext: request.context.endsWith(suffix) ? request.context.slice(0, -suffix.length) : request.context,
    olderContext: approvalContext(code, describe),
  }
}

function needsApprovalRestore(history, challenge) {
  if (!itemInProgress(history.item)) return false
  const posted = itemAsk(history.events, challenge)
  return posted && latestItemAsk(history.events)?.id === posted.id
}

export async function restoreApprovalCards(home, orca, env, now, hasTime, write) {
  const errors = []
  let due = false
  const botId = readJson(join(home, 'bot.json'), {})?.id
  const state = readState(home, env)
  const pending = Object.entries(state.approvals || {}).filter(([, a]) => a?.describe && !a.deferred && now - a.requestedAt < TTL_MS)
  const cursorKey = write ? 'approvalRestoreCursor' : 'approvalProbeCursor'
  const offset = pending.findIndex(([code]) => code === state[cursorKey]) + 1
  let checked
  for (const [code, a] of [...pending.slice(offset), ...pending.slice(0, offset)]) {
    if (!hasTime()) break
    checked = code
    // Only re-display an existing approval. This path cannot consume it.
    try {
      const history = await itemHistory(orca, a.item)
      if (!itemInProgress(history.item) || !Number.isInteger(history.item.version)) continue
      const request = approvalRequest(home, env, a.item, code, a.phrase, a.describe, a.requestedAt, false)
      const challenge = { ...approvalChallenge(request, code, a.describe, a.requestedAt, botId), buttonsOnly: a.buttonsOnly }
      if (!needsApprovalRestore(history, challenge)) continue
      const { answer, identityPending } = await readApprovalAnswer(orca, history.events, a, challenge)
      if (answer || identityPending) continue
      due = true
      if (!write) break
      const args = await itemQuestionArgs(orca, [{ prompt: request.question, options: request.options, recommended: 1 }])
      if (!isDeepStrictEqual(readState(home, env).approvals?.[code], a)) continue
      const file = writeInHome(home, `mind/approvals/${code}.md`, request.context + '\n', env)
      await orca.call(['bot', 'item', 'set', String(a.item), '--expected-version', String(history.item.version),
        '--status', 'needs-you', '--comment-file', file, ...args])
    } catch (error) {
      errors.push(`Could not restore approval item #${a.item}: ${error.message}`)
    }
  }
  if (checked && checked !== state[cursorKey]) {
    updateState(home, current => ({ ...current, [cursorKey]: checked }), env)
  }
  return { due, errors }
}

// Gate one action. verb and target name it for the owner; params are everything the
// approval covers (a change in any of them needs a new approval); item is the
// Orca item the owner answers on. Returns { approved: true, evidence } or
// { approved: false, phrase, expires_at, ask } for a challenge.
export async function gate({ home, env = process.env, clock = () => new Date(), orca = null, item, verb, target, params, describe, commit = null, pins = [], guardItem = false, reviewKey = null, buttonOnly = false, buttonsOnly = buttonOnly }) {
  const cli = orca || defaultOrca(env)
  const ctx = await requireChat(home, env, { orca: cli })
  const n = itemNumber(item)
  const action = `${verb}:${target}`
  const dg = digest({ params, item: n })
  const now = clock().getTime()
  const requestFor = (code, phrase, description, requestedAt) => approvalRequest(home, env, n, code, phrase, description, requestedAt, true, buttonsOnly)
  const display = async (request, shown = null, repost = false) => {
    let version
    if (guardItem || repost) {
      const item = shown || (await cli.itemShow(n)).item
      if (itemClosed(item)) throw new ClosedReviewError('the review item is closed')
      if (!Number.isInteger(item?.version)) throw new ApprovalError('item version unavailable; refusing an unguarded ask')
      version = item.version
    }
    const { file, question, options, shell, ...rest } = request
    const args = ['bot', 'item', 'set', String(n), ...(version === undefined ? [] : ['--expected-version', String(version)]), '--status', 'needs-you', '--comment-file', file,
      ...await itemQuestionArgs(cli, [{ prompt: question, options, recommended: 1 }])]
    if (repost) {
      await cli.call(args)
      return { ...rest, question, options, shell, ask: 'The approval is back in Needs you. Use the buttons on the card.' }
    }
    return { ...rest, question, options, shell, command: botCommandLine(args, shell) }
  }
  const state = readState(home, env)
  const matches = a => a && a.action === action && a.digest === dg && a.session === ctx.sessionId && a.item === n
  const matching = Object.entries(state.approvals || {}).filter(([, a]) => matches(a))
  const pending = matching.find(([, a]) => now - a.requestedAt < TTL_MS)
  if (pending) {
    const [code, a] = pending
    const description = a.describe || describe
    const request = requestFor(code, a.phrase, description, a.requestedAt)
    // An in-flight ask posted before expiry was shown still binds to its code.
    const challenge = { ...approvalChallenge(request, code, description, a.requestedAt, readJson(join(home, 'bot.json'), {})?.id), buttonsOnly }
    const history = await itemHistory(cli, n)
    const { answer: hit, identityPending } = await readApprovalAnswer(cli, history.events, a, challenge)
    if (hit?.answer === 'Not now') {
      updateState(home, s => s.approvals?.[code] ? ({ ...s, approvals: { ...s.approvals, [code]: { ...s.approvals[code], deferred: true } } }) : s, env)
      return { approved: false, ...(guardItem ? { deferred: true } : {}), ...(buttonsOnly ? {} : { phrase: a.phrase }), ask: 'The owner chose Not now. Do not repeat this approval request today.' }
    }
    if (hit) {
      let consumed = false
      updateState(
        home,
        (s) => {
          const approvals = { ...(s.approvals || {}) }
          consumed = Object.hasOwn(approvals, code)
          if (consumed) delete approvals[code]
          const next = { ...s, approvals }
          const evidence = { phrase: a.phrase, item: n, event: hit.event, askEvent: hit.askEvent ?? null, at: hit.at, session: ctx.sessionId, ...(reviewKey ? { reviewItem: true } : {}) }
          return consumed && commit ? commit(next, evidence, history.item) : next
        },
        env,
      )
      if (!consumed) throw new ApprovalError('that approval was already used; ask again')
      return { approved: true, evidence: { phrase: a.phrase, item: n, event: hit.event, askEvent: hit.askEvent ?? null, at: hit.at, session: ctx.sessionId, ...(reviewKey ? { reviewItem: true } : {}) } }
    }
    if (a.deferred) return { approved: false, ...(guardItem ? { deferred: true } : {}), ...(buttonsOnly ? {} : { phrase: a.phrase }), ask: 'The owner chose Not now. Do not repeat this approval request today.' }
    if (identityPending) {
      return {
        approved: false, owner_identity_pending: true, expires_at: request.expires_at,
        ask: 'Orca could not verify the account on the existing reply. Retry this approval after the host sign-in is available.',
      }
    }
    if (needsApprovalRestore(history, challenge)) {
      return display(request, history.item, true)
    }
    return display(request, history.item)
  }
  const expired = matching.findLast(([, a]) => now - a.requestedAt >= TTL_MS) ||
    state.expiredApprovals?.findLast(([, a]) => matches(a))
  const reason = expired && `The earlier approval (${expired[0]}) expired at ${approvalExpiry(expired[1].requestedAt)}. The owner must approve again.`
  // The item must be readable before a challenge is issued (fail closed).
  await itemHistory(cli, n)
  let code, phrase
  updateState(
    home,
    (s) => {
      do { code = newCode() } while (Object.hasOwn(s.approvals || {}, code) || code === expired?.[0])
      phrase = `approve ${verb} ${target} ${code}`
      const approvals = {}
      // Explanations only. Never retain phrases, pins or authority to approve.
      const history = [...(s.expiredApprovals || [])]
      for (const [k, a] of Object.entries(s.approvals || {})) {
        if (!a) continue
        if (now - a.requestedAt < TTL_MS) approvals[k] = a
        else if (Number.isFinite(a.requestedAt)) {
          const { action, digest, session, item, requestedAt } = a
          history.push([k, { action, digest, session, item, requestedAt }])
        }
      }
      approvals[code] = { action, digest: dg, session: ctx.sessionId, item: n, phrase, describe, requestedAt: now, ...(buttonsOnly ? { buttonsOnly } : {}), ...(reviewKey ? { reviewKey } : {}), ...(pins.length ? { pins: [...new Set(pins)] } : {}) }
      return { ...s, approvals, expiredApprovals: history.filter(([, a]) => !matches(a)).slice(-64) }
    },
    env,
  )
  return display({ ...requestFor(code, phrase, describe, now), ...(reason ? { reason } : {}) })
}

function approvalExpiry(requestedAt) {
  return new Date(requestedAt + TTL_MS).toISOString()
}

function approvalContext(code, describe) {
  return `Approval ${code}: ${describe}`
}

function approvalRequest(home, env, item, code, phrase, describe, requestedAt, write = true, buttonsOnly = false) {
  const question = 'Approve this action?'
  const expires_at = approvalExpiry(requestedAt)
  const context = `${approvalContext(code, describe)}\n\nThis approval expires at ${expires_at} (UTC).\n\n${ITEM_BUTTON_GUIDANCE}`
  const options = ['Approve', 'Not now']
  const shell = botShell()
  const file = write ? writeInHome(home, `mind/approvals/${code}.md`, context + '\n', env) : null
  return { approved: false, ...(buttonsOnly ? {} : { phrase }), question, context, expires_at, options, file, shell, ask: `Post this item ask with buttons by running the returned command. Then call this tool with the same arguments after the owner answers. The card takes answers through its buttons. If a chat reply moves it out of Needs you, call this tool again to restore it. ${buttonsOnly ? '' : `Typed fallback: comment on item #${item} with exactly this line: ${phrase}. `}Never answer for the owner.` }
}
