import { checkCoverage, existingWork, excludeParent, excludeReviewItem } from './existing-work.mjs'
import { snoozeWakeName, syncWakes } from './wakes.mjs'
import { maintainIdeas, lookupIdea, IDEA_RETENTION, ideaAnswerDeadline, markGoalIdeasClosed, refreshGoalIdeas, readArchivedIdeaDecision, ideaRetirementCutoff } from './idea-lifecycle.mjs'
// Durable owner decisions. Ordinary slots are spent only after Orca confirms
// the ask. Approval asks have separate receipts; retries recover by file link.
import { answeredDecisionAsk, decisionItem, historicalGoalItem } from './decision-items.mjs'
import { deliveryAwake, deliveryFull, deliveryClock, deliveryPolicy, spendDelivery } from './delivery-policy.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { finishItem, ITEM_BUTTON_GUIDANCE, itemAsk, itemClosed, itemEvents, itemHistory, itemInProgress, itemQuestionArgs, latestItemAsk, newestItemAnswer, ownerAccountForEvents, boundItemAnswer, resolveOwnerAnswer, restoreApprovalCards } from './approval.mjs'
import { readJson, readText, writeInHome } from './files.mjs'
import { GuardError, resolveWritable } from './guard.mjs'
import { botIdIn, localDate } from './paths.mjs'
import { readState, updateState } from './state.mjs'
import { parseDoc } from './frontmatter.mjs'
import { pruneClosedGoalHealth } from './health.mjs'
import { botShell, psq, shq } from './platform.mjs'
import { botArgs, botIdArgs, orcaBotArgs } from './bot-names.mjs'
import { memoryEvidenceReader } from './memory.mjs'
import { reportBase, saveDayReport } from './reports.mjs'
import { collectWork } from './work.mjs'
import { hasNewEvidence, readSuggestionItems, retirementEvidence, suggestionConflict, suggestionKey, usesOwnerVoice } from './suggestion-state.mjs'
import { DECISIONS, materialize, proposalStatus, proposalStatusFile } from './tools/proposals.mjs'

const LEASE_MS = 5 * 60000
const RECOVERY_ATTEMPTS = 3
const RETRY_MS = 5 * 60000
const WEEK_MS = 7 * 86400000
const PRIORITY = { repair: 4, lead: 3, proposal: 2, retirement: 5, idea: 0 }
export const approvalDecision = entry => entry?.kind === 'retirement' && entry.source?.kind === 'retirement'
const byPriority = (a, b) => Number(approvalDecision(b)) - Number(approvalDecision(a)) || b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
const hash = text => createHash('sha256').update(text).digest('hex')
export const leadSnapshot = lead => JSON.stringify([lead.statement, lead.kind, lead.confidence, lead.evidence, lead.confirmIf, lead.rejectIf, lead.status])
const bodyPath = id => `mind/inbox/${id}.md`

const mutedForDelivery = (state, entry) => entry.source?.kind !== 'lead' && entry.kind !== 'retirement' && entry.goal && (state.goals?.[entry.goal]?.muted === true || entry.kind === 'idea' && state.goals?.[entry.goal]?.status === 'paused')

export function sourceCurrent(home, state, entry, env, now, forAnswer = false, ignoreLeadSnooze = false) {
  // Legacy unlinked Ideas can still receive answers to already-posted asks.
  if (!forAnswer && (entry.kind === 'idea' || entry.source?.kind === 'idea') && !entry.goal) return false
  if (!forAnswer && entry.source?.kind !== 'lead' && entry.goal && entry.kind !== 'retirement') {
    const goal = state.goals?.[entry.goal]
    if (!goal || !['active', 'paused'].includes(goal.status)) return false
  }
  const source = entry.source
  if (!source) return true
  if (source.kind === 'idea') {
    const idea = lookupIdea(home, state, source.id)
    if (!idea || idea.snapshot !== source.snapshot) return false
    if (forAnswer) return ['open', 'expired', 'closed', 'stale'].includes(idea.status)
    const lastSignal = Math.max(idea.createdAt, Date.parse(entry.answer?.at || '') || 0)
    return idea.status === 'open' && now.getTime() - lastSignal < IDEA_RETENTION.unansweredMs
  }
  if (source.kind === 'lead') {
    const lead = state.leads?.[source.id]
    return Boolean(lead && lead.status === 'open' && ['medium', 'high'].includes(lead.confidence) &&
      leadSnapshot(lead) === source.snapshot && (ignoreLeadSnooze || !lead.snoozeUntil || lead.snoozeUntil <= now.getTime()))
  }
  if (source.kind === 'proposal') {
    let text
    try {
      const path = resolveWritable(home, source.path, env)
      text = forAnswer ? readFileSync(path, 'utf8') : readText(path, null)
    }
    catch (err) {
      // The guard can identify a non-directory ancestor before fs reports ENOTDIR.
      if (['ENOENT', 'ENOTDIR'].includes(err.code) || err instanceof GuardError && err.message.startsWith('not a folder:')) return false
      throw err
    }
    if (text === null) return false
    const record = state.proposals?.[source.key]
    if (source.key.startsWith('skills/') && record?.payloadHash) {
      const name = source.key.slice(7)
      const live = readText(join(home, 'skills', name, 'SKILL.md'), null)
      const candidate = readText(join(home, 'proposals/skills', name, 'SKILL.md'), '')
      if (hash(candidate) !== record.payloadHash || (live === null ? null : hash(live)) !== record.baseHash && (live === null || hash(live) !== record.payloadHash)) return false
    }
    return hash(text) === source.snapshot && (state.proposals?.[source.key]?.status || /^status:\s*(\w+)/m.exec(text)?.[1]) === 'proposed'
  }
  if (source.kind === 'retirement') {
    const goal = state.goals?.[source.slug]
    const doc = readText(join(home, 'goals', source.slug, 'GOAL.md'), null)
    return Boolean(goal?.status === 'active' && goal.retirementEpoch === source.epoch && goal.checkin === source.schedule && doc !== null && hash(doc) === source.goalHash && retirementThreshold(doc) === source.threshold && goal.quietCadences >= source.threshold)
  }
  // Memory removals are no longer owner decisions; legacy 'forget' entries go stale unsent.
  return false
}

function decisionId(state, identity) {
  let id = hash(identity).slice(0, 32)
  // Quarantine retains the old post for health/audit but cannot suppress its source forever.
  for (let retry = 1; state.inbox?.[id]?.status === 'unrecoverable'; retry++) id = hash(`${identity}:retry:${retry}`).slice(0, 32)
  return id
}

export function enqueueDecision(home, input, env = process.env, now = new Date()) {
  if (!Object.hasOwn(PRIORITY, input.kind)) throw new Error('unknown inbox kind')
  for (const [field, max] of [['subject', 200], ['body', 4000]]) {
    if (typeof input[field] !== 'string' || !input[field].trim() || input[field].length > max) throw new Error(`inbox ${field} is required (maximum ${max})`)
  }
  const state = readState(home, env)
  if (input.goal !== undefined && (typeof input.goal !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.goal) || !Object.hasOwn(state.goals || {}, input.goal))) throw new Error('inbox goal must name an existing goal')
  const goal = input.goal || null
  const identity = input.identity || JSON.stringify([input.kind, input.source || null, input.subject.trim(), input.body.trim()])
  const id = decisionId(state, identity)
  const existing = state.inbox?.[id]
  if (existing) return { ...(goal ? linkDecisionGoal(home, existing.id, goal, env) : existing), enqueued: false }
  const entry = { id, kind: input.kind, source: input.source || null, subject: input.subject.trim(), body: input.body.trim(), status: 'pending', createdAt: now.getTime(), priority: PRIORITY[input.kind], ...(goal ? { goal } : {}) }
  let enqueued = false
  updateState(home, s => {
    enqueued = !s.inbox?.[id]
    if (!enqueued) return s
    return { ...s, inbox: { ...(s.inbox || {}), [id]: entry } }
  }, env)
  writeInHome(home, bodyPath(id), contextFor(entry) + '\n', env)
  const saved = readState(home, env).inbox[id]
  return { ...(goal && saved.goal !== goal ? linkDecisionGoal(home, id, goal, env) : saved), enqueued }
}

// Existing cards are references. Only enqueueDecision can assign a goal at creation.
export function linkDecisionGoal(home, id, goal, env = process.env) {
  const state = readState(home, env)
  const entry = state.inbox?.[id]
  const current = typeof goal === 'string' && Object.hasOwn(state.goals || {}, goal) ? state.goals[goal] : null
  if (!entry) return { id, linkWarning: `Suggestion ${id} is unavailable; reference from goal ${goal} was skipped.` }
  if (!current) return { ...entry, linkWarning: `Suggestion ${id}: unknown goal ${goal}; reference skipped.` }
  if (entry.goal === goal) return entry
  if (entry.goal) return { ...entry, linkWarning: `Suggestion ${id} belongs to goal ${entry.goal}; goal ${goal} keeps it as a reference without moving its ask.` }
  return { ...entry, linkWarning: `Suggestion ${id} is a reference for ${current.status === 'closed' ? 'closed ' : ''}goal ${goal}; it stays in the global inbox (${entry.status}).` }
}

export function enqueueLead(home, lead, env = process.env, now = new Date()) {
  if (lead?.status !== 'open' || typeof lead.id !== 'string' || typeof lead.statement !== 'string' || !lead.statement ||
      !['medium', 'high'].includes(lead.confidence) || !Array.isArray(lead.evidence) || !lead.evidence.length || !lead.evidence.every(e => typeof e === 'string')) return null
  const state = readState(home, env)
  const retired = state.retiredSuggestions?.[`lead:${lead.id}`]
  if (!hasNewEvidence(retired, lead.evidence, now)) return state.inbox?.[retired.decision] || null
  const entry = enqueueDecision(home, { kind: 'lead', subject: lead.statement.slice(0, 200), body: `Possible standing goal: ${lead.statement}\n\nWhy: ${lead.evidence[0]}\n\nYes confirms the lead for discussion; it does not create or run a goal.`, source: { kind: 'lead', id: lead.id, snapshot: leadSnapshot(lead) } }, env, now)
  if (lead.snoozeUntil > now.getTime()) updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], snoozeUntil: lead.snoozeUntil } } }), env)
  return entry
}

// Follow prior retries so a proposal file can name the receipt it replaces.
const proposalIdentity = body => `proposal:${hash(body.trim())}`

function coreProposalSlot(state, base) {
  let identity = base
  let previous = state.inbox?.[decisionId(state, identity)]
  while (previous?.status === 'closed' && previous.deliverySkip) {
    const next = `${base}:after:${previous.id}`
    const successor = state.inbox?.[decisionId(state, next)]
    if (!successor) return { identity: next, receipt: previous }
    identity = next
    previous = successor
  }
  return { identity }
}

export function coreProposalRetry(home, body, env) {
  return coreProposalSlot(readState(home, env), proposalIdentity(body)).receipt?.id
}

export function enqueueProposal(home, path, key, env = process.env, now = new Date()) {
  const text = readText(resolveWritable(home, path, env), null)
  if (text === null) return null
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
  const skill = key.startsWith('skills/') ? key.slice(7) : null
  const evidence = skill && /^## Evidence it repeats\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(body)?.[1]
  const snapshot = hash(text)
  const payloadHash = skill && parseDoc(text).data.payload_hash
  const legacyIdentity = proposalIdentity(body)
  const state = readState(home, env)
  const legacy = skill && state.inbox?.[hash(legacyIdentity).slice(0, 32)]
  let identity = payloadHash ? `proposal:${key}:${payloadHash}:${snapshot}` : legacyIdentity
  if (!skill) {
    const slot = coreProposalSlot(state, legacyIdentity)
    // The retry marker is written with the proposal, so a later inbox scan
    // can resume an interrupted write without reopening older copies.
    if (slot.receipt && parseDoc(text).data.inbox_retry_after !== `decision:${slot.receipt.id}`) return slot.receipt
    identity = slot.identity
  }
  if (legacy?.source?.snapshot === snapshot && legacy.status !== 'unrecoverable') return legacy
  return enqueueDecision(home, {
    kind: 'proposal',
    subject: skill ? `Review the ${skill} skill` : 'Review a proposed change',
    body: body.slice(0, 3900) || 'Review the proposed change.',
    identity,
    source: { kind: 'proposal', path, key, snapshot, ...(payloadHash ? { payloadHash } : {}), ...(evidence ? { evidence: evidence.trim().split('\n') } : {}) },
  }, env, now)
}

export function seedLeadInbox(home, env = process.env, now = new Date()) {
  for (const lead of Object.values(readState(home, env).leads || {})) enqueueLead(home, lead, env, now)
}

function retirementThreshold(doc) {
  const value = parseDoc(doc).data.retire_after_no_change ?? 5
  const number = Number(value)
  return Number.isInteger(number) && number >= 1 && number <= 365 ? number : 0
}

export function seedRetirementInbox(home, env = process.env, now = new Date()) {
  for (const [slug, goal] of Object.entries(readState(home, env).goals || {})) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || goal.status !== 'active' || !goal.checkin) continue
    const doc = readText(join(home, 'goals', slug, 'GOAL.md'), null)
    if (doc === null) continue
    const threshold = retirementThreshold(doc)
    if (!threshold || goal.quietCadences < threshold || goal.quietGoalHash !== hash(doc)) continue
    const source = { kind: 'retirement', slug, epoch: goal.retirementEpoch, threshold, goalHash: hash(doc), schedule: goal.checkin }
    enqueueDecision(home, { kind: 'retirement', source, identity: `retirement:${JSON.stringify(source)}`, subject: `Stop ${goal.title || slug}?`.slice(0, 200), body: `The last ${goal.quietCadences} scheduled checks found no change. Approve stops this goal and removes its scheduled check-in. Its files stay as a record. Not now keeps it active and snoozes this question for seven days.` }, env, now)
  }
}

const GENERIC_SUBJECT_WORDS = new Set('this that these those it its everything anything something nothing all any some other our my their his her your the a an owner work working project projects task tasks idea ideas thing things stuff activity activities development effort efforts plan plans initiative initiatives one ones same each every both either neither another such many much few several current ongoing existing new old whole entire general everyday regular daily personal professional'.split(' '))

// Only explicit pause/park statements suppress delivery. Memory is data, never approval.
export function pausedSubjects(home, env = process.env, now = new Date()) {
  const texts = [{ text: readText(join(home, 'MEMORY.md'), ''), date: 0 }]
  const dateOf = value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0
  const walk = (dir, depth = 0) => {
    if (depth > 4 || !existsSync(dir)) return
    let files
    try { files = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const f of files.sort((a, b) => a.name.localeCompare(b.name))) {
      if (f.isDirectory()) walk(join(dir, f.name), depth + 1)
      else if (f.isFile() && f.name.endsWith('.md')) {
        const path = join(dir, f.name)
        texts.push({ text: readText(path, ''), date: dateOf(relative(join(home, 'memory'), path).match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0]) })
      }
    }
  }
  walk(join(home, 'memory'))
  const state = readState(home, env)
  try {
    const readClaim = memoryEvidenceReader(state, now)
    texts.push(...Object.keys(state.memoryBank?.claims || {}).map(id => readClaim(id)).filter(c => c && /^(?:owner(?::|$)|owner-chat:)/.test(c.scope)).map(c => ({ text: c.text, date: dateOf(c.date) })))
  } catch { /* Keep file evidence when the bank cannot be read. */ }
  const subjects = new Map()
  for (const record of texts) for (const raw of record.text.split('\n')) {
    let line = raw.replace(/^\s*[-*]\s*/, '').replace(/\s*\[memory:[^\]]*\]/g, '').trim()
    const dated = /^(\d{4}-\d{2}-\d{2})\b[: ]*/.exec(line)
    const date = dated ? dateOf(dated[1]) : record.date
    if (dated) line = line.slice(dated[0].length)
    // Keep dots in versions and domains. A sentence-ending dot needs a space
    // followed by a capital, or the end of the line.
    for (const sentence of line.split(/\.\s+(?=[A-Z])|\.(?=\s*$)|[!?;]\s*/u)) {
      const owner = /^the owner (?:has )?(pause|paused|parked|resumed|unpaused|restarted)\s+(.+)$/i.exec(sentence.trim())
      const statement = /^(.+?)\s+(?:(?:is|remains|has been|has)\s+)?(pause|paused|parked|resumed|unpaused|picked up again|restarted|active)$/i.exec(sentence.trim())
      if (!owner && !statement) continue
      const subject = plain(owner ? owner[2] : statement[1]).replace(/^(?:the |project )/i, '').toLowerCase()
      if (subject.length < 3 || !subject.split(/[^\p{L}\p{N}]+/u).some(word => word.length >= 3 && !GENERIC_SUBJECT_WORDS.has(word))) continue
      const held = /^(?:pause|paused|parked)$/i.test(owner ? owner[1] : statement[2])
      // Dated records outrank undated notes; line order breaks equal-date ties.
      if (date >= (subjects.get(subject)?.date ?? -1)) subjects.set(subject, { date, held })
    }
  }
  return [...subjects].filter(([, value]) => value.held).map(([subject]) => subject)
}

function heldByMemory(entry, subjects) {
  const text = ` ${plain(`${entry.subject} ${entry.body}`).toLowerCase()} `
  return suggestion(entry) && subjects.some(subject => new RegExp(`(?:^|\\W)${subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|\\W)`, 'u').test(text))
}

// Only pending cards that can become eligible again belong in a deferred report.
export function deferredDecisions(home, env = process.env, now = new Date(), subjects = pausedSubjects(home, env, now)) {
  return deferredSummary(home, env, now, subjects).deferred
}

export function deferredSummary(home, env, now, subjects) {
  const state = readState(home, env)
  const pending = Object.values(state.inbox || {}).filter(e => e.status === 'pending' &&
    sourceCurrent(home, state, e, env, now, false, e.snoozeUntil > now.getTime()))
  const deferred = pending.filter(suggestion).flatMap(e => {
    const snoozed = e.snoozeUntil > now.getTime()
    const reason = snoozed ? 'Snoozed until ' + new Date(e.snoozeUntil).toISOString()
      : heldByMemory(e, subjects) ? 'Subject paused or parked in owner memory'
      : mutedForDelivery(state, e) ? 'You paused or muted this goal' : null
    return reason ? [{ subject: shortHeadline(e.subject), reason }] : []
  })
  return { deferred, allHeld: pending.length > 0 && deferred.length === pending.length }
}

export function pendingDecisions(home, env = process.env, now = new Date(), subjects = pausedSubjects(home, env, now)) {
  return pendingDecisionsFromState(home, readState(home, env), env, now, subjects)
}

export function pendingDecisionsFromState(home, state, env, now, subjects = pausedSubjects(home, env, now)) {
  return Object.values(state.inbox || {}).filter(entry => entry.status === 'pending' && !heldByMemory(entry, subjects) && !entry.posting && !(entry.recoveryError?.retryAt > now.getTime()) &&
    (!entry.snoozeUntil || entry.snoozeUntil <= now.getTime()) && sourceCurrent(home, state, entry, env, now) && !mutedForDelivery(state, entry))
    .sort(byPriority)
}

function canDeliver(home, state, entry, now) { return approvalDecision(entry) || !deliveryFull(home, state, now) }
function recordDelivery(home, state, entry, receipt, now) {
  if (!approvalDecision(entry)) return spendDelivery(state, receipt, now, home)
  return { ...state, approvalDeliveries: [...(state.approvalDeliveries || []).filter(r => r.askEvent !== receipt.askEvent && Date.parse(r.at) >= now.getTime() - 32 * 86400000), { ...receipt, category: 'approval' }].slice(-128) }
}

export function deliveryDue(home, env = process.env, now = new Date(), subjects = pausedSubjects(home, env, now)) {
  const state = readState(home, env)
  return deliveryAwake(state, now) && !state.paused &&
    !(state.deliveryReservation?.until > now.getTime()) && (pendingDecisions(home, env, now, subjects).some(e => canDeliver(home, state, e, now)) || Object.values(state.inbox || {}).some(e => e.posting && ['pending', 'stale'].includes(e.status) && (!e.recoveryError || e.recoveryError.retryAt <= now.getTime())))
}

export function deliveryCommand(home, bot, reservation, env = process.env) {
  const shell = botShell()
  const argv = [readState(home, env).nodePath || process.execPath, join(home, 'mind/bin/deliver.mjs'), ...botArgs(bot), ...botIdArgs(botIdIn(home)), '--token', reservation.token]
  return { shell, command: (shell === 'powershell' ? '& ' : '') + argv.map(shell === 'powershell' ? psq : shq).join(' ') }
}

export function prepareDelivery(home, env = process.env, now = new Date(), subjects = pausedSubjects(home, env, now), excluded = new Set()) {
  maintainIdeas(home, env, now)
  if (!deliveryAwake(readState(home, env), now)) return null
  let reserved = null
  updateState(home, s => {
    reserved = null
    const day = deliveryClock(s, now).day
    if (s.paused || (s.deliveryReservation?.until > now.getTime())) return s
    const inbox = { ...(s.inbox || {}) }
    for (const [id, entry] of Object.entries(inbox)) {
      if (entry.status === 'pending' && (!entry.snoozeUntil || entry.snoozeUntil <= now.getTime()) && !sourceCurrent(home, s, entry, env, now)) inbox[id] = { ...entry, status: 'stale' }
    }
    const entry = Object.values(inbox).filter(e => !excluded.has(e.id) && e.status === 'pending' && !heldByMemory(e, subjects) && !e.recoveryError && (!e.snoozeUntil || e.snoozeUntil <= now.getTime()) && sourceCurrent(home, s, e, env, now) && !mutedForDelivery(s, e) && canDeliver(home, s, e, now))
      .sort(byPriority)[0]
    if (!entry) return { ...s, inbox }
    // Existing posted batches remain verifiable, but no new post can bundle cards.
    const ids = [entry.id]
    if (!entry.item && suggestion(entry)) inbox[entry.id] = { ...entry, batch: null, presentation: 2 }
    reserved = { ids, id: entry.id, token: randomUUID(), day, until: now.getTime() + LEASE_MS, running: false }
    return { ...s, inbox, deliveryReservation: reserved }
  }, env)
  return reserved
}

function suggestionEvidence(home, state, entry) {
  if (entry.source?.kind === 'idea') return lookupIdea(home, state, entry.source.id)?.evidence || entry.body.split('\n')
  if (entry.source?.kind === 'lead') return JSON.parse(entry.source.snapshot)[3]
  return entry.source?.evidence || entry.body.split('\n')
}

function retiredSuggestionsAfter(state, card, evidence, now, status) {
  const key = suggestionKey(card)
  const payloadHash = card.source?.payloadHash || (key.startsWith('skills/') && state.proposals?.[key]?.payloadHash)
  const retired = { ...state.retiredSuggestions }
  delete retired[key]
  retired[key] = { ...retirementEvidence(evidence, now.getTime()), decision: card.id, status, ...(payloadHash ? { payloadHash } : {}) }
  return Object.fromEntries(Object.entries(retired).slice(-1000))
}

function suggestionExpiration(state, entry, now) {
  if (!suggestionKey(entry) || !decisionItem(state, entry) || !entry.askEvent || !Number.isFinite(entry.deliveredAt) || entry.suggestionRetiredAt ||
      answeredDecisionAsk(entry) || !['delivered', 'expired'].includes(entry.status)) return null
  const cutoff = entry.deliveredAt + deliveryPolicy(state).unansweredDays * 86400000
  return now.getTime() >= cutoff ? cutoff : null
}

function contextFor(entry) { return `${entry.subject}\n\n${entry.body}\n\nDecision ${entry.id}` }
const suggestion = entry => ['idea', 'lead'].includes(entry.kind)
const plain = text => String(text).replace(/\s*\([a-f0-9]{8}\)|\b(?:[a-f0-9]{32}|[a-f0-9]{64})\b/gi, '').replace(/\[[^\]]*\]/g, '').replace(/[*_`#]/g, '').replace(/\s+/g, ' ').trim()
export function shortHeadline(text, max = 70) {
  const words = plain(text).replace(/[.!?]+$/, '').split(' ')
  let result = ''
  for (const word of words) {
    if ((result ? result.length + 1 : 0) + word.length > max) break
    result += (result ? ' ' : '') + word
  }
  return result || 'Discuss this idea'
}
function suggestionContext(entry) {
  if (entry.coverage?.gap) return `${entry.coverage.reason} Remaining work: ${entry.coverage.gap}. Yes opens a discussion only.`
  const why = /(?:Why now|Why):\s*([^\n]+)/i.exec(entry.body)?.[1] || 'A saved suggestion is ready for discussion.'
  return `${shortHeadline(entry.subject)}\nWhy now: ${shortHeadline(why, 100)}\nYes opens a discussion only.`
}
function askFor(entry, botId) {
  if (entry.presentation === 2 && suggestion(entry)) return {
    question: `Discuss the ${entry.kind} "${shortHeadline(entry.coverage?.gap || entry.subject, 120)}"?`, context: suggestionContext(entry),
    ...(entry.kind === 'lead' ? { legacyQuestion: `Discuss the idea "${shortHeadline(entry.coverage?.gap || entry.subject, 120)}"?` } : {}),
    options: ["Yes, let's talk", 'Not now', 'No'], botId, sinceMs: entry.createdAt - 1,
  }
  return { question: `${entry.kind === 'retirement' ? 'Stop this standing goal' : entry.kind === 'lead' ? 'Explore this standing goal' : 'Review this suggestion'} (${entry.id.slice(0, 8)})?`, context: contextFor(entry),  options: entry.kind === 'idea' ? ['Accept', 'Dismiss', 'Not now'] : entry.kind === 'retirement' ? ['Approve', 'Not now'] : entry.kind === 'lead' ? ['Yes', 'No', 'Not now'] : ['Review', 'Dismiss', 'Not now'], botId, sinceMs: entry.createdAt - 1 }
}

function deliverySpec(state, entry, botId) {
  if (!entry.batch) {
    const spec = askFor(entry, botId)
    const label = entry.kind === 'retirement' ? 'Approve' : entry.kind === 'lead'
      ? (state.leads?.[entry.source?.id]?.confidence === 'high' ? spec.options[0] : 'Not now') : null
    const recommended = label ? spec.options.indexOf(label) + 1 : undefined
    const separator = entry.presentation === 2 && suggestion(entry) ? ' ' : '\n\n'
    return { ...spec, recommended, legacyContext: spec.context, context: `${spec.context}${separator}${ITEM_BUTTON_GUIDANCE}` }
  }
  const entries = entry.batch.ids.map(id => state.inbox[id])
  const questions = entries.map(e => { const q = askFor(e, botId); return { prompt: q.question, options: q.options.map(o => `${o} (${e.id.slice(0, 8)})`) } })
  const own = questions[entry.batch.ids.indexOf(entry.id)]
  return { ...askFor(entry, botId), question: own.prompt, options: own.options, context: entries.map(contextFor).join('\n\n---\n\n'), questions }
}
function batchEvents(events, spec, allowSubset = false) {
  if (!spec.questions) return events
  return events.map(event => {
    const ask = event.data?.ask
    if (!ask) {
      const text = event.data?.text
      if (typeof text !== 'string') return event
      const prefix = `${spec.question} →`
      const lines = text.split('\n').map(line => line.trim()).filter(line => line.startsWith(prefix))
      if (lines.length !== 1) return event
      const words = lines[0].slice(prefix.length).trim()
      return { ...event, data: { ...event.data, text: spec.options.includes(words) ? words : '' } }
    }
    const actual = ask.questions || []
    const expected = allowSubset ? spec.questions.filter(q => actual.some(a => a.prompt === q.prompt)) : spec.questions
    const valid = actual.length === expected.length && actual.some(q => q.prompt === spec.question) &&
      actual.every((q, i) => !q.multi && q.prompt === expected[i].prompt && JSON.stringify(q.options?.map(o => o.label)) === JSON.stringify(expected[i].options))
    return { ...event, data: { ...event.data, ask: { ...ask, questions: valid ? [ask.questions.find(q => q.prompt === spec.question)] : [] } } }
  })
}

// The original receipt remains the allowance/expiry anchor. A replacement
// is recovered directly from Orca's events even if its CLI response was lost.
function replacementSpec(entry, spec) {
  return { ...spec, legacyContext: null, context: `${spec.context}\n\nThis question is back in Needs you.${spec.questions ? ` ${ITEM_BUTTON_GUIDANCE}` : ''}`, sinceMs: entry.deliveredAt }
}

function decisionAnswer(events, entry, spec, matchesActor) {
  const original = batchEvents(events, spec)
  const bound = { ...spec, askId: entry.askEvent }
  if (!itemAsk(original, bound)) return null
  return newestItemAnswer(boundItemAnswer(original, bound, matchesActor),
    boundItemAnswer(batchEvents(events, spec, true), replacementSpec(entry, spec), matchesActor))
}

async function restoreDecisionAsk(home, orca, env, now, entry, spec, version, events, write, ownerAccountId) {
  const currentAsk = latestItemAsk(events)
  if (!currentAsk) return
  const state = readState(home, env)
  const pending = []
  for (const id of entry.batch?.ids || [entry.id]) {
    const candidate = state.inbox[id]
    if (candidate?.status !== 'delivered' || candidate.askEvent !== entry.askEvent || candidate.item !== entry.item ||
        !sourceCurrent(home, state, candidate, env, now, true)) continue
    const question = deliverySpec(state, candidate, spec.botId)
    const { answer, identityPending } = resolveOwnerAnswer(ownerAccountId, matchesActor =>
      decisionAnswer(events, candidate, question, matchesActor))
    if (identityPending) return
    if (answer) continue
    pending.push({ prompt: question.question, options: question.options, recommended: question.recommended })
  }
  if (!pending.length) return
  const replacement = replacementSpec(entry, spec)
  const original = itemAsk(batchEvents(events, spec), { ...spec, askId: entry.askEvent })
  const known = currentAsk.id === original?.id ||
    pending.some(q => itemAsk(batchEvents(events, { ...spec, question: q.prompt }, true),
      { ...replacement, question: q.prompt, options: q.options, askId: currentAsk.id }))
  if (!known) return false
  if (!write) return true
  const file = writeInHome(home, `mind/inbox/${entry.id}-reopened.md`, replacement.context + '\n', env)
  const args = await itemQuestionArgs(orca, pending)
  await orca.call(['bot', 'item', 'set', String(entry.item), '--expected-version', String(version),
    '--status', 'needs-you', '--comment-file', file, ...args])
  return true
}

// A closed/unknown post must never be silently re-created. Preserve its
// original item, context and error, and close every sibling in that post.
function closePost(state, ids, item, fields) {
  const inbox = { ...state.inbox }; const ideas = { ...state.ideas }
  for (const id of ids) {
    const entry = inbox[id]
    if (!entry || entry.item !== item || !['pending', 'stale'].includes(entry.status)) continue
    inbox[id] = { ...entry, ...fields, posting: null }
    if (entry.source?.kind === 'idea' && ideas[entry.source.id]) ideas[entry.source.id] = { ...ideas[entry.source.id], status: fields.status }
  }
  return { ...state, inbox, ...(state.ideas ? { ideas } : {}) }
}

// Resolve uncertain posts before spending another slot, including across midnight
// or when the original source changed. An unreadable uncertain post fails closed.
async function recoverPosts(home, orca, env, now) {
  const recovered = []
  const initial = readState(home, env)
  if (initial.deliveryReservation?.running && initial.deliveryReservation.until > now.getTime()) return recovered
  const botId = readJson(join(home, 'bot.json'), {}).id
  const scanned = new Set()
  for (const entry of Object.values(initial.inbox || {})) {
    const ids = entry.batch?.ids || [entry.id]
    // A retained ask may be from an earlier delivery, not a new batch post.
    const pendingBatch = entry.status === 'pending' && entry.batch
    if ((!entry.posting && !pendingBatch) || !['pending', 'stale'].includes(entry.status) || scanned.has(ids[0])) continue
    scanned.add(ids[0])
    if (entry.recoveryError?.retryAt > now.getTime()) continue
    const spec = deliverySpec(initial, entry, botId)
    let events = []; let readError = null
    if (entry.item) {
      for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt++) {
        try { events = await itemEvents(orca, entry.item); readError = null; break }
        catch (error) { readError = error }
      }
    }
    if (readError) {
      updateState(home, s => {
        const firstAt = s.inbox[entry.id].recoveryError?.firstAt ?? now.getTime()
        const attempts = (s.inbox[entry.id].recoveryError?.attempts || 0) + RECOVERY_ATTEMPTS
        const terminal = now.getTime() - firstAt >= 86400000
        const recoveryError = { firstAt, attempts, at: now.getTime(), retryAt: now.getTime() + 3600000, message: String(readError.message).slice(0, 1000) }
        const base = { ...s, ...(s.deliveryReservation?.token === initial.deliveryReservation?.token && ids.includes(s.deliveryReservation?.id) ? { deliveryReservation: null } : {}) }
        if (terminal) return closePost(base, ids, entry.item, { status: 'unrecoverable', recoveryError })
        const inbox = { ...s.inbox }
        for (const id of ids) if ((inbox[id]?.posting || inbox[id]?.batch) && ['pending', 'stale'].includes(inbox[id].status)) inbox[id] = { ...inbox[id], recoveryError }
        return { ...base, inbox }
      }, env)
      continue
    }
    const ask = entry.item ? itemAsk(batchEvents(events, spec), spec) : null
    if (ask && ask.id !== entry.askEvent) {
      const ids = entry.batch?.ids || [entry.id]
      const receipt = { id: entry.id, ids, item: entry.item, askEvent: ask.id, at: new Date(Number(ask.at)).toISOString() }
      updateState(home, s => recordDelivery(home, { ...s, ...(s.deliveryReservation?.token === initial.deliveryReservation?.token && ids.includes(s.deliveryReservation?.id) ? { deliveryReservation: null } : {}), inbox: { ...s.inbox, ...Object.fromEntries(ids.map(id => [id, { ...s.inbox[id], status: 'delivered', askEvent: ask.id, deliveredAt: Number(ask.at), posting: null, recoveryError: null }])) } }, entry, receipt, now), env)
      if (!approvalDecision(entry)) writeInHome(home, `mind/messages/${localDate(new Date(Number(ask.at)))}.sent`, JSON.stringify(receipt) + '\n', env)
      recovered.push(receipt)
    } else {
      updateState(home, s => {
        const inbox = { ...s.inbox }
        const ids = entry.batch?.ids || [entry.id]
        const dissolve = Boolean(entry.batch) || ids.some(id => !sourceCurrent(home, s, inbox[id], env, now) || mutedForDelivery(s, inbox[id]))
        for (const id of ids) {
          if (!['pending', 'stale'].includes(inbox[id]?.status) || inbox[id].item !== entry.item) continue
          inbox[id] = { ...inbox[id], posting: null, recoveryError: null, ...(entry.batch ? { batch: null, presentation: 2, item: null, askEvent: null, deliveryKey: `${id}-retry-${hash(spec.context).slice(0, 16)}` } : {}) }
        }
        if (entry.batch && entry.item && !events.some(e => e.data?.ask) &&
            decisionItem({ ...s, inbox }, { ...entry, batch: null })) inbox[entry.id].itemClose = queueClose(entry)
        return { ...s, ...(dissolve && s.deliveryReservation?.token === initial.deliveryReservation?.token && ids.includes(s.deliveryReservation?.id) ? { deliveryReservation: null } : {}), inbox }
      }, env)
    }
  }
  return recovered
}

// Scan only a bounded number of archived asks per run. Legacy shared asks
// remain available for explicit resolution after background polling ends.
function archivedAnswerScans(home, env, now) {
  const state = readState(home, env)
  const time = now.getTime(), day = 86400000
  // An unverified reply can retry before the daily interval, but it still
  // goes behind cards that have waited longer for a read.
  const eligible = Object.values(state.inbox || {}).filter(e => {
    return e.kind === 'idea' && e.askEvent && !e.ideaAskRetired && ['expired', 'closed'].includes(e.status) && !answeredDecisionAsk(e) && !(e.answerRetryAt > time) && time < ideaAnswerDeadline(e) && (!e.lastAnswerScan || time - e.lastAnswerScan >= day)
  }).sort((a, b) => (a.answerScanAt ?? a.lastAnswerScan ?? 0) - (b.answerScanAt ?? b.lastAnswerScan ?? 0) || a.id.localeCompare(b.id)).slice(0, 4)
  return new Set(eligible.map(e => e.id))
}

function pendingCloses(entry) {
  if (!entry?.itemClose) return []
  const { earlier = [], ...current } = entry.itemClose
  return [current, ...earlier]
}

function closeRecord([current, ...earlier]) {
  return earlier.length ? { ...current, earlier } : current ?? null
}

function queueClose(entry, note) {
  return closeRecord([{ item: entry.item, ...(note ? { note } : {}) }, ...pendingCloses(entry).filter(c => c.item !== entry.item)])
}

async function closeDecisionItem(home, id, orca, env, now) {
  const errors = []
  for (const closing of pendingCloses(readState(home, env).inbox?.[id])) {
    if (closing.retryAt > now.getTime()) continue
    const error = await closeOne(home, id, orca, env, now, closing)
    if (error) errors.push(`#${closing.item}: ${error}`)
  }
  return errors.join('; ') || null
}

async function closeOne(home, id, orca, env, now, closing) {
  let error = null
  try { await finishItem(orca, closing.item, closing.note) }
  catch (err) { error = String(err.message).slice(0, 1000) }
  try {
    updateState(home, s => {
      const entry = s.inbox?.[id]
      const pending = pendingCloses(entry)
      if (!pending.some(c => c.item === closing.item)) return s
      const remaining = pending.filter(c => c.item !== closing.item)
      if (error) remaining.push({ ...closing, error, retryAt: now.getTime() + RETRY_MS })
      return { ...s, inbox: { ...s.inbox, [id]: { ...entry, itemClose: closeRecord(remaining) } } }
    }, env)
  } catch (err) { return error || `Could not record decision item closure: ${err.message}` }
  return error
}

export const inboxItemClosuresDue = (home, env, now) => Object.values(readState(home, env).inbox || {}).some(entry => pendingCloses(entry).some(c => !(c.retryAt > now.getTime())))

export async function recordInboxAnswers({ home, orca, env = process.env, now = new Date(), budgetMs = 15000, closeItems = true, warnings = new Set() }) {
  const errors = []
  const restoreErrors = []
  let restoreDue = false
  // A killed or failed cleanup leaves its durable marker on the closed goal's
  // decision. Retry it even when there are no new asks to read or deliver.
  const state = readState(home, env)
  for (const entry of Object.values(state.inbox || {})) {
    if (closeItems && snoozeWakeDue(home, state, entry, env, now)) {
      const warning = await syncSnoozeWake({ home, id: entry.id, orca, env, now })
      if (warning) warnings.add(warning)
    }
    if (closeItems && entry.itemClose) {
      const error = await closeDecisionItem(home, entry.id, orca, env, now)
      if (error) errors.push(error)
    }
    if (entry.source?.kind === 'retirement' && entry.status === 'confirmed' && (entry.cleanup?.pending || entry.cleanup?.error || entry.cleanupError) && !(entry.cleanup?.retryAt > now.getTime())) {
      try { await cleanupRetirement({ home, entry, orca, env, now }) }
      catch (err) {
        // Keep a retry warning when storage permits; otherwise surface the outage.
        try { updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], cleanup: { ...s.inbox[entry.id].cleanup, pending: true, retryAt: now.getTime() + RETRY_MS }, cleanupError: `Retirement cleanup retry failed: ${err.message}` } } }), env) }
        catch (writeError) { throw new Error(`Retirement cleanup retry could not be recorded: ${writeError.message}`, { cause: err }) }
      }
    }
  }
  const started = performance.now()
  const budget = Math.max(0, Math.min(budgetMs, 15000))
  const deadline = started + budget
  // Item scans and restorations share this deadline. Precheck detects pending
  // item writes but leaves them to the delivery turn. Retirement cleanup
  // keeps the real client after committing the closed state and pending marker.
  let budgetExceeded = false
  const budgetError = () => { budgetExceeded = true; return new Error('Inbox answer scan budget exceeded') }
  const withinBudget = async (until, operation) => {
    const remaining = until - performance.now()
    if (remaining <= 0) throw budgetError()
    let timer
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => { timer = setTimeout(() => reject(budgetError()), remaining) }),
      ])
    } finally { clearTimeout(timer) }
  }
  const boundedItems = until => ({
    itemShow: (...args) => withinBudget(until, () => orca.itemShow(...args)),
    call: (...args) => withinBudget(until, () => orca.call(...args)),
    supportsFlag: (...args) => withinBudget(until, () => orca.supportsFlag?.(...args)),
  })
  // Reserve part of the existing scan budget for approvals. An expensive
  // approval cannot block decision reads for the entire pass either.
  const approvalDeadline = started + budget / 3
  const approvals = await restoreApprovalCards(home, boundedItems(approvalDeadline), env, now.getTime(),
    () => performance.now() < approvalDeadline, closeItems)
  budgetExceeded = false
  const itemOrca = boundedItems(deadline)
  retireForgetDecisions(home, env)
  const archivedScans = archivedAnswerScans(home, env, now)
  // Consume authenticated owner decisions before considering refreshed lead snapshots.
  const scanState = readState(home, env)
  const entries = Object.values(scanState.inbox || {}).sort((a, b) => (a.answerScanAt || 0) - (b.answerScanAt || 0))
  for (const entry of entries) {
    if (performance.now() >= deadline) break
    if (!(entry.answerRetryAt > now.getTime()) &&
        (entry.status === 'delivered' || archivedScans.has(entry.id) || ideaRetirementCutoff(scanState, entry, now.getTime()) !== null)) {
      // Save the retry fence before any slow CLI call, including a process kill.
      let claimed = false
      updateState(home, s => {
        claimed = false
        const current = s.inbox[entry.id]
        if (!current || current.status !== entry.status || current.askEvent !== entry.askEvent || current.answerRetryAt > now.getTime() || archivedScans.has(entry.id) && current.lastAnswerScan !== entry.lastAnswerScan) return s
        claimed = true
        return { ...s, inbox: { ...s.inbox, [entry.id]: { ...current, answerScanAt: now.getTime(), answerRetryAt: now.getTime() + Math.max(1, Math.ceil(deadline - performance.now())) } } }
      }, env)
      if (!claimed) continue
      try {
        const result = await resolveDecision({ home, id: entry.id, orca, itemOrca, env, now, closeItems })
        if (result.item_close_error) errors.push(result.item_close_error)
        if (result.wake_warning) warnings.add(result.wake_warning)
        if (result.item_restore_error) restoreErrors.push(result.item_restore_error)
        restoreDue ||= Boolean(result.item_restore_due)
        updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], ...(archivedScans.has(entry.id) && !result.owner_identity_pending ? { lastAnswerScan: now.getTime() } : {}), answerRetryAt: result.item_restore_error ? now.getTime() + RETRY_MS : null } } }), env)
      }
      catch (err) {
        // One inaccessible or changed suggestion must not block unrelated work.
        updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], ...(archivedScans.has(entry.id) ? { lastAnswerScan: budgetExceeded ? entry.lastAnswerScan ?? null : now.getTime() } : {}), answerRetryAt: now.getTime() + (budgetExceeded || err.code === 'item_changed' ? RETRY_MS : 86400000), answerError: { message: err.message, at: now.getTime() } } } }), env)
      }
    }
  }
  return { errors, restoreErrors: [...restoreErrors, ...approvals.errors], restoreDue: restoreDue || approvals.due }
}

export async function deliverInbox({ home, bot, orca, env = process.env, now = new Date(), token = null, coverage, modelReview = false }) {
  maintainIdeas(home, env, now)
  const recovered = await recoverPosts(home, orca, env, now)
  const warnings = new Set()
  const { errors, restoreErrors } = await recordInboxAnswers({ home, orca, env, now, warnings })
  const skipped = []
  const excluded = new Set()
  let work
  let itemScan
  let workEvidence
  const check = async (state, entry, botId) => {
    if (approvalDecision(entry)) return null
    workEvidence ??= collectWork(home, [], env, now, { persist: false })
    if (suggestion(entry)) {
      let records
      try {
        // Share failed scans too. No suggestion can use an incomplete inventory.
        work ??= existingWork({ home, env, orca, now })
        records = await work
        if (!entry.item) records = await excludeReviewItem(records, orca, botId, join(home, bodyPath(entry.deliveryKey || entry.id)))
      } catch (error) { warnings.add(error.message); return { status: 'hold', reason: error.message } }
      const lead = entry.source?.kind === 'lead' && state.leads?.[entry.source.id]
      const saved = lead?.coverage || entry.coverage
      if (entry.kind === 'idea') records = excludeParent(records, state, entry.goal)
      const match = checkCoverage(records, lead?.statement || entry.subject, suggestionEvidence(home, state, entry), coverage, '', saved)
      if (match) return match
    }
    const reason = await suggestionConflict({ home, state, entry, now, workEvidence, readItems: async () => {
      if (suggestion(entry)) return []
      itemScan ??= await readSuggestionItems(orca, botId, now)
      if (itemScan.warning) warnings.add(itemScan.warning)
      return itemScan.items
    } })
    return reason ? { status: 'covered', reason } : null
  }
  let result
  let report
  let reportWarning
  try {
    for (let count = 0; count < 10; count++) {
      const attempt = await deliverPending({ home, orca, env, now, token, recovered, check, warnings, excluded, modelReview })
      if (!attempt.skip) {
        result = skipped.length ? { ...attempt, deferred: [...skipped, ...(attempt.deferred || [])] } : attempt
        break
      }
      skipped.push(attempt.skip)
      token = null
    }
    result ||= { status: 'hold', deferred: [...skipped, ...deferredDecisions(home, env, now)] }
  } finally {
    if (skipped.length || warnings.size || restoreErrors.length) {
      const job = 'inbox-delivery'
      const { day } = deliveryClock(readState(home, env), now)
      const section = [
        `# ${job} run ${day}`, '', `- status: ${result && !errors.length && !restoreErrors.length ? 'ok' : 'failed'}`,
        `- no_change: ${result?.status !== 'delivered'}`, `- finished: ${now.toISOString()}`,
        '', '## Summary', '', 'Checked your suggestions against current work and delivery rules.',
        ...(warnings.size ? ['', '## Delivery notes', '', ...[...warnings].map(warning => `- ${warning}`)] : []),
        ...(restoreErrors.length ? ['', '## Item restoration errors', '', ...restoreErrors.map(error => `- ${error}`)] : []),
        ...(skipped.length ? ['', '## Deferred suggestions', '', ...skipped.map(e => `- ${e.subject}: ${e.reason}`)] : []), '',
      ].join('\n')
      try { report = saveDayReport(home, { base: reportBase(day, job), job, section, env }).rel }
      catch (error) { reportWarning = `Could not save the delivery report: ${error.message}` }
    }
  }
  return { ...result, ...(report ? { report } : {}), ...(warnings.size ? { warnings: [...warnings] } : {}), ...(reportWarning ? { report_warning: reportWarning } : {}), ...(errors.length ? { item_close_error: errors.join('; ') } : {}), ...(restoreErrors.length ? { item_restore_error: restoreErrors.join('; ') } : {}) }
}

async function deliverPending({ home, orca, env, now, token, recovered, check, warnings, excluded, modelReview }) {
  seedLeadInbox(home, env, now)
  seedRetirementInbox(home, env, now)
  // Migrate an old item only after recovery found no uncertain posted ask,
  // or its previous ask already has an authenticated consumed answer.
  updateState(home, s => ({ ...s, inbox: Object.fromEntries(Object.entries(s.inbox || {}).map(([id, e]) => [id, suggestion(e) && e.status === 'pending' && !e.batch && !e.posting && (!e.askEvent || answeredDecisionAsk(e)) ? { ...e, presentation: 2 } : e])) }), env)
  const subjects = pausedSubjects(home, env, now)
  const deferred = deferredDecisions(home, env, now, subjects)
  if (recovered.length) {
    // The caller may have reserved a different card before this older post
    // was recovered. Release only that caller's unused token, never a sender.
    if (token) updateState(home, s => s.deliveryReservation?.token === token && !s.deliveryReservation.running ? { ...s, deliveryReservation: null } : s, env)
    return { status: 'delivered', recovered: true, ...recovered[0], deferred }
  }
  const reservation = token ? readState(home, env).deliveryReservation : prepareDelivery(home, env, now, subjects, excluded)
  if (!reservation || (token && reservation.token !== token) || !deliveryAwake(readState(home, env), now)) return { status: 'hold', deferred }
  token = reservation.token
  let claimed = false
  updateState(home, s => {
    claimed = false
    const r = s.deliveryReservation
    if (!r || r.token !== token || r.running || r.until <= now.getTime() || s.paused || !canDeliver(home, s, s.inbox?.[r.id], now)) return s
    claimed = true
    return { ...s, deliveryReservation: { ...r, running: true } }
  }, env)
  if (!claimed) return { status: 'hold', deferred }
  try {
    let state = readState(home, env)
    let entry = state.inbox[reservation.id]
    if (!(entry.batch?.ids || [entry.id]).every(id => sourceCurrent(home, state, state.inbox[id], env, now) && !mutedForDelivery(state, state.inbox[id]) && !heldByMemory(state.inbox[id], subjects))) return { status: 'hold', deferred }
    const botId = readJson(join(home, 'bot.json'), {}).id
    if (typeof botId !== 'string' || !botId) throw new Error('bot identity unavailable')
    if (historicalGoalItem(state, entry.item) && !entry.posting &&
        (!entry.askEvent || answeredDecisionAsk(entry))) {
      state = updateState(home, s => {
        const current = s.inbox[entry.id]
        if (s.deliveryReservation?.token !== token || current.status !== 'pending' || current.item !== entry.item || current.askEvent !== entry.askEvent) throw new Error('decision changed before moving it to its own item')
        const detached = { ...current, item: null, batch: null, askEvent: null, deliveryKey: `${entry.id}-decision` }
        return { ...s, inbox: { ...s.inbox, [entry.id]: detached } }
      }, env)
      entry = state.inbox[entry.id]
    }
    const citations = suggestionEvidence(home, state, entry)
    if (!entry.batch && !entry.posting) {
      const retired = state.retiredSuggestions?.[suggestionKey(entry)]
      // Skill writers distinguish re-inference from an explicit request or a changed payload.
      const needsEvidence = !entry.source?.key?.startsWith('skills/') && !hasNewEvidence(retired, citations, now)
      const match = needsEvidence ? null : await check(state, entry, botId)
      if (match?.status === 'hold' || match?.status === 'review' && !modelReview) {
        excluded.add(entry.id)
        return { skip: { subject: shortHeadline(entry.subject), reason: match.reason || 'Pending scope comparison by the inbox job.' } }
      }
      if (match?.status === 'review') {
        return { status: 'hold', deferred, coverage_review: match.coverage_review }
      }
      const reason = needsEvidence ? 'This suggestion needs newer cited evidence before it can return.' : match?.status === 'covered' && match.reason
      const leadId = entry.source?.kind === 'lead' && entry.source.id
      const leadUpdate = s => {
        const lead = leadId && s.leads?.[leadId]
        if (!lead || needsEvidence || leadSnapshot(lead) !== entry.source.snapshot) return {}
        return { leads: { ...s.leads, [leadId]: { ...lead, coverage: match, status: reason ? 'retired' : 'open' } } }
      }
      const publish = async () => {
        if (!leadId) return
        try { (await import('./tools/study.mjs')).publishLeads(home, env, localDate(now)) }
        catch { warnings.add('Coverage saved but LEADS.md could not be refreshed.') }
      }
      if (!reason && (match?.gap || entry.coverage || leadId && state.leads[leadId]?.coverage)) {
        state = updateState(home, s => {
          const current = s.inbox[entry.id]
          if (s.deliveryReservation?.token !== token || current.status !== 'pending' || current.posting) throw new Error('decision changed during coverage check')
          return { ...s, ...leadUpdate(s), inbox: { ...s.inbox, [entry.id]: { ...current, coverage: match } } }
        }, env)
        entry = state.inbox[entry.id]
        await publish()
      }
      if (reason) {
        const skip = { subject: shortHeadline(entry.subject), reason }
        let closed = false
        updateState(home, s => {
          closed = false
          const current = s.inbox[entry.id]
          if (s.deliveryReservation?.token !== token || current?.status !== 'pending' || current.posting) return s
          closed = true
          const key = suggestionKey(current)
          return {
            ...s,
            ...leadUpdate(s),
            ...(!needsEvidence && key ? { retiredSuggestions: retiredSuggestionsAfter(s, current, citations, now, 'closed') } : {}),
            inbox: { ...s.inbox, [entry.id]: { ...current, status: 'closed', deliverySkip: { ...skip, at: now.getTime(), ...(current.source?.kind === 'proposal' ? { evidence: retirementEvidence(citations, now.getTime()) } : {}) }, ...(decisionItem(s, current) ? { itemClose: queueClose(current) } : {}) } },
          }
        }, env)
        if (closed) await publish()
        return closed ? { skip } : { status: 'hold', deferred }
      }
    }
    const spec = deliverySpec(state, entry, botId)
    const source = entry.source?.kind === 'idea' ? lookupIdea(home, state, entry.source.id) : null
    const fullEvidence = source?.evidence || (entry.source?.kind === 'lead' ? citations : entry.source?.evidence || [])
    const subject = entry.coverage?.gap || entry.subject
    const description = `${subject}\n\n${entry.coverage?.reason || entry.body}${fullEvidence.length ? `\n\nFull evidence:\n${fullEvidence.map(e => `- ${e}`).join('\n')}` : ''}\n`
    const slug = entry.goal || entry.source?.slug
    const title = state.goals?.[slug]?.title
    const headline = title && entry.kind !== 'retirement' ? `${shortHeadline(title, 28)}: ${shortHeadline(subject, 40)}` : shortHeadline(subject)
    if ([headline, entry.subject, spec.question, source?.why_now, source?.expected_value].some(usesOwnerVoice)) {
      warnings.add('A saved suggestion uses third-person wording. Its original wording was preserved.')
    }
    const file = writeInHome(home, bodyPath(entry.deliveryKey || entry.batch?.ids[0] || entry.id), spec.context + '\n', env)
    const evidence = writeInHome(home, `mind/inbox/${entry.id}-evidence.md`, description, env)
    let item = entry.item
    if (!item) {
      const listed = await orca.call(['bot', 'item', 'list', ...orcaBotArgs(botId), '--all', '--link', file, '--limit', '100'])
      if (!Array.isArray(listed.items) || listed.nextCursor || listed.items.length > 1) throw new Error('could not uniquely recover the inbox item')
      item = listed.items[0]?.number ?? listed.items[0]?.id
      if (!item) {
        const added = await orca.call(['bot', 'item', 'add', '--title', headline, '--description-file', evidence, '--done-means', 'You answer or the decision is resolved.', '--link', file])
        item = added.item?.number ?? added.item?.id
      }
      if (!Number.isInteger(Number(item)) || Number(item) < 1) throw new Error('inbox item number unavailable')
      item = Number(item)
      updateState(home, s => {
        if (s.deliveryReservation?.token !== token) throw new Error('delivery reservation changed before saving the item')
        return { ...s, inbox: { ...s.inbox, ...Object.fromEntries((entry.batch?.ids || [entry.id]).map(id => [id, { ...s.inbox[id], item }])) } }
      }, env)
    }
    let events = await itemEvents(orca, item)
    let ask = itemAsk(batchEvents(events, spec), spec)
    if (!ask || ask.id === entry.askEvent) {
      if (historicalGoalItem(state, item)) return { status: 'hold', deferred }
      const shown = await orca.itemShow(item)
      if (itemClosed(shown.item)) {
        updateState(home, s => closePost(s, entry.batch?.ids || [entry.id], item, { status: 'closed' }), env)
        return { status: 'closed', id: entry.id, item }
      }
      // The complete event scan found no recoverable ask. Reconcile any prior
      // posting attempt to the current version, so a failed set can retry.
      if (!Number.isInteger(shown.item?.version)) throw new Error('item version unavailable; refusing an unguarded ask')
      state = readState(home, env)
      entry = state.inbox[entry.id]
      if (!(entry.batch?.ids || [entry.id]).every(id => sourceCurrent(home, state, state.inbox[id], env, now) && !mutedForDelivery(state, state.inbox[id]) && !heldByMemory(state.inbox[id], subjects)) || state.deliveryReservation?.token !== token || state.paused || !canDeliver(home, state, entry, now)) throw new Error('decision changed before delivery')
      if (spec.questions) throw new Error('Legacy batch has no recoverable ask; refusing to post multiple cards')
      updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], posting: { version: shown.item.version, at: now.getTime() } } } }), env)
      await orca.call(['bot', 'item', 'set', String(item), '--expected-version', String(shown.item.version), '--status', 'needs-you', '--comment-file', file, ...await itemQuestionArgs(orca, [{ prompt: spec.question, options: spec.options, recommended: spec.recommended }])])
      events = await itemEvents(orca, item)
      ask = itemAsk(batchEvents(events, spec), spec)
    }
    if (!ask) throw new Error('Orca did not return the posted decision ask')
    const receipt = { id: entry.id, ids: entry.batch?.ids || [entry.id], item, askEvent: ask.id, at: new Date(Number(ask.at)).toISOString() }
    updateState(home, s => {
      if (s.deliveryReservation?.token !== token) {
        if (s.approvalDeliveries?.some(r => r.askEvent === ask.id) || s.ordinaryDeliveries?.some(r => r.askEvent === ask.id) || s.deliveryReceipts?.[localDate(now)]?.askEvent === ask.id) return s
        throw new Error('delivery reservation changed before recording the receipt')
      }
      return recordDelivery(home, { ...s, inbox: { ...s.inbox, ...Object.fromEntries(receipt.ids.map(id => [id, { ...s.inbox[id], status: 'delivered', item, askEvent: ask.id, deliveredAt: Number(ask.at), posting: null, recoveryError: null }])) } }, entry, receipt, now)
    }, env)
    if (!approvalDecision(entry)) writeInHome(home, `mind/messages/${localDate(new Date(receipt.at))}.sent`, JSON.stringify(receipt) + '\n', env)
    return { status: 'delivered', ...receipt, deferred }
  } finally {
    updateState(home, s => s.deliveryReservation?.token === token ? { ...s, deliveryReservation: null } : s, env)
  }
}

async function cleanupRetirement({ home, entry, orca, env, now }) {
  const id = entry.id
  let cleanup = { pending: true, retryAt: now.getTime() + RETRY_MS, removed: [], error: 'Retirement cleanup pending; the next inbox run retries.' }
  // Persist before any CLI operation, including retries after a process kill.
  updateState(home, s => ({ ...s, inbox: { ...s.inbox, [id]: { ...s.inbox[id], cleanup, cleanupError: cleanup.error } } }), env)
  try {
    const { publishGoalStatus, removeGoalAutomations } = await import('./tools/goals.mjs')
    if (!readState(home, env).goals?.[entry.source.slug]) throw new Error('Retirement goal record is missing')
    cleanup = await removeGoalAutomations({ home, slug: entry.source.slug, orca })
    publishGoalStatus(home, entry.source.slug, env)
  } catch (err) { cleanup = { ...cleanup, removed: cleanup.removed || [], error: [cleanup.error, `Retirement cleanup incomplete: ${err.message}. The next inbox run retries.`].filter(Boolean).join('; ') } }
  cleanup = { ...cleanup, pending: Boolean(cleanup.error), retryAt: cleanup.error ? now.getTime() + RETRY_MS : null }
  try { updateState(home, s => ({ ...s, inbox: { ...s.inbox, [id]: { ...s.inbox[id], cleanup, cleanupError: cleanup.error || null } } }), env) }
  catch (err) { cleanup = { ...cleanup, pending: true, error: `Could not record retirement cleanup: ${err.message}. The recorded pending marker remains for the next inbox run.` } }
  return cleanup
}

// Retire old memory questions before any owner-answer lookup. Keep unrelated cards.
export function retireForgetDecisions(home, env = process.env) {
  const legacy = entry => entry.kind === 'forget' || entry.source?.kind === 'forget'
  if (!Object.values(readState(home, env).inbox || {}).some(entry => legacy(entry) && (entry.status !== 'stale' || entry.item && !entry.retirementAudit || ['answer', 'answerHistory', 'answerRetryAt', 'answerError'].some(key => Object.hasOwn(entry, key))))) return
  updateState(home, s => ({ ...s, inbox: Object.fromEntries(Object.entries(s.inbox || {}).map(([id, entry]) => {
    if (!legacy(entry)) return [id, entry]
    const { answer, answerHistory, answerRetryAt, answerError, ...rest } = entry
    return [id, { ...rest, status: 'stale', ...(entry.item ? { retirementAudit: { item: entry.item, askEvent: entry.askEvent ?? null, note: 'Previously posted memory question retired internally; no owner answer is required. The original item question may remain visible.' } } : {}), staleReason: 'Memory removals are bot housekeeping, never owner decisions' }]
  })) }), env)
}

function snoozeWakeDesired(home, state, entry, env, now) {
  return entry.status === 'pending' && Number.isFinite(entry.snoozeUntil) &&
    !mutedForDelivery(state, entry) && sourceCurrent(home, state, entry, env, now, false, true)
}

export function pendingSnoozes(home, state, env, now) {
  return Object.values(state.inbox || {}).filter(entry => snoozeWakeDesired(home, state, entry, env, now))
}

function snoozeWakeDue(home, state, entry, env, now) {
  if (!entry || entry.snoozeWakeRetryAt > now.getTime()) return false
  if (entry.snoozeWakePending) return true
  if (!Number.isFinite(entry.snoozeUntil)) return false
  const desired = snoozeWakeDesired(home, state, entry, env, now)
  return desired ? entry.snoozeWakeSuppressed === true : entry.snoozeWakeSuppressed !== true
}

export const snoozeWakesDue = (home, env, now, automations, botId) => {
  const state = readState(home, env)
  const names = new Set(automations.filter(a => a?.bot?.botId === botId).map(a => a.name))
  return Object.values(state.inbox || {}).some(entry =>
    (entry.snoozeWakePending || entry.snoozeWakeSuppressed || Number.isFinite(entry.snoozeUntil) && names.has(snoozeWakeName(entry.id))) &&
    snoozeWakeDue(home, state, entry, env, now))
}

async function syncSnoozeWake({ home, id, orca, env, now }) {
  const retryAt = now.getTime() + RETRY_MS
  let claimed = false
  const state = updateState(home, s => {
    const entry = s.inbox?.[id]
    claimed = snoozeWakeDue(home, s, entry, env, now)
    if (!claimed) return s
    return { ...s, inbox: { ...s.inbox, [id]: { ...entry, snoozeWakeRetryAt: retryAt } } }
  }, env)
  if (!claimed) return
  const saved = state.inbox[id]
  const desired = snoozeWakeDesired(home, state, saved, env, now)
  try {
    await syncWakes({ orca, botId: botIdIn(home), decision: id, snoozes: desired ? [saved] : [], paused: state.paused, now })
  } catch {
    return desired
      ? 'Snooze saved. A later delivery will retry the exact wake. Ordinary delivery still applies.'
      : 'A later delivery will retry removing the obsolete snooze wake.'
  }
  updateState(home, s => {
    const entry = s.inbox?.[id]
    if (!entry || entry.snoozeWakePending !== saved.snoozeWakePending || entry.snoozeWakeRetryAt !== retryAt) return s
    return { ...s, inbox: { ...s.inbox, [id]: { ...entry, snoozeWakePending: null, snoozeWakeRetryAt: null, snoozeWakeSuppressed: !desired } } }
  }, env)
}

export async function resolveDecision({ home, id, orca, itemOrca = orca, env = process.env, now = new Date(), closeItems = true }) {
  retireForgetDecisions(home, env)
  let entry = readState(home, env).inbox?.[id]
  if (!entry) {
    const archived = readArchivedIdeaDecision(home, id)
    if (archived) updateState(home, s => {
      const inbox = { ...s.inbox }
      for (const sibling of archived.batch?.ids || [id]) {
        const card = readArchivedIdeaDecision(home, sibling)
        if (card && !inbox[sibling]) inbox[sibling] = card
      }
      return { ...s, inbox }
    }, env)
    entry = readState(home, env).inbox?.[id]
  }
  if (!entry) throw new Error('no inbox decision with that id')
  const ideaCutoff = ideaRetirementCutoff(readState(home, env), entry, now.getTime())
  const closeError = closeItems && entry.itemClose ? await closeDecisionItem(home, id, orca, env, now) : null
  const archivedIdea = entry.kind === 'idea' && entry.askEvent && !entry.ideaAskRetired && ['expired', 'closed'].includes(entry.status)
  if (archivedIdea && answeredDecisionAsk(entry)) return { id, status: entry.status, ...(closeError ? { item_close_error: closeError } : {}) }
  if (entry.status !== 'delivered' && !archivedIdea && ideaCutoff === null) return { id, status: entry.status, ...(closeError ? { item_close_error: closeError } : {}), ...(entry.source?.kind === 'retirement' && entry.status === 'confirmed' ? { goal: entry.source.slug, goal_status: 'closed', cleanup: entry.cleanup } : {}) }
  const proposalRef = entry.source?.kind === 'proposal' ? proposalStatusFile(entry.source.path) : null
  if (proposalRef && proposalRef.key !== entry.source.key) throw new Error('Proposal key and path disagree; inspect the saved decision before resolving it')
  if (entry.source?.kind === 'retirement' && !sourceCurrent(home, readState(home, env), entry, env, now)) {
    updateState(home, s => {
      const current = s.inbox?.[id]
      if (current?.status !== 'delivered' || current.askEvent !== entry.askEvent || sourceCurrent(home, s, current, env, now)) return s
      return { ...s, inbox: { ...s.inbox, [id]: { ...current, status: 'stale', ...(decisionItem(s, current) ? { itemClose: queueClose(current) } : {}), staleReason: 'Goal changed after retirement was proposed' } } }
    }, env)
    if (readState(home, env).inbox[id].status === 'stale') {
      const error = closeItems ? await closeDecisionItem(home, id, orca, env, now) : null
      return { id, status: 'stale', ...(error ? { item_close_error: error } : {}) }
    }
  }
  const answerState = readState(home, env)
  const expiration = suggestionExpiration(answerState, entry, now)
  const cutoff = expiration === null ? ideaCutoff : Math.min(expiration, ideaCutoff ?? Infinity)
  const botId = readJson(join(home, 'bot.json'), {}).id
  const spec = deliverySpec(answerState, entry, botId)
  const { item, events } = await itemHistory(itemOrca, entry.item)
  const eligibleEvents = cutoff === null ? events : events.filter(event => Number(event.at) < cutoff)
  const ownerAccountId = await ownerAccountForEvents(itemOrca, events)
  const { answer, identityPending } = resolveOwnerAnswer(ownerAccountId, matchesActor =>
    decisionAnswer(eligibleEvents, entry, spec, matchesActor))
  if (answer && entry.batch) answer.answer = answer.answer.replace(/ \([a-f0-9]{8}\)$/, '')
  if (!answer) {
    const resolvedExternally = state => proposalRef
      ? DECISIONS.includes(proposalStatus(home, proposalRef, state)?.status)
      : entry.source?.kind === 'lead' && ['confirmed', 'rejected'].includes(state.leads?.[entry.source.id]?.status)
    if (resolvedExternally(readState(home, env))) {
      const saved = updateState(home, s => {
        const current = s.inbox[id]
        if (current?.status !== 'delivered' || current.askEvent !== entry.askEvent ||
            !resolvedExternally(s)) return s
        return { ...s, inbox: { ...s.inbox, [id]: { ...current, status: 'closed', ...(decisionItem(s, current) ? { itemClose: queueClose(current) } : {}) } } }
      }, env)
      if (saved.inbox[id].status === 'closed') {
        const error = closeItems ? await closeDecisionItem(home, id, orca, env, now) : null
        return { id, status: 'closed', ...(error ? { item_close_error: error } : {}) }
      }
    }
    if (identityPending) return { id, status: 'awaiting-owner', owner_identity_pending: true }
    if (expiration !== null) {
      const evidence = suggestionEvidence(home, answerState, entry)
      const saved = updateState(home, s => {
        const current = s.inbox[id]
        if (current?.status !== entry.status || current.askEvent !== entry.askEvent ||
            suggestionExpiration(s, current, now) !== expiration) return s
        const key = suggestionKey(current)
        const payloadHash = current.source?.payloadHash || (key.startsWith('skills/') && s.proposals?.[key]?.payloadHash)
        const retired = { ...s.retiredSuggestions }
        delete retired[key]
        retired[key] = { ...retirementEvidence(evidence, now.getTime()), decision: id, ...(payloadHash ? { payloadHash } : {}) }
        return {
          ...s,
          retiredSuggestions: Object.fromEntries(Object.entries(retired).slice(-1000)),
          inbox: { ...s.inbox, [id]: {
            ...current, status: 'expired', suggestionRetiredAt: now.getTime(),
            ...(current.kind === 'idea' ? { ideaAskRetired: true } : {}),
            ...(decisionItem(s, current) ? { itemClose: queueClose(current, 'Closed because you did not answer in time.') } : {}),
          } },
        }
      }, env).inbox[id]
      const error = closeItems ? await closeDecisionItem(home, id, orca, env, now) : null
      return { id, status: saved.status, ...(error ? { item_close_error: error } : {}) }
    }
    if (ideaCutoff !== null) {
      const saved = updateState(home, s => {
        const current = s.inbox[id]
        if (current?.askEvent !== entry.askEvent || current.item !== entry.item ||
            ideaRetirementCutoff(s, current, now.getTime()) !== ideaCutoff) return s
        return { ...s, inbox: { ...s.inbox, [id]: { ...current, ideaAskRetired: true, itemClose: queueClose(current) } } }
      }, env).inbox[id]
      const error = closeItems ? await closeDecisionItem(home, id, orca, env, now) : null
      return { id, status: saved?.status ?? entry.status, ...(error ? { item_close_error: error } : {}) }
    }
    if (entry.status === 'delivered' && itemInProgress(item) && Number.isInteger(item.version)) {
      try {
        const due = await restoreDecisionAsk(home, itemOrca, env, now, entry, spec, item.version, events, closeItems, ownerAccountId)
        if (due && !closeItems) return { id, status: 'awaiting-owner', item_restore_due: true }
      } catch (error) {
        return { id, status: 'awaiting-owner', item_restore_error: `Could not restore decision item #${entry.item}: ${error.message}` }
      }
    }
    return { id, status: 'awaiting-owner' }
  }
  answer.item = entry.item
  if (answer.askEvent !== entry.askEvent) answer.originalAskEvent = entry.askEvent
  let status
  updateState(home, s => {
    const current = s.inbox?.[id]
    if (current?.status !== entry.status || current.askEvent !== entry.askEvent) throw new Error('decision changed while reading its answer')
    const itemClose = decisionItem(s, current) ? { itemClose: queueClose(current) } : {}
    const lead = entry.source?.kind === 'lead' && s.leads?.[entry.source.id]
    // A live coverage match may retire the lead while its original ask is
    // outstanding. No and Not now still apply to that same statement.
    const identityDecision = lead && ['open', 'retired'].includes(lead.status) && lead.statement === JSON.parse(entry.source.snapshot)[0] && ['No', 'Not now'].includes(answer.answer)
    if (!identityDecision && !sourceCurrent(home, s, entry, env, now, true)) {
      if (entry.source?.kind !== 'retirement') {
        status = 'stale'
        return { ...s, inbox: { ...s.inbox, [id]: { ...current, ...itemClose, status, answer, staleReason: 'The suggestion changed after the ask' } } }
      }
      status = 'stale'
      return { ...s, inbox: { ...s.inbox, [id]: { ...current, ...itemClose, status, staleReason: 'Goal changed after retirement was proposed' } } }
    }
    const snooze = answer.answer === 'Not now'
    const reconcileWake = snooze || Number.isFinite(current.snoozeUntil)
    status = snooze ? 'snoozed' : ['No', 'Dismiss'].includes(answer.answer) ? 'rejected' : 'confirmed'
    const history = entry.kind === 'idea' ? [...(current.answerHistory || [])] : null
    if (history && current.answer && !history.some(a => a.event === current.answer.event)) history.push({ ...current.answer, item: current.answer.item || null })
    if (history && !history.some(a => a.event === answer.event)) history.push({ ...answer })
    const next = { ...s, inbox: { ...s.inbox, [id]: { ...current, ...itemClose, ...(history ? { answerHistory: history } : {}), status: snooze ? 'pending' : status, snoozeUntil: snooze ? now.getTime() + WEEK_MS : null, snoozeWakePending: reconcileWake ? current.askEvent : null, snoozeWakeRetryAt: null, ...(snooze ? { batch: null, item: null, askEvent: null, deliveryKey: `${entry.id}-after-${hash(entry.askEvent).slice(0, 16)}` } : {}), answer, answerError: null } } }
    if (entry.source?.kind === 'idea' && s.ideas?.[entry.source.id]) next.ideas = { ...s.ideas, [entry.source.id]: { ...s.ideas[entry.source.id], status: snooze ? 'open' : status, answer } }
    if (entry.source?.kind === 'proposal' && status === 'rejected') {
      const key = proposalRef.key
      const current = proposalStatus(home, proposalRef, s)
      next.proposals = { ...s.proposals, [key]: { ...current, status: 'rejected', rev: (current?.rev || 0) + 1, decided: localDate(now), owner_words: answer.answer, approval: answer } }
    }
    if (entry.source?.kind === 'lead') {
      const lead = s.leads[entry.source.id]
      next.leads = { ...s.leads, [lead.id]: { ...lead, ...(snooze ? { snoozeUntil: now.getTime() + WEEK_MS } : { status, decided: localDate(now), ownerSaid: answer.answer, approval: { ...answer, item: entry.item } }) } }
    }
    if (entry.source?.kind === 'retirement' && !snooze) {
      next.inbox[id].cleanup = { pending: true, removed: [], error: 'Retirement cleanup pending; retry goal_close if interrupted.' }
      next.inbox[id].cleanupError = next.inbox[id].cleanup.error
      const slug = entry.source.slug
      const goal = s.goals[slug]
      next.goals = { ...s.goals, [slug]: { ...goal, status: 'closed', checkpointRevision: (goal.checkpointRevision || 0) + 1, closed: localDate(now), closedReason: 'Owner approved retirement after quiet check-ins', checkin: null, approvals: { ...goal.approvals, retired: { ...answer, item: entry.item } } } }
      return pruneClosedGoalHealth(markGoalIdeasClosed(next, slug, now.getTime()))
    }
    return next
  }, env)
  const wakeWarning = closeItems && (status === 'snoozed' || Number.isFinite(entry.snoozeUntil))
    ? await syncSnoozeWake({ home, id, orca, env, now })
    : null
  const error = closeItems ? await closeDecisionItem(home, id, orca, env, now) : null
  if (entry.source?.kind === 'proposal' && status === 'rejected') materialize(home, proposalRef, env)
  let cleanup = null
  if (entry.source?.kind === 'retirement' && status === 'confirmed') {
    cleanup = await cleanupRetirement({ home, entry, orca, env, now })
  }
  return { id, status, answer, ...(wakeWarning ? { wake_warning: wakeWarning } : {}), ...(error ? { item_close_error: error } : {}), ...(entry.source?.kind === 'retirement' && status === 'confirmed' ? refreshGoalIdeas(home, env, now) : {}), ...(entry.source?.kind === 'retirement' && status === 'confirmed' ? { goal: entry.source.slug, goal_status: 'closed', cleanup } : {}) }
}
