// Full records have finite retention. Small immutable identity receipts and
// posted question/answer evidence outlive that retention and prevent repeats.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createAtomicExclusiveInHome, readJson, readText, removeInHome } from './files.mjs'
import { answeredDecisionAsk, decisionItem } from './decision-items.mjs'
import { readState, updateState } from './state.mjs'
export const IDEA_RETENTION = { unansweredMs: 30 * 86400000, answerGraceMs: 30 * 86400000, archiveMs: 90 * 86400000, maxArchive: 500 }
export function ideaAnswerDeadline(card) {
  const archived = card.ideaArchivedAt ?? Math.max(card.createdAt || 0, Date.parse(card.answer?.at || '') || 0) + IDEA_RETENTION.unansweredMs
  return archived + IDEA_RETENTION.answerGraceMs
}
function needsFinalScan(state, card) {
  return card?.kind === 'idea' && card.askEvent && !card.ideaAskRetired &&
    !answeredDecisionAsk(card) && ['closed', 'expired', 'stale'].includes(card.status) && decisionItem(state, card)
}
export function markGoalIdeasClosed(state, slug, time) {
  const inbox = { ...state.inbox }
  for (const [id, card] of Object.entries(inbox)) {
    if (card.kind === 'idea' && card.goal === slug && card.askEvent) inbox[id] = { ...card, goalClosedAt: card.goalClosedAt ?? time }
  }
  return { ...state, inbox }
}
export function ideaRetirementCutoff(state, card, time) {
  if (!needsFinalScan(state, card)) return null
  const goal = card.goal && state.goals?.[card.goal]
  const goalClosed = card.goal && (!goal || ['closed', 'deleted'].includes(goal.status))
  const cutoff = Math.min(ideaAnswerDeadline(card), card.goalClosedAt ?? (goalClosed ? (card.status === 'closed' ? card.ideaArchivedAt ?? time : time) : Infinity))
  return time >= cutoff ? cutoff : null
}
const hash = text => createHash('sha256').update(text).digest('hex')
export const ideaDecisionId = id => hash(`idea:${id}`).slice(0, 32)
const identityPath = id => `mind/ideas/identities/${id}.json`
const archivePath = id => `mind/ideas/archive/${id}.json`
const terminal = status => ['confirmed', 'rejected', 'closed', 'expired', 'stale', 'unrecoverable'].includes(status)
const core = idea => JSON.stringify([idea.id, idea.title, idea.why_now, idea.expected_value, idea.evidence, idea.goal, idea.createdAt, idea.snapshot])
// Full posted contexts live outside state after retention; explicit item mail
// can hydrate a single decision (and its batch), without a growing state index.
export function readArchivedIdeaDecision(home, id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return null
  const dir = join(home, 'mind/ideas/decisions', id)
  if (!existsSync(dir)) return null
  const versions = readdirSync(dir).filter(n => /^\d+\.json$/.test(n)).sort((a, b) => Number(b.split('.')[0]) - Number(a.split('.')[0]))
  const card = versions.length && readJson(join(dir, versions[0]), null)
  if (card?.id !== id || card.kind !== 'idea') return null
  const body = readText(join(dir, 'body.md'), null)
  return body !== null && hash(body) === card.bodyHash ? { ...card, body } : null
}
function archiveDecision(home, card, env) {
  const previous = readArchivedIdeaDecision(home, card.id)
  const { archiveRevision: ignored, bodyHash: ignoredHash, ...content } = card
  const { archiveRevision: previousRevision, bodyHash: previousHash, ...previousContent } = previous || {}
  if (previous && JSON.stringify(content) === JSON.stringify(previousContent)) return
  const archiveRevision = Math.max(card.archiveRevision || 0, previousRevision || 0) + 1
  const bodyPath = `mind/ideas/decisions/${card.id}/body.md`
  createAtomicExclusiveInHome(home, bodyPath, card.body, env)
  if (readText(join(home, bodyPath), null) !== card.body) throw new Error('archived decision body differs; preserved live card')
  const { body, ...receipt } = card
  const saved = { ...receipt, bodyHash: hash(body), archiveRevision }
  const path = `mind/ideas/decisions/${card.id}/${archiveRevision}.json`
  const text = JSON.stringify(saved) + '\n'
  createAtomicExclusiveInHome(home, path, text, env)
  if (readText(join(home, path), null) !== text) throw new Error('archived decision differs; preserved live card')
}
export function renderIdea(idea, evidence = idea.evidence) {
  return `Why now: ${idea.why_now}\n\nExpected value: ${idea.expected_value}\n\nEvidence:\n${evidence.map(e => `- ${e}`).join('\n')}\n\nAccept opens a discussion. It does not create a goal, run tools or grant permission.`
}
export function lookupIdea(home, state, id) {
  if (!/^[a-f0-9]{32}$/.test(id)) return null
  const record = state.ideas?.[id] || readJson(join(home, identityPath(id)), null) || readJson(join(home, archivePath(id)), null)
  if (!record) return null
  const card = state.inbox?.[ideaDecisionId(id)] || readArchivedIdeaDecision(home, ideaDecisionId(id))
  const deferred = ['pending', 'delivered'].includes(card?.status) && card.answer?.answer === 'Not now' && record.status !== 'rejected'
  return { ...record, ...(deferred ? { status: 'open' } : {}), ...(card && terminal(card.status) ? { status: card.status } : {}) }
}

export function maintainIdeas(home, env = process.env, now = new Date()) {
  if (!Object.keys(readState(home, env).ideas || {}).length && !existsSync(join(home, 'mind/ideas/archive'))) return
  const token = randomUUID(); let acquired = false
  updateState(home, state => {
    acquired = false
    if (state.ideaMaintenance?.until > now.getTime()) return state
    acquired = true
    return { ...state, ideaMaintenance: { token, until: now.getTime() + 5 * 60000 } }
  }, env)
  if (!acquired) return
  try { maintainOwnedIdeas(home, env, now, token) }
  finally { updateState(home, state => state.ideaMaintenance?.token === token ? { ...state, ideaMaintenance: null } : state, env) }
}

function maintainOwnedIdeas(home, env, now, token) {
  const ownsLease = () => readState(home, env).ideaMaintenance?.token === token
  const time = now.getTime()
  const transition = state => {
    let changed = false
    const ideas = { ...state.ideas }; const inbox = { ...state.inbox }
    for (const [id, idea] of Object.entries(ideas)) {
      if (idea.status !== 'open') continue
      const cardId = ideaDecisionId(id); const card = inbox[cardId]
      const goal = idea.goal && state.goals?.[idea.goal]
      const lastOwner = Date.parse(card?.answer?.at || '') || 0
      let status = card && terminal(card.status) && card.status !== 'stale' ? card.status : null
      if (!status && idea.goal && (!goal || ['closed', 'deleted'].includes(goal.status))) status = 'closed'
      if (!status && !(card?.status === 'delivered' && card.deliveredAt && decisionItem(state, card)) && time - Math.max(idea.createdAt, lastOwner) >= IDEA_RETENTION.unansweredMs) status = 'expired'
      if (!status && card?.source?.snapshot !== undefined && card.source.snapshot !== idea.snapshot) status = 'stale'
      if (status) {
        ideas[id] = { ...idea, status, archivedAt: time }; changed = true
        if (card && !['confirmed', 'rejected', 'unrecoverable'].includes(card.status)) inbox[cardId] = { ...card, status, ideaArchivedAt: card.ideaArchivedAt || time, ideaHeld: false }
      } else if (idea.goal && card && ['pending', 'stale'].includes(card.status)) {
        const held = goal?.status === 'paused'
        if (card.status !== 'pending' || Boolean(card.ideaHeld) !== held) { inbox[cardId] = { ...card, status: 'pending', ideaHeld: held }; changed = true }
      }
    }
    // A late owner deferral may keep a posted card live after its full record
    // has compacted. The original card/answer is sufficient to hold or expire it.
    for (const [cardId, card] of Object.entries(inbox)) {
      if (card.kind !== 'idea' || ideas[card.source?.id] || !['pending', 'delivered'].includes(card.status) || card.answer?.answer !== 'Not now') continue
      const goal = card.goal && state.goals?.[card.goal]
      const closed = card.goal && (!goal || ['closed', 'deleted'].includes(goal.status))
      const expired = !(card.status === 'delivered' && card.deliveredAt && decisionItem(state, card)) && time - Math.max(card.createdAt, Date.parse(card.answer.at) || 0) >= IDEA_RETENTION.unansweredMs
      const status = closed ? 'closed' : expired ? 'expired' : card.status
      const held = !closed && !expired && goal?.status === 'paused'
      if (status !== card.status || Boolean(card.ideaHeld) !== held) { inbox[cardId] = { ...card, status, ideaArchivedAt: status !== card.status ? time : card.ideaArchivedAt, ideaHeld: held }; changed = true }
    }
    return changed ? { ...state, ideas, inbox } : state
  }
  const before = readState(home, env)
  if (transition(before) !== before) updateState(home, transition, env)

  const errors = []; const archived = []
  for (const idea of Object.values(readState(home, env).ideas || {})) {
    if (idea.status === 'open') continue
    if (!ownsLease()) return
    try {
      const path = archivePath(idea.id); const payload = JSON.stringify(idea) + '\n'
      createAtomicExclusiveInHome(home, path, payload, env)
      const text = readText(join(home, path), null); const old = text && JSON.parse(text)
      if (!old || core(old) !== core(idea)) throw new Error('archive differs; live record retained')
      const receipt = { id: idea.id, snapshot: idea.snapshot, status: idea.status, createdAt: idea.createdAt, archivedAt: idea.archivedAt || time, coreHash: hash(core(idea)), archiveHash: hash(text), markdownHash: hash(`# ${idea.title}\n\n${renderIdea(idea)}\n`) }
      createAtomicExclusiveInHome(home, identityPath(idea.id), JSON.stringify(receipt) + '\n', env)
      const saved = readJson(join(home, identityPath(idea.id)), null)
      if (saved?.coreHash !== receipt.coreHash || saved.archiveHash !== hash(text)) throw new Error('identity/archive verification failed; live record retained')
      archived.push(idea)
    } catch (error) { errors.push(`${idea.id}: ${error.message}`) }
  }
  if (archived.length) updateState(home, state => {
    if (state.ideaMaintenance?.token !== token) return state
    const ideas = { ...state.ideas }
    for (const idea of archived) if (ideas[idea.id]?.status !== 'open' && ideas[idea.id] && core(ideas[idea.id]) === core(idea)) delete ideas[idea.id]
    return { ...state, ideas }
  }, env)

  let names = []
  try { names = readdirSync(join(home, 'mind/ideas/archive')).filter(n => /^[a-f0-9]{32}\.json$/.test(n)) } catch (error) { if (error.code !== 'ENOENT') errors.push(`Archive scan: ${error.message}`) }
  const records = []
  for (const name of names) {
    const id = name.slice(0, 32)
    let receipt = readJson(join(home, identityPath(id)), null)
    if (!receipt) {
      // Seal existing plugin archive records on upgrade; their immutable
      // identity receipt remains after full-record retention expires.
      try {
        const text = readText(join(home, archivePath(id)), null); const old = text && JSON.parse(text)
        if (!old || old.id !== id || !terminal(old.status) || !Array.isArray(old.evidence)) throw new Error('unrecognized archive preserved')
        receipt = { id, snapshot: old.snapshot, status: old.status, createdAt: old.createdAt, archivedAt: old.archivedAt || statSync(join(home, archivePath(id))).mtimeMs, coreHash: hash(core(old)), archiveHash: hash(text), markdownHash: hash(`# ${old.title}\n\n${renderIdea(old)}\n`) }
        createAtomicExclusiveInHome(home, identityPath(id), JSON.stringify(receipt) + '\n', env)
      } catch (error) { errors.push(`${id}: ${error.message}`); continue }
    }
    records.push({ id, receipt })
  }
  records.sort((a, b) => b.receipt.archivedAt - a.receipt.archivedAt || a.id.localeCompare(b.id))
  const pruned = []
  const currentState = readState(home, env)
  for (const [index, { id, receipt }] of records.entries()) {
    if (index < IDEA_RETENTION.maxArchive && time - receipt.archivedAt < IDEA_RETENTION.archiveMs) continue
    if (!ownsLease()) return
    try {
      const path = archivePath(id); const text = readText(join(home, path), null)
      if (text !== null && hash(text) !== receipt.archiveHash) throw new Error('archive was edited; preserved')
      if (text !== null) removeInHome(home, path, env)
      // Posted context, answers and their full detail file remain an audit.
      const card = currentState.inbox?.[ideaDecisionId(id)]
      if (card?.askEvent || card?.answer) {
        if (terminal(card.status) && !card.itemClose && !needsFinalScan(currentState, card)) { archiveDecision(home, card, env); pruned.push(id) }
      } else {
        const fullPath = `mind/ideas/${id}.md`; const full = readText(join(home, fullPath), null)
        if (full !== null && hash(full) === receipt.markdownHash) removeInHome(home, fullPath, env)
        pruned.push(id)
      }
    } catch (error) { errors.push(`${id}: ${error.message}`) }
  }
  // Repair a crash after archive deletion but before the state checkpoint.
  for (const card of Object.values(currentState.inbox || {})) {
    if (card.kind !== 'idea' || card.itemClose || !terminal(card.status) || needsFinalScan(currentState, card) || !/^[a-f0-9]{32}$/.test(card.source?.id || '')) continue
    const id = card.source.id; const receipt = readJson(join(home, identityPath(id)), null)
    if (!receipt || existsSync(join(home, archivePath(id)))) continue
    if (!ownsLease()) return
    try {
      if (card.askEvent || card.answer) {
        archiveDecision(home, card, env)
        if (!pruned.includes(id)) pruned.push(id)
        continue
      }
      const path = `mind/ideas/${id}.md`; const text = readText(join(home, path), null)
      if (text !== null && hash(text) === receipt.markdownHash) removeInHome(home, path, env)
      if (!pruned.includes(id)) pruned.push(id)
    } catch (error) { errors.push(`${id}: ${error.message}`) }
  }
  if (pruned.length || JSON.stringify(readState(home, env).ideaRetentionErrors || []) !== JSON.stringify(errors.slice(0, 10))) updateState(home, state => {
    if (state.ideaMaintenance?.token !== token) return state
    const inbox = { ...state.inbox }
    for (const id of pruned) { const card = inbox[ideaDecisionId(id)]; if (card && terminal(card.status) && JSON.stringify(card) === JSON.stringify(currentState.inbox?.[card.id])) delete inbox[card.id] }
    return { ...state, inbox, ideaRetentionErrors: errors.slice(0, 10) }
  }, env)
}

// Goal status has already committed. Cleanup errors must not make a caller
// retry the owner's approved action or consume approval again.
export function refreshGoalIdeas(home, env, now) {
  try { maintainIdeas(home, env, now); return {} }
  catch (error) { return { idea_warning: `Idea lifecycle cleanup deferred: ${error.message}. The next precheck retries.` } }
}
