// Compact work evidence, separate from owner instructions and execution authority.
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readText, writeInHome } from './files.mjs'
import { localDate } from './paths.mjs'
import { isMaintenanceJob, isMaintenanceRun } from './maintenance.mjs'
import { parseReportName, reportSections } from './reports.mjs'
import { readState, updateState } from './state.mjs'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const maintenanceEvidence = entry => isMaintenanceJob(entry?.job) || isMaintenanceJob(parseReportName(/\[report:mind\/reports\/([^\s\]]+\.md)(?:\s|\])/.exec(entry?.source || '')?.[1] || '')?.job)
const summary = text => text.trim().replace(/\s+/g, ' ').slice(0, 1200)

export function collectWork(home, sessions = [], env = process.env, now = new Date()) {
  const entries = []
  for (const s of sessions.filter(s => !isMaintenanceRun(s.title))) for (const m of s.messages || []) {
    if (m.role !== 'assistant' || !m.text?.trim()) continue
    if (m.provenance !== 'tool-outcome' && !/\b(completed|fixed|implemented|verified|tested|failed|blocked|result|built|merged|passed)\b/i.test(m.text)) continue
    const at = typeof m.at === 'number' && Number.isFinite(m.at) ? m.at : null
    const date = at === null ? null : localDate(new Date(at))
    const text = summary(m.text)
    const id = hash([s.id, m.id ?? null, at, m.provenance === 'tool-outcome' ? 'tool-outcome' : 'bot-outcome', text])
    entries.push({ id, date, basis: at === null ? 'undated-observation' : 'transcript-time', source: `[run:${String(s.id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}${date ? ` ${date}` : ''}]`, summary: text, provenance: m.provenance === 'tool-outcome' ? 'tool-outcome' : 'bot-outcome', observedAt: now.getTime() })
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
  const body = '# Work evidence\n\nReported outcomes, not owner requests or independently verified external results. Undated observations do not establish a workday. Tool output is omitted.\n\n' + records.map(e => `## ${e.id}\n\n- Date: ${e.date || 'unknown'} (${e.basis})\n- Provenance: ${e.provenance}\n- Source: ${e.source}\n\n${e.summary}\n`).join('\n')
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
