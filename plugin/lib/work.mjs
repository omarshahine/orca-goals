// Compact work evidence, separate from owner instructions and execution authority.
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readText, writeInHome } from './files.mjs'
import { redact, redactHashes, scrubContext } from './privacy.mjs'
import { localDate } from './paths.mjs'
import { isMaintenanceJob, isMaintenanceRun } from './maintenance.mjs'
import { parseReportName, reportSections } from './reports.mjs'
import { readState, updateState } from './state.mjs'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const maintenanceEvidence = entry => isMaintenanceJob(entry?.job) || isMaintenanceJob(parseReportName(/\[report:mind\/reports\/([^\s\]]+\.md)(?:\s|\])/.exec(entry?.source || '')?.[1] || '')?.job)
const summary = text => text.trim().replace(/\s+/g, ' ').slice(0, 1200)

const workMessage = m => m?.role === 'assistant' && typeof m.text === 'string' && m.text.trim() && (m.provenance === 'tool-outcome' || /\b(completed|fixed|implemented|verified|tested|failed|blocked|result|built|merged|passed)\b/i.test(m.text))
const untimed = m => !(typeof m.at === 'number' && Number.isFinite(m.at))
const shortHash = (value, size = 20) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, size)
const WINDOW_KEEP_MS = 30 * 86400000
const runTag = id => String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)

// Dated records carry the text form a Skill review cache hit returns: the
// coverage archive's redacted text. Applying the same redaction to a fresh
// read gives the same key, and the redaction is idempotent on cached text.
function textForm(home, env) {
  const rules = readState(home, env).coverage?.scrubHashes || []
  const privacy = scrubContext(home, rules, env)
  return text => redact(redactHashes(text, privacy.rules, true, privacy.fingerprint), [], true).trim()
}
const dateKey = (chat, form) => shortHash(['date', String(chat), form])

// The ledger keeps 30 days, 32 records per date and 512 in all, preferring
// outcome summaries over tool metadata.
function retainWork(records, nowMs) {
  const groups = new Map()
  for (const e of Object.values(records).filter(e => !maintenanceEvidence(e) && nowMs - e.observedAt <= 30 * 86400000)) {
    const key = e.date || '0000'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(e)
  }
  const ordered = [...groups].sort(([a], [b]) => b.localeCompare(a)).flatMap(([, values]) => values.sort((a, b) => Number(a.provenance === 'tool-outcome') - Number(b.provenance === 'tool-outcome') || b.observedAt - a.observedAt || a.id.localeCompare(b.id)).slice(0, 32))
  return Object.fromEntries(ordered.slice(0, 512).map(e => [e.id, e]))
}

// The new tail of an append-only log seen through two newest-N windows: the
// longest suffix of the earlier window that starts the later one is shared.
// Sequences hold every user and assistant message, so a repeated outcome
// between different prompts still lines up once the window is full. Repeated
// text can only lengthen the match, so it never calls an old message new
// (identical prompt and reply pairs stay undated); with no match the later
// window lies wholly after the earlier.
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
// of a chat, by any job, records the ordered messages it held and when that
// chat's read began. Messages after the part shared with the stored read were
// written between the two reads; when both fall on the same local day, each
// such work message becomes a dated ledger record ('read-window') at once, so
// it survives leaving Orca's history window before the weekly Skill review.
// The same text on two days yields two records. A read that began before the
// stored read ended (concurrent jobs, either commit order), a read sharing no
// anchor with the stored one, the first read of a chat, cached reads and
// windows across midnight date nothing. An empty read is a valid baseline.
export function observeWork(home, sessions = [], env = process.env, { readStart, readEnd = Date.now() } = {}) {
  const timed = s => {
    const start = Number.isFinite(s.readStartedAt) ? s.readStartedAt : readStart
    const end = Number.isFinite(s.readEndedAt) ? s.readEndedAt : readEnd
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : null
  }
  const fresh = sessions.filter(s => s && typeof s.id === 'string' && !s.transportCached && Array.isArray(s.messages) && s.messages.length && s.messages.every(untimed) && timed(s))
  // A successful read that held no user or assistant message is still a
  // baseline: everything a later read shows was written after it.
  const listed = new Set(sessions.map(s => s?.id))
  for (const c of sessions.collected || []) if (c && typeof c.chat === 'string' && !c.cached && !listed.has(c.chat) && Number.isFinite(c.readStartedAt) && Number.isFinite(c.readEndedAt)) fresh.push({ id: c.chat, title: null, messages: [], readStartedAt: c.readStartedAt, readEndedAt: c.readEndedAt })
  if (!fresh.length) return
  let form = null
  const reads = fresh.map(s => {
    const { start, end } = timed(s)
    const maintenance = isMaintenanceRun(s.title)
    // Raw text orders the log: a scrub rule added between reads cannot make
    // an old message look new.
    // Textless turn markers must not change pre-upgrade sequence anchors.
    const messages = s.messages.filter(m => m.text.trim())
    const sequence = messages.map(m => shortHash(['seen', s.id, m.role, m.text.trim()], 12))
    // Redact only messages that turn out to be new, once each.
    const cache = new Map()
    const record = i => {
      if (cache.has(i)) return cache.get(i)
      const m = messages[i]
      let value = null
      if (!maintenance && workMessage(m)) {
        form ||= textForm(home, env)
        const safe = form(m.text)
        value = { text: summary(safe), key: dateKey(s.id, safe) }
      }
      cache.set(i, value)
      return value
    }
    return { id: s.id, start, end, sequence, record }
  })
  const apply = st => {
    const seen = { ...(st.workSeen || {}) }
    const ledger = { ...(st.workEvidence || {}) }
    let latest = 0
    for (const read of reads) {
      latest = Math.max(latest, read.end)
      const previous = seen[read.id]
      // Only a read that began after the stored one can replace it, and only
      // one that began after the stored read ended can date anything: reads
      // that overlap in time may have taken their snapshots in either order.
      if (Number.isFinite(previous?.at) && previous.at >= read.start) continue
      if (Number.isFinite(previous?.end) && previous.end >= read.start) continue
      const day = localDate(new Date(read.end))
      if (Array.isArray(previous?.sequence) && Number.isFinite(previous.at) && Number.isFinite(previous.end) && localDate(new Date(previous.at)) === day) {
        // Earlier releases briefly included textless turn-end markers.
        const empty = new Set(['user', 'assistant'].map(role => shortHash(['seen', read.id, role, ''], 12)))
        const previousSequence = previous.sequence.filter(value => !empty.has(value))
        const tail = newTail(previousSequence, read.sequence)
        // Without a shared anchor the reads cannot be ordered: date nothing.
        const anchored = previousSequence.length === 0 || tail.length < read.sequence.length
        if (anchored) for (let i = read.sequence.length - tail.length; i < read.sequence.length; i++) {
          const entry = read.record(i)
          if (!entry) continue
          const id = hash([read.id, null, null, 'bot-outcome', entry.text, day])
          ledger[id] ||= { id, date: day, basis: 'read-window', source: `[run:${runTag(read.id)} ${day}]`, summary: entry.text, provenance: 'bot-outcome', observedAt: read.end, key: entry.key }
        }
      }
      seen[read.id] = { at: read.start, end: read.end, sequence: read.sequence }
    }
    const keepSeen = Object.entries(seen).filter(([, v]) => latest - v.at <= WINDOW_KEEP_MS).sort(([, a], [, b]) => b.at - a.at).slice(0, 300)
    return { workSeen: Object.fromEntries(keepSeen), workEvidence: retainWork(ledger, latest) }
  }
  const same = (st, next) => JSON.stringify(next.workSeen) === JSON.stringify(st.workSeen || {}) && JSON.stringify(next.workEvidence) === JSON.stringify(st.workEvidence || {})
  const current = readState(home, env)
  if (same(current, apply(current))) return
  updateState(home, st => {
    const next = apply(st)
    if (same(st, next)) return st
    const { workDated, ...rest } = st
    return { ...rest, ...next }
  }, env)
}

export function collectWork(home, sessions = [], env = process.env, now = new Date(), { persist = true } = {}) {
  const entries = []
  const dated = new Set(Object.values(readState(home, env).workEvidence || {}).filter(e => e.basis === 'read-window' && e.key).map(e => e.key))
  const form = dated.size ? textForm(home, env) : null
  for (const s of sessions.filter(s => !isMaintenanceRun(s.title))) for (const m of s.messages || []) {
    if (!workMessage(m)) continue
    const at = typeof m.at === 'number' && Number.isFinite(m.at) ? m.at : null
    // Already dated by a read window: that record stands in for it.
    if (at === null && form && dated.has(dateKey(s.id, form(m.text)))) continue
    const date = at === null ? null : localDate(new Date(at))
    const text = summary(m.text)
    const kind = m.provenance === 'tool-outcome' ? 'tool-outcome' : 'bot-outcome'
    const id = hash([s.id, m.id ?? null, at, kind, text])
    entries.push({ id, date, basis: at === null ? 'undated-observation' : 'transcript-time', source: `[run:${runTag(s.id)}${date ? ` ${date}` : ''}]`, summary: text, provenance: kind, observedAt: now.getTime() })
  }
  let files = []
  try { files = readdirSync(join(home, 'mind/reports')) } catch {}
  for (const file of files) {
    const parsed = parseReportName(file)
    if (!parsed || isMaintenanceJob(parsed.job) || parsed.date > localDate(now) || now.getTime() - Date.parse(parsed.date) > 8 * 86400000) continue
    // A day's report holds one section per run, newest first.
    for (const text of reportSections(readText(join(home, 'mind/reports', file), ''))) {
      const body = /## Summary\s*\n([\s\S]*?)(?=\n## |$)/.exec(text)?.[1]?.trim()
      if (!body || /- no_change: true/.test(text) || /^(?:no (?:new|repeated|change)|nothing|quiet)\b/i.test(body)) continue
      const brief = summary(body)
      const id = hash([parsed.date, parsed.key, brief])
      entries.push({ id, date: parsed.date, basis: 'run-report', source: `[report:mind/reports/${file} ${parsed.date}]`, summary: brief, provenance: 'reported-outcome', job: parsed.job, observedAt: now.getTime() })
    }
  }
  const merge = state => {
    const merged = { ...state.workEvidence }
    for (const e of entries) merged[e.id] ||= e
    return retainWork(merged, now.getTime())
  }
  if (persist) updateState(home, s => {
    const retained = merge(s)
    return JSON.stringify(retained) === JSON.stringify(s.workEvidence || {}) ? s : { ...s, workEvidence: retained }
  }, env)
  const state = readState(home, env)
  const records = Object.values(persist ? state.workEvidence || {} : merge(state)).sort((a, b) => (a.date || '0000').localeCompare(b.date || '0000') || a.id.localeCompare(b.id))
  if (!persist) return records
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
