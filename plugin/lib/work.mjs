// Compact work evidence, separate from owner instructions and execution authority.
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readText, writeInHome } from './files.mjs'
import { localDate } from './paths.mjs'
import { isMaintenanceJob, isMaintenanceRun } from './maintenance.mjs'
import { parseReportName } from './reports.mjs'
import { readState, updateState } from './state.mjs'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const maintenanceEvidence = entry => isMaintenanceJob(entry?.job) || isMaintenanceJob(parseReportName(/\[report:mind\/reports\/([^\s\]]+\.md)(?:\s|\])/.exec(entry?.source || '')?.[1] || '')?.job)
const summary = text => text.trim().replace(/\s+/g, ' ').slice(0, 1200)

const workMessage = m => m?.role === 'assistant' && typeof m.text === 'string' && m.text.trim() && (m.provenance === 'tool-outcome' || /\b(completed|fixed|implemented|verified|tested|failed|blocked|result|built|merged|passed)\b/i.test(m.text))
const untimed = m => !(typeof m.at === 'number' && Number.isFinite(m.at))
const seenKey = (chat, text) => createHash('sha256').update(JSON.stringify([String(chat), text.trim()])).digest('hex').slice(0, 20)
const WINDOW_KEEP_MS = 30 * 86400000

// Orca's chat reads (Codex and Copilot bots) carry no time per message, and a
// chat's last activity cannot date the older messages in it. Every fresh read
// of a chat, by any job, records which work messages it held and when the read
// began. A work message absent from that earlier read and present in this one
// was written between the two reads; when both fall on the same local day,
// that day is its verified workday ('read-window'). The first read of a chat,
// cached reads and windows that cross midnight date nothing.
export function observeWork(home, sessions = [], env = process.env, { readStart, readEnd = Date.now() } = {}) {
  if (!Number.isFinite(readStart) || !Number.isFinite(readEnd) || readEnd < readStart) return
  const fresh = sessions.filter(s => s && typeof s.id === 'string' && !s.transportCached && Array.isArray(s.messages) && s.messages.length && s.messages.every(untimed))
  if (!fresh.length) return
  const endDate = localDate(new Date(readEnd))
  const apply = st => {
    const seen = { ...(st.workSeen || {}) }
    const dated = { ...(st.workDated || {}) }
    for (const s of fresh) {
      const keys = [...new Set(s.messages.filter(workMessage).map(m => seenKey(s.id, m.text)))]
      const previous = seen[s.id]
      // A concurrent job's newer read already set a later baseline: keep it.
      if (Number.isFinite(previous?.at) && previous.at > readStart) continue
      if (previous && Array.isArray(previous.keys) && Number.isFinite(previous.at) && previous.at <= readStart && localDate(new Date(previous.at)) === endDate) {
        const before = new Set(previous.keys)
        for (const key of keys) if (!before.has(key) && !dated[key]) dated[key] = { date: endDate, after: previous.at, by: readEnd }
      }
      seen[s.id] = { at: readStart, keys }
    }
    const keepSeen = Object.entries(seen).filter(([, v]) => readEnd - v.at <= WINDOW_KEEP_MS).sort(([, a], [, b]) => b.at - a.at).slice(0, 300)
    const keepDated = Object.entries(dated).filter(([, v]) => readEnd - v.by <= WINDOW_KEEP_MS).sort(([, a], [, b]) => b.by - a.by).slice(0, 2000)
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
  for (const s of sessions.filter(s => !isMaintenanceRun(s.title))) for (const m of s.messages || []) {
    if (!workMessage(m)) continue
    const at = typeof m.at === 'number' && Number.isFinite(m.at) ? m.at : null
    const window = at === null ? windows[seenKey(s.id, m.text)] : null
    const date = at === null ? window?.date || null : localDate(new Date(at))
    const text = summary(m.text)
    const id = hash([s.id, m.id ?? null, at, m.provenance === 'tool-outcome' ? 'tool-outcome' : 'bot-outcome', text])
    entries.push({ id, date, basis: at !== null ? 'transcript-time' : date ? 'read-window' : 'undated-observation', source: `[run:${String(s.id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}${date ? ` ${date}` : ''}]`, summary: text, provenance: m.provenance === 'tool-outcome' ? 'tool-outcome' : 'bot-outcome', observedAt: now.getTime() })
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
    for (const e of entries) if (!merged[e.id] || !merged[e.id].date && e.date) merged[e.id] = e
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
