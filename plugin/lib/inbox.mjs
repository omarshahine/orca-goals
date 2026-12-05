// Durable owner decisions. A reserved daily slot becomes spent only after
// Orca confirms the item ask; retries recover by the entry's file link.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { itemAsk, itemEvents, ownerItemAnswer } from './approval.mjs'
import { readJson, readText, writeInHome } from './files.mjs'
import { resolveWritable } from './guard.mjs'
import { localDate } from './paths.mjs'
import { readState, updateState } from './state.mjs'
import { parseDoc } from './frontmatter.mjs'
import { releaseGoalLeads } from './goal-hierarchy.mjs'
import { pruneClosedGoalHealth } from './health.mjs'
import { botShell, psq, shq } from './platform.mjs'

const LEASE_MS = 5 * 60000
const WEEK_MS = 7 * 86400000
const PRIORITY = { repair: 4, lead: 3, proposal: 2, retirement: 2, forget: 1 }
const byPriority = (a, b) => b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
const hash = text => createHash('sha256').update(text).digest('hex')
export const leadSnapshot = lead => JSON.stringify([lead.statement, lead.kind, lead.confidence, lead.evidence, lead.confirmIf, lead.rejectIf, lead.status])
const bodyPath = id => `mind/inbox/${id}.md`

function inWindow(now) { return now.getHours() >= 8 && now.getHours() < 20 }
function sent(home, state, day) {
  return Boolean(state.deliveryReceipts?.[day] || state.lastMessageDate === day || existsSync(join(home, `mind/messages/${day}.sent`)))
}

export function sourceCurrent(home, state, entry, env, now, forAnswer = false) {
  if (!forAnswer && entry.goal && entry.kind !== 'retirement') {
    const goal = state.goals?.[entry.goal]
    if (!goal || goal.muted || !['active', 'paused'].includes(goal.status) || (entry.deliveryEpoch || 0) !== (goal.deliveryEpoch || 0)) return false
  }
  const source = entry.source
  if (!source) return true
  if (source.kind === 'lead') {
    const lead = state.leads?.[source.id]
    return Boolean(lead && lead.status === 'open' && ['medium', 'high'].includes(lead.confidence) &&
      leadSnapshot(lead) === source.snapshot && (!lead.snoozeUntil || lead.snoozeUntil <= now.getTime()))
  }
  if (source.kind === 'proposal') {
    const text = readText(resolveWritable(home, source.path, env), null)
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
  if (source.kind === 'forget') return readText(join(home, 'MEMORY.md'), '').includes(source.fact)
  return false
}

export function enqueueDecision(home, input, env = process.env, now = new Date()) {
  if (!Object.hasOwn(PRIORITY, input.kind)) throw new Error('unknown inbox kind')
  for (const [field, max] of [['subject', 200], ['body', 4000]]) {
    if (typeof input[field] !== 'string' || !input[field].trim() || input[field].length > max) throw new Error(`inbox ${field} is required (maximum ${max})`)
  }
  const state = readState(home, env)
  if (input.goal !== undefined && (typeof input.goal !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.goal) || !Object.hasOwn(state.goals || {}, input.goal))) throw new Error('inbox goal must name an existing goal')
  const goal = input.goal || null
  const deliveryEpoch = goal ? state.goals[goal].deliveryEpoch || 0 : 0
  const identity = input.identity || JSON.stringify([input.kind, input.source || null, input.subject.trim(), input.body.trim()])
  const id = hash(identity).slice(0, 32)
  // Recognize scoped IDs from the first hierarchy runtime without duplicating its cards.
  const existing = state.inbox?.[id] || Object.values(state.inbox || {}).find(e => e.goal && e.id === hash(JSON.stringify([identity, e.goal])).slice(0, 32))
  if (existing) return { ...(goal ? linkDecisionGoal(home, existing.id, goal, env) : existing), enqueued: false }
  const entry = { id, kind: input.kind, source: input.source || null, subject: input.subject.trim(), body: input.body.trim(), status: 'pending', createdAt: now.getTime(), priority: PRIORITY[input.kind], ...(goal ? { goal, deliveryEpoch } : {}) }
  let enqueued = false
  updateState(home, s => {
    enqueued = !s.inbox?.[id]
    if (!enqueued) return s
    const current = s.goals?.[goal]
    const suppressed = goal && input.kind !== 'retirement' && (current?.muted || (current?.deliveryEpoch || 0) !== deliveryEpoch || !['active', 'paused'].includes(current?.status))
    return { ...s, inbox: { ...(s.inbox || {}), [id]: { ...entry, ...(suppressed ? { status: 'muted' } : {}) } } }
  }, env)
  writeInHome(home, bodyPath(id), contextFor(entry) + '\n', env)
  const saved = readState(home, env).inbox[id]
  return { ...(goal && saved.goal !== goal ? linkDecisionGoal(home, id, goal, env) : saved), enqueued }
}

// Associate already-created suggestion receipts without changing their decision identity.
export function linkDecisionGoal(home, id, goal, env = process.env) {
  updateState(home, s => {
    const entry = s.inbox?.[id]
    const current = typeof goal === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(goal) && Object.hasOwn(s.goals || {}, goal) ? s.goals[goal] : null
    if (!entry || !current) return s
    if (entry.source?.kind === 'lead' && current.status === 'closed') return releaseGoalLeads(s, goal)
    if (entry.goal && entry.goal !== goal) return s
    if (entry.goal) return s
    const suppressed = current.muted || !['active', 'paused'].includes(current.status)
    const running = s.deliveryReservation?.id === id && s.deliveryReservation.running
    const next = { ...s, inbox: { ...s.inbox, [id]: { ...entry, goal, releasedFromGoal: null, deliveryEpoch: current.deliveryEpoch || 0, ...(suppressed && !running && entry.status === 'pending' ? { status: entry.source?.kind === 'lead' ? 'held' : 'muted' } : {}) } } }
    if (entry.source?.kind === 'lead' && s.leads?.[entry.source.id]) next.leads = { ...s.leads, [entry.source.id]: { ...s.leads[entry.source.id], goal, releasedFromGoal: null } }
    if (suppressed && !running && s.deliveryReservation?.id === id) next.deliveryReservation = null
    return next
  }, env)
  const state = readState(home, env)
  const entry = state.inbox?.[id]
  if (!entry) return { id, linkWarning: `Suggestion ${id} is unavailable; reference from goal ${goal} was skipped.` }
  if (entry.source?.kind === 'lead' && state.goals?.[goal]?.status === 'closed') return { ...entry, linkWarning: `Goal ${goal} is closed; shared lead ${id} stays in the global inbox.` }
  if (entry.goal !== goal) return { ...entry, linkWarning: entry.goal ? `Suggestion ${id} belongs to goal ${entry.goal}; goal ${goal} keeps it as a reference without moving its ask.` : `Suggestion ${id}: unknown goal ${goal}; association skipped.` }
  return entry
}

export function enqueueLead(home, lead, env = process.env, now = new Date()) {
  if (lead?.status !== 'open' || typeof lead.id !== 'string' || typeof lead.statement !== 'string' || !lead.statement ||
      !['medium', 'high'].includes(lead.confidence) || !Array.isArray(lead.evidence) || !lead.evidence.length || !lead.evidence.every(e => typeof e === 'string')) return null
  const entry = enqueueDecision(home, { kind: 'lead', subject: lead.statement.slice(0, 200), body: `Possible standing goal: ${lead.statement}\n\nWhy: ${lead.evidence[0]}\n\nYes confirms the lead for discussion; it does not create or run a goal.`, source: { kind: 'lead', id: lead.id, snapshot: leadSnapshot(lead) } }, env, now)
  if (lead.goal) linkDecisionGoal(home, entry.id, lead.goal, env)
  if (lead.snoozeUntil > now.getTime()) updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], snoozeUntil: lead.snoozeUntil } } }), env)
  return entry
}

export function enqueueProposal(home, path, key, env = process.env, now = new Date()) {
  const text = readText(resolveWritable(home, path, env), null)
  if (text === null) return null
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
  return enqueueDecision(home, { kind: 'proposal', subject: 'Review a proposed change', body: body.slice(0, 3900) || 'Review the proposed change.', identity: `proposal:${hash(body)}`, source: { kind: 'proposal', path, key, snapshot: hash(text) } }, env, now)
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
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || goal.status !== 'active' || !goal.item || !goal.checkin) continue
    const doc = readText(join(home, 'goals', slug, 'GOAL.md'), null)
    if (doc === null) continue
    const threshold = retirementThreshold(doc)
    if (!threshold || goal.quietCadences < threshold || goal.quietGoalHash !== hash(doc)) continue
    const source = { kind: 'retirement', slug, epoch: goal.retirementEpoch, threshold, goalHash: hash(doc), schedule: goal.checkin }
    enqueueDecision(home, { kind: 'retirement', source, identity: `retirement:${JSON.stringify(source)}`, subject: `Stop ${goal.title || slug}?`.slice(0, 200), body: `The last ${goal.quietCadences} scheduled checks found no change. Approve stops this goal and removes its scheduled check-in. Its files stay as a record. Not now keeps it active and snoozes this question for seven days.` }, env, now)
  }
}

export function pendingDecisions(home, env = process.env, now = new Date()) {
  const state = readState(home, env)
  return Object.values(state.inbox || {}).filter(entry => entry.status === 'pending' &&
    (!entry.snoozeUntil || entry.snoozeUntil <= now.getTime()) && sourceCurrent(home, state, entry, env, now))
    .sort(byPriority)
}

export function deliveryDue(home, env = process.env, now = new Date()) {
  const state = readState(home, env)
  return inWindow(now) && !state.paused && !sent(home, state, localDate(now)) &&
    !(state.deliveryReservation?.until > now.getTime()) && pendingDecisions(home, env, now).length > 0
}

export function deliveryCommand(home, bot, reservation, env = process.env) {
  const shell = botShell()
  const argv = [readState(home, env).nodePath || process.execPath, join(home, 'mind/bin/deliver.mjs'), '--bot', bot, '--token', reservation.token]
  return { shell, command: (shell === 'powershell' ? '& ' : '') + argv.map(shell === 'powershell' ? psq : shq).join(' ') }
}

export function prepareDelivery(home, env = process.env, now = new Date()) {
  if (!inWindow(now)) return null
  let reserved = null
  updateState(home, s => {
    reserved = null
    const day = localDate(now)
    if (s.paused || sent(home, s, day) || (s.deliveryReservation?.until > now.getTime())) return s
    const inbox = { ...(s.inbox || {}) }
    for (const [id, entry] of Object.entries(inbox)) {
      if (entry.status === 'pending' && (!entry.snoozeUntil || entry.snoozeUntil <= now.getTime()) && !sourceCurrent(home, s, entry, env, now)) inbox[id] = { ...entry, status: 'stale' }
    }
    const entry = Object.values(inbox).filter(e => e.status === 'pending' && (!e.snoozeUntil || e.snoozeUntil <= now.getTime()) && sourceCurrent(home, s, e, env, now))
      .sort(byPriority)[0]
    if (!entry) return { ...s, inbox }
    reserved = { id: entry.id, token: randomUUID(), day, until: now.getTime() + LEASE_MS, running: false }
    return { ...s, inbox, deliveryReservation: reserved }
  }, env)
  return reserved
}

function contextFor(entry) { return `${entry.subject}\n\n${entry.body}\n\nDecision ${entry.id}` }
function askFor(entry, botId) {
  return { question: `${entry.kind === 'retirement' ? 'Stop this standing goal' : entry.kind === 'lead' ? 'Explore this standing goal' : 'Review this suggestion'} (${entry.id.slice(0, 8)})?`, context: contextFor(entry), options: entry.kind === 'retirement' ? ['Approve', 'Not now'] : entry.kind === 'lead' ? ['Yes', 'No', 'Not now'] : ['Review', 'Dismiss', 'Not now'], botId, sinceMs: entry.createdAt - 1 }
}

export async function deliverInbox({ home, bot, orca, env = process.env, now = new Date(), token = null }) {
  // Consume authenticated owner decisions before considering refreshed lead snapshots.
  for (const entry of Object.values(readState(home, env).inbox || {})) {
    if (entry.status === 'delivered') {
      try { await resolveDecision({ home, id: entry.id, orca, env, now }) }
      catch (err) {
        // One inaccessible or changed suggestion must not block unrelated work.
        updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], answerError: { message: err.message, at: now.getTime() } } } }), env)
      }
    }
  }
  seedLeadInbox(home, env, now)
  seedRetirementInbox(home, env, now)
  const reservation = token ? readState(home, env).deliveryReservation : prepareDelivery(home, env, now)
  if (!reservation || (token && reservation.token !== token) || !inWindow(now)) return { status: 'hold' }
  token = reservation.token
  let claimed = false
  updateState(home, s => {
    claimed = false
    const r = s.deliveryReservation
    if (!r || r.token !== token || r.running || r.until <= now.getTime() || s.paused || sent(home, s, localDate(now))) return s
    claimed = true
    return { ...s, deliveryReservation: { ...r, running: true } }
  }, env)
  if (!claimed) return { status: 'hold' }
  try {
    let state = readState(home, env)
    let entry = state.inbox[reservation.id]
    if (!sourceCurrent(home, state, entry, env, now)) return { status: 'hold' }
    const botId = readJson(join(home, 'bot.json'), {}).id
    if (typeof botId !== 'string' || !botId) throw new Error('bot identity unavailable')
    const spec = askFor(entry, botId)
    const file = writeInHome(home, bodyPath(entry.id), spec.context + '\n', env)
    let item = entry.item
    if (!item) {
      const listed = await orca.call(['bot', 'item', 'list', '--bot', bot, '--all', '--link', file, '--limit', '100'])
      if (!Array.isArray(listed.items) || listed.nextCursor || listed.items.length > 1) throw new Error('could not uniquely recover the inbox item')
      item = listed.items[0]?.number ?? listed.items[0]?.id
      if (!item) {
        const added = await orca.call(['bot', 'item', 'add', '--title', entry.subject, '--description-file', file, '--done-means', 'The owner decides whether to discuss, dismiss or defer this suggestion.', '--link', file])
        item = added.item?.number ?? added.item?.id
      }
      if (!Number.isInteger(Number(item)) || Number(item) < 1) throw new Error('inbox item number unavailable')
      item = Number(item)
      updateState(home, s => {
        if (s.deliveryReservation?.token !== token) throw new Error('delivery reservation changed before saving the item')
        return { ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], item } } }
      }, env)
    }
    let events = await itemEvents(orca, item)
    let ask = itemAsk(events, spec)
    if (!ask || ask.id === entry.askEvent) {
      const shown = await orca.itemShow(item)
      if (['done', 'canceled'].includes(shown.item?.status)) {
        updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], status: 'closed' } } }), env)
        return { status: 'closed', id: entry.id, item }
      }
      // The complete event scan found no recoverable ask. Reconcile any prior
      // posting attempt to the current version, so a failed set can retry.
      if (!Number.isInteger(shown.item?.version)) throw new Error('item version unavailable; refusing an unguarded ask')
      state = readState(home, env)
      entry = state.inbox[entry.id]
      if (!sourceCurrent(home, state, entry, env, now) || state.deliveryReservation?.token !== token || state.paused || sent(home, state, localDate(now))) throw new Error('decision changed before delivery')
      updateState(home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], posting: { version: shown.item.version, at: now.getTime() } } } }), env)
      await orca.call(['bot', 'item', 'set', String(item), '--expected-version', String(shown.item.version), '--status', 'needs-you', '--comment-file', file, '--ask', spec.question, ...spec.options.flatMap(option => ['--option', option])])
      events = await itemEvents(orca, item)
      ask = itemAsk(events, spec)
    }
    if (!ask) throw new Error('Orca did not return the posted decision ask')
    const receipt = { id: entry.id, item, askEvent: ask.id, at: now.toISOString() }
    updateState(home, s => {
      if (s.deliveryReservation?.token !== token) {
        if (s.deliveryReceipts?.[localDate(now)]?.askEvent === ask.id) return s
        throw new Error('delivery reservation changed before recording the receipt')
      }
      return { ...s, lastMessageDate: localDate(now), deliveryReceipts: { ...(s.deliveryReceipts || {}), [localDate(now)]: receipt }, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], status: 'delivered', item, askEvent: ask.id, deliveredAt: now.getTime() } } }
    }, env)
    writeInHome(home, `mind/messages/${localDate(now)}.sent`, JSON.stringify(receipt) + '\n', env)
    return { status: 'delivered', ...receipt }
  } finally {
    updateState(home, s => s.deliveryReservation?.token === token ? { ...s, deliveryReservation: null } : s, env)
  }
}

export async function resolveDecision({ home, id, orca, env = process.env, now = new Date() }) {
  const entry = readState(home, env).inbox?.[id]
  if (!entry) throw new Error('no inbox decision with that id')
  if (entry.status !== 'delivered') return { id, status: entry.status, ...(entry.source?.kind === 'retirement' && entry.status === 'confirmed' ? { goal: entry.source.slug, goal_status: 'closed', cleanup: entry.cleanup } : {}) }
  if (entry.source?.kind === 'retirement' && !sourceCurrent(home, readState(home, env), entry, env, now)) {
    updateState(home, s => {
      const current = s.inbox?.[id]
      if (current?.status !== 'delivered' || current.askEvent !== entry.askEvent || sourceCurrent(home, s, current, env, now)) return s
      return { ...s, inbox: { ...s.inbox, [id]: { ...current, status: 'stale', staleReason: 'Goal changed after retirement was proposed' } } }
    }, env)
    if (readState(home, env).inbox[id].status === 'stale') return { id, status: 'stale' }
  }
  const botId = readJson(join(home, 'bot.json'), {}).id
  const answer = ownerItemAnswer(await itemEvents(orca, entry.item), { ...askFor(entry, botId), askId: entry.askEvent })
  if (!answer) return { id, status: 'awaiting-owner' }
  let status
  updateState(home, s => {
    const current = s.inbox?.[id]
    if (current?.status !== 'delivered' || current.askEvent !== entry.askEvent) throw new Error('decision changed while reading its answer')
    const lead = entry.source?.kind === 'lead' && s.leads?.[entry.source.id]
    const identityDecision = lead && lead.status === 'open' && lead.statement === JSON.parse(entry.source.snapshot)[0] && ['No', 'Not now'].includes(answer.answer)
    if (!identityDecision && !sourceCurrent(home, s, entry, env, now, true)) {
      if (entry.source?.kind !== 'retirement') throw new Error('the suggestion changed; ask about the current version instead')
      status = 'stale'
      return { ...s, inbox: { ...s.inbox, [id]: { ...current, status, staleReason: 'Goal changed after retirement was proposed' } } }
    }
    const snooze = answer.answer === 'Not now'
    status = snooze ? 'snoozed' : ['No', 'Dismiss'].includes(answer.answer) ? 'rejected' : 'confirmed'
    const next = { ...s, inbox: { ...s.inbox, [id]: { ...current, status: snooze ? 'pending' : status, snoozeUntil: snooze ? now.getTime() + WEEK_MS : null, answer, answerError: null } } }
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
      return pruneClosedGoalHealth(releaseGoalLeads(next, slug))
    }
    return next
  }, env)
  let cleanup = null
  if (entry.source?.kind === 'retirement' && status === 'confirmed') {
    try {
      const { publishGoalStatus, removeGoalAutomations } = await import('./tools/goals.mjs')
      cleanup = await removeGoalAutomations({ home, slug: entry.source.slug, item: readState(home, env).goals[entry.source.slug].item, orca })
      publishGoalStatus(home, entry.source.slug, env)
    } catch (err) { cleanup = { ...cleanup, removed: cleanup?.removed || [], error: [cleanup?.error, `Retirement cleanup incomplete: ${err.message}. Retry goal_close.`].filter(Boolean).join('; ') } }
    try { updateState(home, s => ({ ...s, inbox: { ...s.inbox, [id]: { ...s.inbox[id], cleanup, cleanupError: cleanup.error || null } } }), env) }
    catch (err) { cleanup = { ...cleanup, error: `Could not record retirement cleanup: ${err.message}. The recorded pending marker remains; retry goal_close.` } }
  }
  return { id, status, answer, ...(entry.source?.kind === 'retirement' && status === 'confirmed' ? { goal: entry.source.slug, goal_status: 'closed', cleanup } : {}) }
}
