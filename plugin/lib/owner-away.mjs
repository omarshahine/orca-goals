import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryClock, deliveryPolicy } from './delivery-policy.mjs'
import { approvalDecision, pendingDecisionsFromState, sourceCurrent } from './inbox.mjs'
import { readState, updateState } from './state.mjs'
import { listGoals } from './tools/goals.mjs'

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

export function ownerDigestDue({ home, env, now, botId, subjects }) {
  try {
    const state = readState(home, env)
    if (!eligible(home, state, botId, now)) return false
    const { day } = deliveryClock(state, now)
    const { lastDigestDay, lastSummaryWeek } = state.ownerAway
    if (lastDigestDay >= day) return false
    return !lastSummaryWeek || lastSummaryWeek < monday(day) || waitingDecisionCount(home, env, state, now, subjects) > 0
  } catch {
    return false
  }
}

function digestPayload(home, env, state, now, weekly) {
  const waiting = waitingDecisionCount(home, env, state, now)
  if (!weekly && !waiting) return null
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
export async function runOwnerDigest({ home, env, orca, now, botId, clock = Date.now }) {
  let claim
  let attempted = false
  try {
    if (!ownerDigestDue({ home, env, now, botId })) return
    if (!(await ownerAwayCapabilities(orca)).digest) return
    const token = randomUUID()
    let payload
    updateState(home, state => {
      claim = null
      const current = new Date(clock())
      if (!eligible(home, state, botId, current)) return state
      const away = state.ownerAway
      const { day } = deliveryClock(state, current)
      if (away.lastDigestDay >= day) return state
      const week = monday(day)
      const weekly = !away.lastSummaryWeek || away.lastSummaryWeek < week
      payload = digestPayload(home, env, state, current, weekly)
      if (!payload) return state
      claim = { token, day, away }
      return { ...state, ownerAway: {
        ...away, lastDigestDay: day, digestDayClaim: token,
        ...(weekly ? { lastSummaryWeek: week, digestWeekClaim: token } : {}),
      } }
    }, env)
    if (!claim) return
    const latest = readState(home, env)
    const beforePost = new Date(clock())
    if (!eligible(home, latest, botId, beforePost) || latest.ownerAway.digestDayClaim !== claim.token ||
        latest.ownerAway.digest.revision !== claim.away.digest.revision || deliveryClock(latest, beforePost).day !== claim.day) return
    attempted = true
    await orca.postOwnerDigest(botId, payload)
  } catch {
    // Never expose connector errors. An attempted post may already be queued.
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
