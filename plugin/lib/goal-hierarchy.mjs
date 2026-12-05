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
export function muteGoalState(state, slug, muted, evidence) {
 const goal = record(state, slug)
 if (!goal || !['active', 'paused'].includes(goal.status)) throw new Error('no active or paused goal')
 if (typeof muted !== 'boolean') throw new Error('muted must be boolean')
 if (Boolean(goal.muted) === muted) return state
 const reservation = state.deliveryReservation
 const cancel = !reservation?.running && state.inbox?.[reservation?.id]?.goal === slug
 return { ...state, ...(cancel ? { deliveryReservation: null } : {}), goals: { ...state.goals, [slug]: { ...goal, muted, approvals: { ...goal.approvals, [muted ? 'muted' : 'unmuted']: evidence } } } }
}

// A global lead survives the goal that happened to cite it. Owner decisions stay intact.
export function releaseGoalLeads(state, slug) {
 const inbox = { ...state.inbox }; const leads = { ...state.leads }
 for (const [id, entry] of Object.entries(inbox)) if (entry.goal === slug && entry.source?.kind === 'lead') {
  inbox[id] = { ...entry, goal: null, releasedFromGoal: slug }
 }
 for (const [id, lead] of Object.entries(leads)) if (lead?.goal === slug) leads[id] = { ...lead, goal: null, releasedFromGoal: slug }
 return { ...state, inbox, leads }
}
