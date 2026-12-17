import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readText, readJson } from './files.mjs'
import { readState, updateState } from './state.mjs'
import { parseReportName, reportSections } from './reports.mjs'
const KINDS = ['idea', 'research', 'reflection', 'outcome', 'delivery']
const key = text => createHash('sha256').update(text).digest('hex').slice(0, 32)
function feedCards(home, env) {
  const state = readState(home, env)
  const cards = []
  for (const e of Object.values(state.inbox || {})) {
    if (e.kind === 'forget' || e.source?.kind === 'forget') continue
    if (e.kind === 'idea') cards.push({ id: key(`idea:${e.id}`), kind: 'idea', title: e.subject, text: e.body, at: e.createdAt, status: e.ideaHeld ? 'held' : e.status, goal: e.goal || null, decision: e.id, item: e.item || null })
    if (e.deliveredAt) cards.push({ id: key(`delivery:${e.id}:${e.askEvent}`), kind: 'delivery', title: e.subject, text: `Item #${e.item}. ${e.answer ? `You answered: ${e.answer.answer}` : e.suggestionRetiredAt ? 'Closed without an answer.' : 'Waiting for your answer.'}`, at: e.deliveredAt, status: e.status, goal: e.goal || null, decision: e.id, item: e.item })
    if (e.answer) cards.push({ id: key(`outcome:${e.id}:${e.answer.event}`), kind: 'outcome', title: e.subject, text: `You answered: ${e.answer.answer}. Discussion is separate from permission to act.`, at: Date.parse(e.answer.at), status: e.status, goal: e.goal || null, decision: e.id, item: e.item })
  }
  for (const [slug, r] of Object.entries(state.research?.records || {})) {
    // Reusing a brief updates the probe time, not its original publication.
    const receipt = /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) && /^[a-f0-9-]+$/.test(r.id || '') ? readJson(join(home, 'goals', slug, 'hidden_files/research', `${r.id}.json`), null) : null
    cards.push({ id: key(`research:${slug}:${r.id || r.day}`), kind: 'research', title: `Research: ${slug}`, text: `${r.reason || r.summary || 'Read-only research.'}\n\n${(r.evidence || []).join('\n')}\n\ngoals/${slug}/research.md`, at: receipt?.attemptedAt || r.attemptedAt || 0, status: r.status || 'unknown', goal: slug })
  }
  let files = []
  try { files = readdirSync(join(home, 'mind/reports')).filter(f => parseReportName(f)?.job === 'dream').sort().reverse().slice(0, 40) } catch {}
  for (const file of files) {
    // A day report holds one section per run, newest first. Each run keeps its
    // own card; the oldest section keeps the file's original card id.
    const sections = reportSections(readText(join(home, 'mind/reports', file), ''))
    sections.forEach((text, index) => {
      const run = sections.length - index
      const at = Date.parse(/^- finished: (.+)$/m.exec(text)?.[1] || '')
      cards.push({ id: key(run === 1 ? `reflection:${file}` : `reflection:${file}#${run}`), kind: 'reflection', title: 'Dream reflection', text: (/## Summary\s*\n([\s\S]*?)(?:\n## |$)/.exec(text)?.[1] || 'See the run report.').trim(), at: Number.isFinite(at) ? at : 0, status: /^- status: (.+)$/m.exec(text)?.[1] || 'unknown', path: `mind/reports/${file}` })
    })
  }
  return cards
}
export function feedPage(home, { kind = 'all', offset = 0 } = {}, env = process.env, now = new Date()) {
  if (kind !== 'all' && !KINDS.includes(kind)) throw new Error('unknown Feed filter')
  if (!Number.isInteger(offset) || offset < 0) throw new Error('invalid Feed offset')
  const filtered = feedCards(home, env).filter(c => kind === 'all' || c.kind === kind).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)).slice(0, 200)
  const page = []; let bytes = 0; let cursor = offset
  for (; cursor < filtered.length && page.length < 20; cursor++) {
    const c = filtered[cursor]
    const card = { ...c, title: c.title.slice(0, 200), text: c.text.slice(0, 4000) }
    const size = Buffer.byteLength(JSON.stringify(card))
    if (page.length && bytes + size > 48000) break
    page.push(card); bytes += size
  }
  return { cards: page, next_offset: cursor < filtered.length ? cursor : null, retained: filtered.length, at: now.getTime() }
}
export function feedInteraction(home, { id, ids = id ? [id] : [], event, visible = false }, env = process.env, now = new Date()) {
  if (!['impression', 'click', 'helpful', 'unhelpful'].includes(event)) throw new Error('unknown Feed interaction')
  if (event === 'impression' && visible !== true) return { recorded: false }
  // One visible page is one bounded state write, not one per rendered card.
  if (!Array.isArray(ids) || ids.length > 20 || !ids.every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id))) return { recorded: false }
  const known = new Set(feedCards(home, env).map(c => c.id))
  const selected = [...new Set(ids)].filter(id => known.has(id))
  if (!selected.length) return { recorded: false }
  const day = now.toISOString().slice(0, 10)
  let recorded = false
  updateState(home, s => {
    const events = (s.feedInteractions || []).filter(e => e.at >= now.getTime() - 30 * 86400000)
    const fresh = selected.filter(id => !events.some(e => e.id === id && e.event === event && e.day === day)).map(id => ({ id, event, day, at: now.getTime() }))
    recorded = fresh.length > 0
    return { ...s, feedInteractions: [...events, ...fresh].slice(-256) }
  }, env)
  return { recorded }
}

// Daily no-model maintenance bounds retention even when no one opens Feed.
export function pruneFeedInteractions(home, env = process.env, now = new Date()) {
  const cutoff = now.getTime() - 30 * 86400000
  if (!(readState(home, env).feedInteractions || []).some(e => e.at < cutoff)) return
  updateState(home, s => ({ ...s, feedInteractions: (s.feedInteractions || []).filter(e => e.at >= cutoff).slice(-256) }), env)
}
