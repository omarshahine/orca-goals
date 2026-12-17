// Per-bot, per-host ordinary notifications. Task reports and approval gates
// keep their existing channels; this allowance never claims cross-host idleness.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { localDate } from './paths.mjs'
export function deliveryPolicy(state) {
  const p = state.deliveryPolicy || {}
  return { limit: p.limit ?? 1, unansweredDays: p.unansweredDays ?? 7, start: p.start ?? '08:00', end: p.end ?? '20:00', timezone: p.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone }
}
export function validatePolicy(value) {
  if (!Number.isInteger(value.limit) || value.limit < 0 || value.limit > 2) throw new Error('ordinary delivery limit must be 0, 1 or 2')
  if (value.unansweredDays !== undefined && (!Number.isInteger(value.unansweredDays) || value.unansweredDays < 1 || value.unansweredDays > 365)) throw new Error('unansweredDays must be an integer from 1 to 365')
  for (const key of ['start', 'end']) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value[key])) throw new Error('waking hours must use HH:MM')
  const minutes = text => Number(text.slice(0, 2)) * 60 + Number(text.slice(3))
  if ((minutes(value.end) - minutes(value.start) + 1440) % 1440 < 60) throw new Error('waking window must last at least one hour')
  if (typeof value.timezone !== 'string' || !value.timezone) throw new Error('timezone must be an IANA timezone name')
  new Intl.DateTimeFormat('en', { timeZone: value.timezone }).format()
  return value
}
export function deliveryClock(state, now) {
  const policy = deliveryPolicy(state)
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: policy.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(p => [p.type, p.value]))
  const time = `${parts.hour}:${parts.minute}`
  const awake = policy.start < policy.end ? time >= policy.start && time < policy.end : time >= policy.start || time < policy.end
  return { day: `${parts.year}-${parts.month}-${parts.day}`, awake, policy }
}
export function deliveryCount(home, state, now) {
  const { day } = deliveryClock(state, now)
  const receipts = new Map()
  for (const [key, r] of Object.entries(state.deliveryReceipts || {})) {
    if (r.at && Number.isFinite(Date.parse(r.at)) ? deliveryClock(state, new Date(r.at)).day === day : key === day) receipts.set(r.askEvent || r.id || key, r)
  }
  for (const r of state.ordinaryDeliveries || []) if (deliveryClock(state, new Date(r.at)).day === day) receipts.set(r.askEvent, r)
  // A marker backed by a dated receipt is already counted in its actual
  // timezone day. Only undated legacy sends need the conservative floor.
  const undated = state.deliveryReceipts?.[localDate(now)]
  const undatedLegacy = undated && (!undated.at || !Number.isFinite(Date.parse(undated.at)))
  return Math.max(receipts.size, unknownLegacy(home, state, now) || undatedLegacy ? 1 : 0)
}
function unknownLegacy(home, state, now) {
  const day = localDate(now)
  const marker = state.lastMessageDate === day || existsSync(join(home, `mind/messages/${day}.sent`))
  const known = Boolean(state.deliveryReceipts?.[day]) || [...Object.values(state.deliveryReceipts || {}), ...(state.ordinaryDeliveries || [])].some(r => r.at && Number.isFinite(Date.parse(r.at)) && localDate(new Date(r.at)) === day)
  return marker && !known
}

export function deliveryFull(home, state, now) { return deliveryCount(home, state, now) >= deliveryPolicy(state).limit }
export function deliveryAwake(state, now) { return deliveryClock(state, now).awake }
export function spendDelivery(state, receipt, now, home) {
  const sentAt = new Date(receipt.at)
  const day = deliveryClock(state, sentAt).day
  const cutoff = now.getTime() - 32 * 86400000
  const inherited = unknownLegacy(home, state, now) ? [{ id: 'legacy', askEvent: `legacy:${deliveryClock(state, now).day}`, at: now.toISOString(), migrated: true }] : []
  const previous = new Map((state.ordinaryDeliveries || []).map(r => [r.askEvent, r]))
  for (const [date, r] of Object.entries(state.deliveryReceipts || {})) {
    const askEvent = r.askEvent || r.id || `legacy:${date}`
    if (r.at && Number.isFinite(Date.parse(r.at))) previous.set(askEvent, { ...r, askEvent })
    else if (date === deliveryClock(state, now).day || date === localDate(now)) previous.set(askEvent, { ...r, askEvent, at: now.toISOString(), migrated: true })
  }
  return { ...state, lastMessageDate: localDate(sentAt),
    deliveryReceipts: Object.fromEntries(Object.entries({ ...state.deliveryReceipts, [day]: receipt }).filter(([key]) => key >= new Date(cutoff).toISOString().slice(0, 10))),
    ordinaryDeliveries: [...inherited, ...[...previous.values()].filter(r => Date.parse(r.at) >= cutoff && r.askEvent !== receipt.askEvent), receipt].slice(-128) }
}
