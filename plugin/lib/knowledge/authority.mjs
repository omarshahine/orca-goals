// Knowledge authority (M0 spike, docs/design/knowledge.md section 4).
//
// decide() answers one question: may this caller perform this operation on
// this bot's Knowledge? It reads only facts the host adapter gathered at launch
// and from Orca, never anything the caller supplied, and fails closed.
//
// Facts (host.mjs builds them):
//   launch:   { bot, botId } from the MCP launch (--bot) and that bot's bot.json
//   provider: the bot's agent family from bot.json (claude, codex, copilot)
//   session:  { id, source, chat, background, reason } from the launch
//             environment, checked against the bot's own transcripts or chats
//   run:      { state: 'none'|'bound'|'unknown', id?, automationId?, trigger?, reason? }
//             whether an Orca automation run of this bot owns the session
//   audience: { verified, kind: 'owner-private'|'group'|null, reason }
//             Orca exposes no trusted audience today, so verified is false
//   receipts: owner-approved receipts (policy.mjs validateReceipt)
//
// Pure domain code: no imports outside lib/knowledge.
import { OPERATIONS, PolicyError, validateReceipt } from './policy.mjs'

const deny = (reason, extra = {}) => ({ allowed: false, reason, ...extra })
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

// A receipt that binds exactly this caller, or why it does not.
export function receiptMatch(receipt, facts, operation, now) {
  try { validateReceipt(receipt) } catch (err) { return { ok: false, reason: `malformed receipt: ${err.message}` } }
  // Everything that decides whether this receipt is even for this caller comes
  // first; only an otherwise matching, current receipt can report a provider
  // change.
  if (receipt.bot_id !== facts.launch?.botId) return { ok: false, reason: 'receipt is for another bot' }
  if (receipt.session_id !== facts.session?.id) return { ok: false, reason: 'receipt is for another session' }
  if (!receipt.operations.includes(operation)) return { ok: false, reason: `receipt does not cover ${operation}` }
  const t = now instanceof Date ? now.getTime() : NaN
  if (!Number.isFinite(t)) return { ok: false, reason: 'current time unreadable' }
  const approved = Date.parse(receipt.approved_at)
  const expires = Date.parse(receipt.expires_at)
  if (!Number.isFinite(approved) || !Number.isFinite(expires)) return { ok: false, reason: 'receipt time window unreadable' }
  if (approved > t) return { ok: false, reason: 'receipt is dated in the future' }
  if (expires <= t) return { ok: false, reason: 'receipt expired' }
  if (receipt.kind === 'session') {
    if (facts.run?.state === 'bound') return { ok: false, reason: 'a session receipt does not cover an automation run' }
    if (facts.run?.state !== 'none') return { ok: false, reason: 'cannot rule out an automation run' }
    if (!facts.session.chat) return { ok: false, reason: 'a session receipt covers only an owner chat' }
  } else if (facts.run?.state !== 'bound' || facts.run.id !== receipt.run_id) return { ok: false, reason: 'receipt is for another automation run' }
  if (receipt.provider !== facts.provider) return { ok: false, reason: 'provider changed since the owner approved; renewed approval required', providerChanged: true }
  return { ok: true }
}

// { allowed, basis?, reason } for one request. request.bot is optional and
// exists only to prove cross-bot requests are refused; no tool accepts it.
export function decide(facts, request, now = new Date()) {
  const operation = request?.operation
  if (!Object.hasOwn(OPERATIONS, operation)) return deny(`unknown operation: ${operation}`)
  if (!facts?.launch?.bot || !facts.launch.botId) return deny('launch bot identity unavailable; Knowledge refuses unknown callers')
  if (request.bot !== undefined && !same(request.bot, facts.launch.bot)) return deny('cross-bot access is refused; a bot reaches only its own Knowledge')
  if (!OPERATIONS[operation].content) return { allowed: true, basis: 'launch', reason: 'metadata only; bound to the launch bot' }

  const session = facts.session || {}
  if (!session.id) return deny(`unknown caller: ${session.reason || 'no session identity from the launch'}`)
  if (facts.audience?.kind === 'group') return deny('group or shared audience; Knowledge content stays out of shared conversations')
  if (facts.audience?.verified && facts.audience.kind !== 'owner-private') return deny('audience is not the owner alone')

  if (!facts.provider) return deny('provider unknown: bot.json names no agent, so no approval can be pinned to it')
  let providerChanged = false
  const misses = []
  for (const receipt of facts.receipts || []) {
    const match = receiptMatch(receipt, facts, operation, now)
    if (match.ok) return { allowed: true, basis: `owner-${receipt.kind}-receipt`, reason: `owner approved this ${receipt.kind} on item #${receipt.item}` }
    if (match.providerChanged) providerChanged = true
    misses.push(match.reason)
  }
  if (providerChanged) return deny('provider changed since the owner approved; renewed approval required')

  if (facts.run?.state === 'bound') return deny(`automation run (${facts.run.trigger || 'unknown trigger'}) without an owner-approved run receipt`)
  if (session.background) return deny(session.reason || 'background run without an owner-approved run receipt')
  if (facts.run?.state !== 'none') return deny(`cannot rule out an automation run: ${facts.run?.reason || 'run history unavailable'}`)
  if (!session.chat) return deny(session.reason || 'not one of this bot\'s chats')
  if (facts.audience?.verified && facts.audience.kind === 'owner-private') return { allowed: true, basis: 'audience', reason: 'host-verified private owner chat' }
  return deny(`no trusted audience for this chat; an owner-approved session receipt is required${misses.length ? ` (${[...new Set(misses)].slice(0, 3).join('; ')}${new Set(misses).size > 3 ? `; ${new Set(misses).size - 3} more` : ''})` : ''}`)
}

// The authority summary knowledge_status reports: what is bound, what is not,
// and the decision for each content operation. No corpus content.
export function authoritySummary(facts, now = new Date()) {
  const ops = Object.keys(OPERATIONS).filter(op => OPERATIONS[op].content)
  return {
    bot: { name: facts.launch?.bot || null, bound: Boolean(facts.launch?.botId), source: 'launch --bot and bot.json' },
    provider: { pinned: facts.provider || null, source: 'bot.json agent' },
    session: { id: facts.session?.id || null, source: facts.session?.source || null, chat: Boolean(facts.session?.chat), background: Boolean(facts.session?.background), ...(facts.session?.reason ? { reason: facts.session.reason } : {}) },
    run: { state: facts.run?.state || 'unknown', ...(facts.run?.trigger ? { trigger: facts.run.trigger } : {}), ...(facts.run?.reason ? { reason: facts.run.reason } : {}) },
    audience: { verified: Boolean(facts.audience?.verified), kind: facts.audience?.kind || null, reason: facts.audience?.reason || null },
    owner_receipts: (facts.receipts || []).length,
    decisions: Object.fromEntries(['status', ...ops].map(op => {
      const d = decide(facts, { operation: op }, now)
      return [op, { allowed: d.allowed, ...(d.basis ? { basis: d.basis } : {}), reason: d.reason }]
    })),
  }
}

export { PolicyError }
