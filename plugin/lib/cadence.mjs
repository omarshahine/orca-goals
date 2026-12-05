// Orca's supported daily/weekly rules use the host's local calendar.
import { createHash } from 'node:crypto'
import { localDate } from './paths.mjs'

export function cadenceOccurrence(record, now = new Date()) {
  const match = /^FREQ=(DAILY|WEEKLY);(?:BYDAY=([A-Z,]+);)?BYHOUR=(\d+);BYMINUTE=(\d+)$/.exec(record.checkin || '')
  if (!match) return null
  const days = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
  for (let back = 0; back < 8; back++) {
    const due = new Date(now)
    due.setDate(due.getDate() - back)
    due.setHours(Number(match[3]), Number(match[4]), 0, 0)
    if (due > now || (match[1] === 'WEEKLY' && !match[2]?.split(',').includes(days[due.getDay()]))) continue
    if (record.cadenceStartsAt && due.getTime() < record.cadenceStartsAt) return null
    const scope = JSON.stringify([record.checkin, record.cadenceRevision || 0])
    const key = createHash('sha256').update(`${scope}:${localDate(due)}:${match[3]}:${match[4]}`).digest('hex')
    return { key, scope, at: due.getTime() }
  }
  return null
}

export function cadenceCompleted(record, occurrence) {
  const result = occurrence?.manual ? record.manualCadenceResult : record.cadenceResult
  // Legacy successful/blocked checkpoints predate cadence marks. Treat the
  // last recorded local day as handled, once, without inventing a result.
  const legacyThrough = Object.hasOwn(record, 'legacyCadenceThrough') ? record.legacyCadenceThrough : record.lastCheckin
  if (occurrence && !occurrence.manual && !result && !record.setupId && legacyThrough && !(record.cadenceRevision > 0)) return legacyThrough >= localDate(new Date(occurrence.at))
  return Boolean(occurrence && result && result.scope === occurrence.scope && (result.key === occurrence.key || result.at >= occurrence.at))
}
