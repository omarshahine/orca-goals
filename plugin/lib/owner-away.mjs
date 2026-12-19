import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryClock } from './delivery-policy.mjs'
import { sourceCurrent } from './inbox.mjs'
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

function digestPayload(home, env, state, now, weekly) {
  const waiting = Object.values(state.inbox || {}).filter(entry =>
    ['pending', 'delivered'].includes(entry.status) && !entry.recoveryError &&
    !(entry.snoozeUntil > now.getTime()) && sourceCurrent(home, state, entry, env, now)
  ).length
  if (!weekly && !waiting) return null
  const count = `${waiting} decision${waiting === 1 ? '' : 's'} waiting`
  if (!weekly) return count
  const titles = listGoals(home, env).filter(goal => goal.status === 'active')
    .map(goal => state.goals?.[goal.slug]?.title)
    .map(title => typeof title === 'string' ? title.replace(/[\p{C}\p{Z}]+/gu, ' ').trim() : '')
    .filter(Boolean)
  const lines = [count, '', `Weekly summary: ${titles.length} active goal${titles.length === 1 ? '' : 's'}`]
  for (const title of titles.slice(0, 10)) lines.push(`• ${Array.from(title).slice(0, 100).join('')}`)
  if (titles.length > 10) lines.push(`${titles.length - 10} more`)
  return lines.join('\n')
}

// Orca assigns a fresh post ID on every CLI invocation. Claim the calendar
// slot before posting so a crash or lost response cannot queue it twice.
export async function runOwnerDigest({ home, env, orca, now, botId }) {
  try {
    const initial = readState(home, env)
    if (!eligible(home, initial, botId, now)) return
    const { day } = deliveryClock(initial, now)
    if (initial.ownerAway.lastDigestDay >= day) return
    if (!(await ownerAwayCapabilities(orca)).digest) return
    let payload
    updateState(home, state => {
      payload = null
      if (!eligible(home, state, botId, now)) return state
      const away = state.ownerAway
      const { day } = deliveryClock(state, now)
      if (away.lastDigestDay >= day) return state
      const week = monday(day)
      const weekly = !away.lastSummaryWeek || away.lastSummaryWeek < week
      payload = digestPayload(home, env, state, now, weekly)
      if (!payload) return state
      return { ...state, ownerAway: { ...away, lastDigestDay: day, ...(weekly ? { lastSummaryWeek: week } : {}) } }
    }, env)
    if (!payload || !eligible(home, readState(home, env), botId, now)) return
    await orca.postOwnerDigest(botId, payload)
  } catch {
    // A missing connector or uncertain queue result cannot interrupt inbox
    // delivery. Never print transport errors, which can contain private data.
  }
}
