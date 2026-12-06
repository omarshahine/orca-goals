// Compact work evidence, separate from owner instructions and execution authority.
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readText, writeInHome } from './files.mjs'
import { redact, redactHashes, scrubContext } from './privacy.mjs'
import { localDate } from './paths.mjs'
import { isMaintenanceJob, isMaintenanceRun } from './maintenance.mjs'
import { parseReportName } from './reports.mjs'
import { readState, updateState } from './state.mjs'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const maintenanceEvidence = entry => isMaintenanceJob(entry?.job) || isMaintenanceJob(parseReportName(/\[report:mind\/reports\/([^\s\]]+\.md)(?:\s|\])/.exec(entry?.source || '')?.[1] || '')?.job)
const summary = text => text.trim().replace(/\s+/g, ' ').slice(0, 1200)

const workMessage = m => m?.role === 'assistant' && typeof m.text === 'string' && m.text.trim() && (m.provenance === 'tool-outcome' || /\b(completed|fixed|implemented|verified|tested|failed|blocked|result|built|merged|passed)\b/i.test(m.text))
const untimed = m => !(typeof m.at === 'number' && Number.isFinite(m.at))
const shortHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20)
const WINDOW_KEEP_MS = 30 * 86400000

// Dates are keyed by the text form a Skill review cache hit returns: the
// coverage archive's redacted text. Applying the same redaction to a fresh
// read gives the same key, and the redaction is idempotent on cached text.
function textForm(home, env) {
  const rules = readState(home, env).coverage?.scrubHashes || []
  const privacy = scrubContext(home, rules, env)
  return text => redact(redactHashes(text, privacy.rules, true, privacy.fingerprint), [], true).trim()
}
const dateKey = (chat, form) => shortHash(['date', String(chat), form])

// The new tail of an append-only log seen through two newest-N windows: the
// longest suffix of the earlier window that starts the later one is shared.
// Repeated text can only lengthen that match, so it never calls an old
// message new; with no match the later window lies wholly after the earlier.
function newTail(previous, current) {
  for (let k = Math.min(previous.length, current.length); k > 0; k--) {
    let same = true
    for (let i = 0; i < k && same; i++) same = previous[previous.length - k + i] === current[i]
    if (same) return current.slice(k)
  }
  return current
}

// Orca's chat reads (Codex and Copilot bots) carry no time per message, and a
// chat's last activity cannot date the older messages in it. Every fresh read
// of a chat, by any job, records the ordered work messages it held and when
// the read began. Work messages after the part shared with that earlier read
// were written between the two reads; when both fall on the same local day,
// that day is a verified workday for each ('read-window'). The same text on
// two days yields two dated records. The first read of a chat, cached reads
// and windows that cross midnight date nothing.
export function observeWork(home, sessions = [], env = process.env, { readStart, readEnd = Date.now() } = {}) {
  if (!Number.isFinite(readStart) || !Number.isFinite(readEnd) || readEnd < readStart) return
  const fresh = sessions.filter(s => s && typeof s.id === 'string' && !s.transportCached && Array.isArray(s.messages) && s.messages.length && s.messages.every(untimed))
  if (!fresh.length) return
  const form = textForm(home, env)
  const endDate = localDate(new Date(readEnd))
  const reads = fresh.map(s => {
    const work = s.messages.filter(workMessage)
    // Raw text orders the log: a scrub rule added between reads cannot make
    // an old message look new.
    return { id: s.id, sequence: work.map(m => shortHash(['seen', s.id, m.text.trim()])), dates: work.map(m => dateKey(s.id, form(m.text))) }
  })
  const apply = st => {
    const seen = { ...(st.workSeen || {}) }
    const dated = Object.fromEntries(Object.entries(st.workDated || {}).map(([key, value]) => [key, { ...value }]))
    for (const read of reads) {
      const previous = seen[read.id]
      // A concurrent job's newer read already set a later baseline: keep it.
      if (Number.isFinite(previous?.at) && previous.at > readStart) continue
      if (Array.isArray(previous?.sequence) && Number.isFinite(previous.at) && localDate(new Date(previous.at)) === endDate) {
        const added = newTail(previous.sequence, read.sequence).length
        for (const key of read.dates.slice(read.dates.length - added)) dated[key] = { ...dated[key], [endDate]: Math.max(dated[key]?.[endDate] || 0, readEnd) }
      }
      seen[read.id] = { at: readStart, sequence: read.sequence }
    }
    const keepSeen = Object.entries(seen).filter(([, v]) => readEnd - v.at <= WINDOW_KEEP_MS).sort(([, a], [, b]) => b.at - a.at).slice(0, 300)
    const newest = days => Math.max(0, ...Object.values(days))
    const keepDated = Object.entries(dated)
      .map(([key, days]) => [key, Object.fromEntries(Object.entries(days).filter(([day, by]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && readEnd - by <= WINDOW_KEEP_MS))])
      .filter(([, days]) => Object.keys(days).length)
      .sort(([, a], [, b]) => newest(b) - newest(a)).slice(0, 2000)
    return { workSeen: Object.fromEntries(keepSeen), workDated: Object.fromEntries(keepDated) }
  }
  const same = (st, next) => JSON.stringify(next.workSeen) === JSON.stringify(st.workSeen || {}) && JSON.stringify(next.workDated) === JSON.stringify(st.workDated || {})
  const current = readState(home, env)
  if (same(current, apply(current))) return
  updateState(home, st => { const next = apply(st); return same(st, next) ? st : { ...st, ...next } }, env)
}

export function collectWork(home, sessions = [], env = process.env, now = new Date()) {
  const entries = []
  const windows = readState(home, env).workDated || {}
  const form = Object.keys(windows).length ? textForm(home, env) : null
  for (const s of sessions.filter(s => !isMaintenanceRun(s.title))) for (const m of s.messages || []) {
    if (!workMessage(m)) continue
    const at = typeof m.at === 'number' && Number.isFinite(m.at) ? m.at : null
    const text = summary(m.text)
    const kind = m.provenance === 'tool-outcome' ? 'tool-outcome' : 'bot-outcome'
    const days = at === null && form ? Object.keys(windows[dateKey(s.id, form(m.text))] || {}).sort() : []
    const run = String(s.id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)
    const push = (date, basis, id) => entries.push({ id, date, basis, source: `[run:${run}${date ? ` ${date}` : ''}]`, summary: text, provenance: kind, observedAt: now.getTime() })
    // One record per read-window day: identical text done on two days stays two workdays.
    if (days.length) for (const day of days) push(day, 'read-window', hash([s.id, m.id ?? null, null, kind, text, day]))
    else push(at === null ? null : localDate(new Date(at)), at === null ? 'undated-observation' : 'transcript-time', hash([s.id, m.id ?? null, at, kind, text]))
  }
  let files = []
  try { files = readdirSync(join(home, 'mind/reports')) } catch {}
  for (const file of files) {
    const parsed = parseReportName(file)
    if (!parsed || isMaintenanceJob(parsed.job) || parsed.date > localDate(now) || now.getTime() - Date.parse(parsed.date) > 8 * 86400000) continue
    const text = readText(join(home, 'mind/reports', file), '')
    const body = /## Summary\s*\n([\s\S]*?)(?=\n## |$)/.exec(text)?.[1]?.trim()
    if (!body || /- no_change: true/.test(text) || /^(?:no (?:new|repeated|change)|nothing|quiet)\b/i.test(body)) continue
    const brief = summary(body)
    const id = hash([parsed.date, parsed.key, brief])
    entries.push({ id, date: parsed.date, basis: 'run-report', source: `[report:mind/reports/${file} ${parsed.date}]`, summary: brief, provenance: 'reported-outcome', job: parsed.job, observedAt: now.getTime() })
  }
  updateState(home, s => {
    const merged = { ...s.workEvidence }
    for (const e of entries) merged[e.id] ||= e
    const groups = new Map()
    for (const e of Object.values(merged).filter(e => !maintenanceEvidence(e) && now.getTime() - e.observedAt <= 30 * 86400000)) {
      const key = e.date || '0000'
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(e)
    }
    const ordered = [...groups].sort(([a], [b]) => b.localeCompare(a)).flatMap(([, values]) => values.sort((a, b) => Number(a.provenance === 'tool-outcome') - Number(b.provenance === 'tool-outcome') || b.observedAt - a.observedAt || a.id.localeCompare(b.id)).slice(0, 32))
    const retained = Object.fromEntries(ordered.slice(0, 512).map(e => [e.id, e]))
    return JSON.stringify(retained) === JSON.stringify(s.workEvidence || {}) ? s : { ...s, workEvidence: retained }
  }, env)
  const records = Object.values(readState(home, env).workEvidence || {}).sort((a, b) => (a.date || '0000').localeCompare(b.date || '0000') || a.id.localeCompare(b.id))
  const body = '# Work evidence\n\nReported outcomes, not owner requests or independently verified external results. Undated observations do not establish a workday. A read-window date means the message first appeared between two chat reads on that same local day. Tool output is omitted.\n\n' + records.map(e => `## ${e.id}\n\n- Date: ${e.date || 'unknown'} (${e.basis})\n- Provenance: ${e.provenance}\n- Source: ${e.source}\n\n${e.summary}\n`).join('\n')
  if (readText(join(home, 'mind/work.md'), null) !== body) writeInHome(home, 'mind/work.md', body, env)
  return records
}

export function workEvidence(home, ids, env, now = new Date()) {
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 40 || !ids.every(id => typeof id === 'string')) throw new Error('work_ids must identify 2–40 work records')
  const records = readState(home, env).workEvidence || {}
  return [...new Set(ids)].map(id => {
    const e = records[id]
    if (!e?.date || maintenanceEvidence(e) || e.provenance === 'tool-outcome' || e.date > localDate(now) || now.getTime() - Date.parse(e.date) > 8 * 86400000) throw new Error(`work_ids ${id}: a dated recent outcome is required; tool-return metadata and observation time are not proof of a workday`)
    return `${e.date} ${e.summary.slice(0, 600)} ${e.source}`
  })
}
