import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryClock, deliveryPolicy } from './delivery-policy.mjs'
import { approvalDecision, pausedSubjects, pendingDecisionsFromState, sourceCurrent } from './inbox.mjs'
import { readState, updateState } from './state.mjs'
import { listGoals } from './tools/goals.mjs'

const DISCOVERY_BACKOFF_MS = 30 * 60000

export async function ownerAwayCapabilities(orca) {
  try {
    const schema = await orca.commandSchema({ timeout: 5000 })
    const post = schema.commands.find(row => row.command === 'bot post')
    return { digest: Array.isArray(post?.flags) && ['to', 'bot', 'text-file'].every(flag => post.flags.includes(flag)), overview: false }
  } catch {
    return { digest: false, overview: false }
  }
}

export function ownerDigestEnabled(state, botId) {
  const consent = state.ownerAway?.digest
  return Boolean(botId && consent?.botId === botId && consent.enabled === true && consent.approval?.askEvent && consent.approval?.event)
}

function eligible(home, state, botId, now) {
  return ownerDigestEnabled(state, botId) && !state.paused && !state.autoApplyHold &&
    existsSync(join(home, 'mind/VERSION')) && deliveryClock(state, now).awake
}

function monday(day) {
  // Arithmetic on the owner's local calendar date, independent of DST.
  const date = new Date(day + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
  return date.toISOString().slice(0, 10)
}

function waitingDecisionCount(home, env, state, now, subjects) {
  const delivered = Object.values(state.inbox || {}).filter(entry =>
    entry.status === 'delivered' && !entry.recoveryError &&
    !(entry.snoozeUntil > now.getTime()) && sourceCurrent(home, state, entry, env, now)
  )
  const pending = pendingDecisionsFromState(home, state, env, now, subjects)
  return delivered.length + (deliveryPolicy(state).limit === 0 ? pending.filter(approvalDecision).length : pending.length)
}

function digestWindow(home, state, botId, now) {
  if (!eligible(home, state, botId, now)) return null
  const away = state.ownerAway
  if (away.discoveryRetry?.revision === away.digest.revision && away.discoveryRetry.at > now.getTime()) return null
  const { day } = deliveryClock(state, now)
  if (away.lastDigestDay >= day) return null
  const week = monday(day)
  return { day, week, weekly: !away.lastSummaryWeek || away.lastSummaryWeek < week }
}

export function ownerDigestDue({ home, env, now, botId, subjects }) {
  try {
    const state = readState(home, env)
    const window = digestWindow(home, state, botId, now)
    return Boolean(window && (window.weekly || waitingDecisionCount(home, env, state, now, subjects) > 0))
  } catch {
    return false
  }
}

function digestPayload(home, env, state, weekly, waiting) {
  const count = `${waiting} decision${waiting === 1 ? '' : 's'} waiting`
  if (!weekly) return count
  const titles = listGoals(home, env).filter(goal => goal.status === 'active')
    .map(goal => {
      const title = state.goals?.[goal.slug]?.title
      return (typeof title === 'string' && title.replace(/[\p{C}\p{Z}]+/gu, ' ').trim()) || goal.slug
    })
  const lines = [count, '', `Weekly summary: ${titles.length} active goal${titles.length === 1 ? '' : 's'}`]
  for (const title of titles.slice(0, 10)) lines.push(`• ${Array.from(title).slice(0, 100).join('')}`)
  if (titles.length > 10) lines.push(`${titles.length - 10} more`)
  return lines.join('\n')
}

// Orca assigns a fresh post ID on every CLI invocation. Claim the calendar
// slot before posting so a crash or lost response cannot queue it twice.
export async function runOwnerDigest({ home, env, orca, now, botId, clock = Date.now, verify }) {
  let claim
  let attempted = false
  try {
    const initial = readState(home, env)
    const initialWindow = digestWindow(home, initial, botId, now)
    if (!initialWindow) return false
    // Share a single scan of parked subjects. Recount against current
    // decisions and delivery policy when claiming a slot or backing off.
    let subjects
    const countWaiting = (state, at) => waitingDecisionCount(home, env, state, at, subjects ??= pausedSubjects(home, env, at))
    if (!initialWindow.weekly && !countWaiting(initial, now)) return false
    const revision = initial.ownerAway.digest.revision
    const backOff = () => updateState(home, state => {
      const current = new Date(clock())
      const window = digestWindow(home, state, botId, current)
      if (!window || state.ownerAway.digest.revision !== revision || !window.weekly && !countWaiting(state, current)) return state
      return { ...state, ownerAway: { ...state.ownerAway, discoveryRetry: { revision, at: current.getTime() + DISCOVERY_BACKOFF_MS } } }
    }, env)
    if (verify) {
      try {
        if (!(await verify())) return false
      } catch {
        backOff()
        return false
      }
    }
    if (!(await ownerAwayCapabilities(orca)).digest) {
      backOff()
      return false
    }
    const token = randomUUID()
    let payload
    updateState(home, state => {
      claim = null
      const current = new Date(clock())
      const window = digestWindow(home, state, botId, current)
      if (!window || state.ownerAway.digest.revision !== revision) return state
      const { day, week, weekly } = window
      const away = state.ownerAway
      const waiting = countWaiting(state, current)
      if (!weekly && !waiting) return state
      payload = digestPayload(home, env, state, weekly, waiting)
      claim = { token, day, away }
      return { ...state, ownerAway: {
        ...away, lastDigestDay: day, digestDayClaim: token,
        ...(weekly ? { lastSummaryWeek: week, digestWeekClaim: token } : {}),
      } }
    }, env)
    if (!claim) return false
    const latest = readState(home, env)
    const beforePost = new Date(clock())
    if (!eligible(home, latest, botId, beforePost) || latest.ownerAway.digestDayClaim !== claim.token ||
        latest.ownerAway.digest.revision !== claim.away.digest.revision || deliveryClock(latest, beforePost).day !== claim.day) return
    attempted = true
    await orca.postOwnerDigest(botId, payload)
    return true
  } catch {
    // An attempted post may already be queued.
    return attempted
  } finally {
    if (claim && !attempted) {
      try {
        updateState(home, state => {
          const away = state.ownerAway
          if (away?.digestDayClaim !== claim.token && away?.digestWeekClaim !== claim.token) return state
          return { ...state, ownerAway: {
            ...away,
            ...(away.digestDayClaim === claim.token ? { lastDigestDay: claim.away.lastDigestDay, digestDayClaim: claim.away.digestDayClaim } : {}),
            ...(away.digestWeekClaim === claim.token ? { lastSummaryWeek: claim.away.lastSummaryWeek, digestWeekClaim: claim.away.digestWeekClaim } : {}),
          } }
        }, env)
      } catch { /* Preserve a conservative claim if state is no longer writable. */ }
    }
  }
}
