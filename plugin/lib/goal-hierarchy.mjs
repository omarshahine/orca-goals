// Optional state-only hierarchy and delivery settings. Owner Markdown is never migrated.
import { join } from 'node:path'
import { readText } from './files.mjs'
import { SLUG } from './jobs.mjs'
const record = (state, slug) => typeof slug === 'string' && SLUG.test(slug) && Object.hasOwn(state.goals || {}, slug) ? state.goals[slug] : null
export function hierarchyView(state, slug) {
 const goal = record(state, slug)
 const children = Object.entries(state.goals || {}).filter(([key, g]) => SLUG.test(key) && g && typeof g === 'object' && g.parent === slug).map(([key, g]) => ({ slug: key, title: g.title || key, status: g.status, item: g.item || null }))
 return { parent: goal?.parent || null, completion: goal?.completion || null, muted: goal?.muted === true, children, openChildren: children.filter(g => ['active', 'paused'].includes(g.status)) }
}
export function validateParent(home, state, slug, parent = null) {
 if (typeof slug !== 'string' || !SLUG.test(slug)) throw new Error('invalid goal slug')
 if (parent === null) return null
 if (parent === slug) throw new Error('goal hierarchy cycle')
 const goal = record(state, parent)
 if (!goal || !['active', 'paused'].includes(goal.status) || goal.files === false || readText(join(home, 'goals', parent, 'GOAL.md'), null) === null) throw new Error('parent must be an existing active or paused goal')
 if (goal.parent || hierarchyView(state, slug).children.length) throw new Error('only one subgoal level is supported; no cycles or grandchildren')
 return parent
}
export function muteGoalState(state, slug, muted, evidence, now) {
 const goal = record(state, slug)
 if (!goal || !['active', 'paused'].includes(goal.status)) throw new Error('no active or paused goal')
 if (typeof muted !== 'boolean') throw new Error('muted must be boolean')
 if (Boolean(goal.muted) === muted) return state
 const inbox = { ...state.inbox }; let reservation = state.deliveryReservation
 const epoch = (goal.deliveryEpoch || 0) + 1
 for (const [id, entry] of Object.entries(inbox)) {
  if (entry.goal !== slug || entry.kind === 'retirement') continue
  const running = reservation?.id === id && reservation.running
  if (!muted && entry.source?.kind === 'lead' && ['held', 'muted', 'stale', 'pending'].includes(entry.status)) {
   inbox[id] = { ...entry, status: 'pending', deliveryEpoch: epoch }
  } else if (muted && !running && entry.status === 'pending') {
   inbox[id] = { ...entry, status: entry.source?.kind === 'lead' ? 'held' : 'muted', mutedAt: now.getTime() }
   if (reservation?.id === id) reservation = null
  }
 }
 return { ...state, inbox, deliveryReservation: reservation, goals: { ...state.goals, [slug]: { ...goal, muted, deliveryEpoch: epoch, approvals: { ...goal.approvals, [muted ? 'muted' : 'unmuted']: evidence } } } }
}

// A global lead survives the goal that happened to cite it. Owner decisions stay intact.
export function releaseGoalLeads(state, slug) {
 const inbox = { ...state.inbox }; const leads = { ...state.leads }
 for (const [id, entry] of Object.entries(inbox)) if (entry.goal === slug && entry.source?.kind === 'lead') {
  const restore = leads[entry.source.id]?.status === 'open' && ['held', 'muted', 'stale'].includes(entry.status)
  inbox[id] = { ...entry, goal: null, deliveryEpoch: 0, releasedFromGoal: slug, ...(restore ? { status: 'pending' } : {}) }
 }
 for (const [id, lead] of Object.entries(leads)) if (lead?.goal === slug) leads[id] = { ...lead, goal: null, releasedFromGoal: slug }
 return { ...state, inbox, leads }
}
