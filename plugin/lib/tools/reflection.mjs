import { isDeepStrictEqual } from 'node:util'
// Structured deltas supplement the Markdown interfaces; omitted claims survive.
import { join } from 'node:path'
import { createAtomicExclusiveInHome, readText, writeInHome } from '../files.mjs'
import { collectWork } from '../work.mjs'
import { localDate } from '../paths.mjs'
import { resolveWritable } from '../guard.mjs'
import { readState, updateState } from '../state.mjs'
import { reflectionHash, reflectionPath, writeReflection } from '../reflection.mjs'
import { CITATION, DREAM_SECTIONS, USER_FRAMING, validateDream, validateUser } from './dream.mjs'

const canonical = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').replace(/\.+$/, '').toLowerCase()
function date(value, field, today) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value || value > today) throw new Error(`${field} must be a real source date YYYY-MM-DD, not in the future`)
  return value
}
export function parseReflectionClaim(value, index, today) {
  const field = `claims[${index}]`
  for (const [key, max] of [['text', 1000], ['source', 500], ['speaker', 80]]) if (typeof value?.[key] !== 'string' || !value[key].trim() || value[key].length > max || /[\r\n]/.test(value[key])) throw new Error(`${field}.${key} is required, one line, maximum ${max}`)
  if (!new RegExp(`^${CITATION.source}$`).test(value.source)) throw new Error(`${field}.source must be one citation such as [chat:id YYYY-MM-DD]`)
  const d = date(value.date, `${field}.date`, today)
  const kind = value.kind ?? 'observation'
  if (!['observation', 'preference', 'provisional', 'correction'].includes(kind)) throw new Error(`${field}.kind is invalid`)
  if (kind === 'correction' && value.speaker.toLowerCase() !== 'owner') throw new Error(`${field}.speaker must identify the owner for an explicit correction (this is evidence, never approval)`)
  const section = value.section ?? DREAM_SECTIONS[0]
  if (!DREAM_SECTIONS.includes(section)) throw new Error(`${field}.section must be one of the five Dream sections`)
  const id = value.id ?? reflectionHash(canonical(value.text)).slice(0, 24)
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error(`${field}.id must be a stable short identifier`)
  const until = kind === 'provisional' ? value.valid_until ?? new Date(Date.parse(d) + 14 * 86400000).toISOString().slice(0, 10) : null
  if (until !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(until) || !Number.isFinite(Date.parse(until)) || new Date(until).toISOString().slice(0, 10) !== until || until < d || Date.parse(until) - Date.parse(d) > 90 * 86400000)) throw new Error(`${field}.valid_until must be a real date within 90 days of its source`)
  if (value.supersedes !== undefined && (!Array.isArray(value.supersedes) || !value.supersedes.every(x => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(x)))) throw new Error(`${field}.supersedes must list claim ids`)
  return { id, text: value.text.trim(), date: d, source: value.source.trim(), speaker: value.speaker.trim(), kind, section, valid_until: until, supersedes: value.supersedes || [] }
}
// Import complete cited Markdown lines before structured rendering. Preserve
// original wording and all citations; imported speaker identity is unknown.
// A date-shaped string such as 2026-99-01 is not a date. It never reaches
// date arithmetic: the line keeps its original text and takes the dream's
// publication date instead, and the caller reports it as a warning.
const realDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
// The import date of a Dream document: its copy header date when it is real,
// otherwise today.
export function dreamImportDate(markdown, today) {
  const header = /^<!-- orca-goals: copy of (\d{4}-\d{2}-\d{2})\.md -->\r?\n/.exec(markdown || '')?.[1]
  return realDate(header) ? header : today
}
function importMarkdownClaims(markdown, entries, fallbackDate = null) {
  let invalidDates = 0
  let section = DREAM_SECTIONS[0]
  for (const line of (markdown || '').split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading && DREAM_SECTIONS.includes(heading[1])) section = heading[1]
    const citations = line.match(new RegExp(CITATION.source, 'g'))
    if (!citations) continue
    if (citations.length === 1 && /^\[memory:mind\/reflection\/(?:user|dream)\.md\]$/.test(citations[0]) && /^- \d{4}-\d{2}-\d{2}: Supporting evidence and history\. /.test(line)) continue
    let sourceDate = /\b\d{4}-\d{2}-\d{2}\b/.exec(line)?.[0] || fallbackDate
    if (sourceDate && !realDate(sourceDate)) {
      invalidDates++
      if (fallbackDate) sourceDate = fallbackDate
    }
    // An undated local edit remains protected by the file-merge path. Its
    // complete original is also saved by the pre-replacement archive guard.
    if (!sourceDate) continue
    const text = line.replace(new RegExp(CITATION.source, 'g'), '').replace(/^\s*(?:[-*]|\d+\.)\s+/, '').replace(/^\d{4}-\d{2}-\d{2}:?\s*/, '').trim()
    if (!text) continue
    // A line dated after the dream's publication date expires 14 days after
    // its own date, never before it (#91).
    const until = fallbackDate ? new Date(Date.parse(sourceDate > fallbackDate ? sourceDate : fallbackDate) + 14 * 86400000).toISOString().slice(0, 10) : null
    const existing = Object.values(entries).find(c => canonical(c.text) === canonical(text))
    if (existing) {
      // A later Dream that repeats an imported line re-cites it: its new
      // citations join the evidence and its date and expiry move forward,
      // so a still-cited line never expires on its first import's date.
      if (fallbackDate && existing.legacyLine && !existing.supersededBy && existing.kind !== 'correction') {
        const evidence = [...(existing.evidence || [])]
        for (const source of citations) if (!evidence.some(e => e.source === source && e.date === sourceDate)) evidence.push({ date: sourceDate, source, speaker: 'unknown (imported Markdown)' })
        const later = (a, b) => a && b ? (a > b ? a : b) : a || b
        Object.assign(existing, { evidence: evidence.slice(-40), date: later(existing.date, sourceDate), importedAt: later(existing.importedAt, fallbackDate) })
        if (!existing.valid_until || until > existing.valid_until) Object.assign(existing, { valid_until: until, expiredAt: null, legacyLine: line })
      }
      continue
    }
    const id = reflectionHash(canonical(text)).slice(0, 24)
    if (entries[id]) continue
    entries[id] = { id, text, date: sourceDate, source: citations[0], speaker: 'unknown (imported Markdown)', kind: 'observation', section, valid_until: until, ...(fallbackDate ? { importedAt: fallbackDate } : {}), supersedes: [], evidence: citations.map(source => ({ date: sourceDate, source, speaker: 'unknown (imported Markdown)' })), history: [], legacyLine: line }
  }
  return invalidDates
}
const invalidDateWarning = (n, dated) => n ? `${n} cited line(s) in the imported Markdown have an invalid date; ${dated ? "they were kept with the document's date" : 'they were kept as written'}. Correct the date in the file.` : null

// Imports created before the bounded Dream projection have no expiry. They
// get one 14 days after their source date; their complete original lines
// remain in detail and immutable archives.
function migrateLegacyDreamClaims(entries) {
  for (const c of Object.values(entries)) if (c.legacyLine && !c.valid_until && realDate(c.date)) c.valid_until = new Date(Date.parse(c.date) + 14 * 86400000).toISOString().slice(0, 10)
}

// Reflection Markdown is read through the home write guard, so a symlinked
// or escaping path is refused before anything is read, archived or imported.
function readReflectionSource(home, target, env) {
  return readText(resolveWritable(home, reflectionPath(target), env), null)
}

// Provisional and imported claims past valid_until expire; expired claims,
// and the oldest inferred claims above the 1,000-claim cap, move to immutable
// archives before they leave the ledger. Used by every Dream and USER update.
function expireAndArchive(home, target, entries, recentArchived, delta, today, env) {
  for (const c of Object.values(entries)) if (c.valid_until && c.valid_until < today && !c.expiredAt) { c.expiredAt = c.valid_until; delta.expired.push(c.id) }
  const candidates = Object.values(entries).filter(c => c.kind !== 'correction' || c.expiredAt || c.supersededBy).sort((a, b) => Number(Boolean(b.expiredAt))-Number(Boolean(a.expiredAt)) || Number(Boolean(b.expiredAt || b.supersededBy)) - Number(Boolean(a.expiredAt || a.supersededBy)) || a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  for (const c of candidates) {
    if (!c.expiredAt && Object.keys(entries).length <= 1000) break
    const path = `mind/reflection/archive/${target}/${c.id}-${reflectionHash(JSON.stringify(c))}.json`
    // Immutable archive is durable before removing its state entry. A
    // lost CAS may leave an extra archive but never loses the claim.
    createAtomicExclusiveInHome(home, path, JSON.stringify(c, null, 2) + '\n', env)
    recentArchived.push({ id: c.id, path, status: c.expiredAt ? `expired ${c.expiredAt}` : 'archived at ledger cap' })
    delta.archived.push(c.id)
    delete entries[c.id]
  }
}

// Lines that fit the budget are chosen by value, then shown in the usual
// order. Owner corrections come first, then the claims this update added or
// changed (so a new owner fact is never the one cut), then newer before older
// and preferences and observations before provisional readings. A fresh
// claim that still does not fit is named in omittedFresh, never dropped
// silently.
const KIND_VALUE = { correction: 0, preference: 1, observation: 2, provisional: 3 }
function render(ledger, target, max, fresh = []) {
  const pointer = `- ${ledger.created}: Supporting evidence and history. [memory:mind/reflection/${target}.md]`
  const head = target === 'user' ? ['# The owner', '', USER_FRAMING[0], '', pointer, ''] : ['# Alignment', '', pointer, '']
  const claims = Object.values(ledger.claims).filter(c => !c.supersededBy && !c.expiredAt).sort((a, b) => Number(b.kind === 'correction') - Number(a.kind === 'correction') || (target === 'dream' ? (b.importedAt || b.date).localeCompare(a.importedAt || a.date) : 0) || a.id.localeCompare(b.id))
  const lineOf = c => c.legacyLine ?? `- ${c.date}: ${c.text} ${c.source}`
  const freshIds = new Set(fresh)
  const byValue = [...claims].sort((a, b) => Number(b.kind === 'correction') - Number(a.kind === 'correction') || Number(freshIds.has(b.id)) - Number(freshIds.has(a.id)) || String(b.importedAt || b.date).localeCompare(String(a.importedAt || a.date)) || (KIND_VALUE[a.kind] ?? 2) - (KIND_VALUE[b.kind] ?? 2) || DREAM_SECTIONS.indexOf(a.section) - DREAM_SECTIONS.indexOf(b.section) || a.id.localeCompare(b.id))
  // The exact rendered size: the fixed document (headings) plus, for each
  // section, its kept lines or its "- None." marker, each with a newline.
  // The first line kept in a section replaces that section's marker.
  const NONE = '- None.'.length + 1
  const skeleton = [...head, ...DREAM_SECTIONS.flatMap(section => [`## ${section}`, '', ''])].join('\n').length
  let used = skeleton + NONE * DREAM_SECTIONS.length
  const kept = new Set()
  const filled = new Set()
  for (const c of byValue) {
    const first = DREAM_SECTIONS.includes(c.section) && !filled.has(c.section)
    const size = lineOf(c).length + 1 - (first ? NONE : 0)
    if (used + size > max) continue
    kept.add(c.id); used += size
    if (first) filled.add(c.section)
  }
  const lines = [...head]
  for (const section of DREAM_SECTIONS) {
    lines.push(`## ${section}`, '')
    const shown = claims.filter(c => c.section === section && kept.has(c.id))
    for (const c of shown) lines.push(lineOf(c))
    if (!shown.length) lines.push('- None.')
    lines.push('')
  }
  return { body: lines.join('\n'), omitted: claims.length - kept.size, omittedFresh: claims.filter(c => freshIds.has(c.id) && !kept.has(c.id)).map(c => c.id) }
}

function writeReflectionDetail(home, target, ledger, env) {
  const detail = ['# Reflection evidence', '', `Archive: mind/reflection/archive/${target}/ (immutable complete claims; recent entries below).`, '', ...(ledger.recentArchived || []).map(a => `- ${a.id}: ${a.status} [memory:${a.path}]`), '', ...Object.values(ledger.claims).map(c => `## ${c.id}\n\n${c.text}\n\n- Speaker: ${c.speaker}\n- Kind: ${c.kind}\n- Source: ${c.date} ${c.source}\n- Status: ${c.supersededBy ? `superseded by ${c.supersededBy}` : c.expiredAt ? `expired ${c.expiredAt}` : 'active'}\n\n${(c.history || []).map(h => `- Previously ${h.date}: ${h.text} ${h.source}`).join('\n')}\n${c.evidence.map(e => `- ${e.date} ${e.source} (${e.speaker})`).join('\n')}\n`) ].join('\n')
  if (readText(join(home, `mind/reflection/${target}.md`), null) !== detail) writeInHome(home, `mind/reflection/${target}.md`, detail, env)
}

// The complete-Markdown Dream path (dream_write) keeps the structured store
// too: the published dream is archived and its cited lines are imported, so
// claims carry over to later structured updates. Before this, a bot that only
// ever used dream_write (for example one upgraded straight from 1.1.0) had no
// reflection.dream store, no mind/reflection/dream.md and no dream archive.
// Imports only add claims; they never render or rewrite the Markdown file.
export function importDreamDocument(home, env = process.env, today) {
  const markdown = readReflectionSource(home, 'dream', env)
  const importHash = markdown === null ? null : reflectionHash(markdown)
  let invalidDates = 0
  updateState(home, s => {
    invalidDates = 0
    const fresh = markdown !== null && importHash !== s.reflectionImports?.dream
    if (!fresh && !s.reflection?.dream) return s
    if (fresh) createAtomicExclusiveInHome(home, `mind/reflection/archive/dream-documents/${importHash}.md`, markdown, env)
    const old = s.reflection?.dream || { rev: 0, created: today, max_chars: 8000, claims: {} }
    const entries = structuredClone(old.claims)
    if (fresh) invalidDates = importMarkdownClaims(markdown, entries, dreamImportDate(markdown, today))
    // Date upkeep runs on every call, even when the document is unchanged:
    // legacy imports get their expiry, and expired claims are archived.
    const recentArchived = [...(old.recentArchived || [])]
    migrateLegacyDreamClaims(entries)
    expireAndArchive(home, 'dream', entries, recentArchived, { expired: [], archived: [] }, today, env)
    const reflectionImports = fresh ? { ...s.reflectionImports, dream: importHash } : s.reflectionImports
    if (s.reflection?.dream && isDeepStrictEqual(entries, old.claims) && isDeepStrictEqual(recentArchived.slice(-20), old.recentArchived || [])) return fresh ? { ...s, reflectionImports } : s
    const ledger = { ...old, capacityWarning: Object.keys(entries).length > 1000, claims: entries, recentArchived: recentArchived.slice(-20), rev: old.rev + 1 }
    return { ...s, reflectionImports, reflection: { ...s.reflection, dream: ledger } }
  }, env)
  // The detail file is rewritten from the committed ledger on every call, so
  // a detail write that failed after the import committed is repaired by the
  // next dream_write or reflection_update.
  const ledger = readState(home, env).reflection?.dream || null
  if (ledger) writeReflectionDetail(home, 'dream', ledger, env)
  return { ledger, warning: invalidDateWarning(invalidDates, true) }
}

export function reflectionTools({ home, env = process.env, clock = () => new Date(), session = {} }) {
  return [{ name: 'work_read', description: 'Read a compact provenance-aware work ledger for skill review. Includes autonomous reported outcomes and redacted tool-return metadata. Only dated outcomes can establish two workdays; undated observations, prompts and agent mail never do. It does not approve or apply a skill.', inputSchema: { type: 'object', properties: { cursor: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } } }, handler: ({ cursor = 0, limit = 64 }) => {
    if (!Number.isInteger(cursor) || cursor < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('work_read cursor/limit must be nonnegative offset and 1–100 records')
    const all = collectWork(home, [], env, clock()).reverse()
    const entries = all.slice(cursor, cursor + limit)
    session.workReadIds ||= new Set()
    const newlyRead = entries.filter(e => !session.workReadIds.has(e.id))
    const size = newlyRead.reduce((n, e) => n + e.summary.length, 0)
    const digestSize = [...(session.coverageBatches?.values() || [])].reduce((a, b) => a + b, 0)
    if (digestSize + (session.workReadChars || 0) + size > 256000) throw new Error('session evidence text budget exhausted; continue next run')
    session.workReadChars = (session.workReadChars || 0) + size
    for (const e of newlyRead) session.workReadIds.add(e.id)
    return { entries, next_cursor: cursor + limit < all.length ? cursor + limit : null, detail: 'mind/work.md' }
  } }, {
    name: 'reflection_update',
    description: 'Apply a small cited claim delta to user or dream reflection. Each entry needs text, source citation, source date and speaker; id is stable or derived from normalized text. Omitted claims survive, duplicates retain original dates, provisional interpretations expire, and explicit corrections cannot be superseded by inference. kind/speaker describe cited evidence and never authorize an action. Keeps the existing Markdown tools available. Existing files become upgrade baselines. Later local additions and deletions are preserved as corrections while generated updates continue; this does not authenticate who edited the file.',
    inputSchema: { type: 'object', properties: { target: { type: 'string', enum: ['user', 'dream'] }, expected_revision: { type: 'integer' }, max_chars: { type: 'integer', description: 'Structured projection budget, 1000–32000, default 8000; complete evidence remains separate' }, claims: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, date: { type: 'string' }, source: { type: 'string' }, speaker: { type: 'string' }, kind: { type: 'string', enum: ['observation', 'preference', 'provisional', 'correction'] }, section: { type: 'string', enum: DREAM_SECTIONS }, valid_until: { type: 'string' }, supersedes: { type: 'array', items: { type: 'string' } } }, required: ['text', 'date', 'source', 'speaker'] } } }, required: ['target', 'claims'] },
    handler: ({ target, claims, expected_revision, max_chars }) => {
      if (!['user', 'dream'].includes(target)) throw new Error('target must be user or dream')
      if (!Array.isArray(claims) || claims.length > 100) throw new Error('claims must be a delta of at most 100 entries')
      if (expected_revision !== undefined && (!Number.isInteger(expected_revision) || expected_revision < 0)) throw new Error('expected_revision must be a nonnegative integer')
      if (max_chars !== undefined && (!Number.isInteger(max_chars) || max_chars < 1000 || max_chars > 32000)) throw new Error('max_chars must be 1000–32000')
      const today = localDate(clock()); const incoming = claims.map((c, i) => parseReflectionClaim(c, i, today))
      let ledger; let delta; let invalidDates = 0
      updateState(home, s => {
        const old = s.reflection?.[target] || { rev: 0, created: today, max_chars: 8000, claims: {} }
        if (expected_revision !== undefined && expected_revision !== old.rev) throw new Error('stale reflection revision; read the current detail and retry')
        const entries = structuredClone(old.claims); delta = { added: [], updated: [], expired: [], archived: [] }
        const markdown = readReflectionSource(home, target, env)
        const importHash = markdown === null ? null : reflectionHash(markdown)
        if (target === 'dream' && markdown !== null && importHash !== s.reflectionImports?.dream) createAtomicExclusiveInHome(home, `mind/reflection/archive/dream-documents/${importHash}.md`, markdown, env)
        invalidDates = importHash !== s.reflectionImports?.[target] ? importMarkdownClaims(markdown, entries, target === 'dream' ? dreamImportDate(markdown, today) : null) : 0
        // Migrate imports created before the bounded Dream projection. Their
        // complete original lines remain in detail and immutable archives.
        if (target === 'dream') migrateLegacyDreamClaims(entries)
        const reflectionImports = { ...s.reflectionImports, [target]: importHash }
        const recentArchived = [...(old.recentArchived || [])]
        for (const c of incoming) {
          const contradicted=Object.values(entries).find(x=>x.supersededBy && canonical(x.text)===canonical(c.text))
          if(contradicted && !(c.kind==='correction' && c.supersedes.includes(contradicted.supersededBy)))throw new Error(`claim ${contradicted.id} was superseded by ${contradicted.supersededBy}; a restatement needs an explicit new correction of its replacement`)
          const equivalent = Object.values(entries).find(x => !x.supersededBy && canonical(x.text) === canonical(c.text))
          const id = equivalent?.id || c.id; const prior = entries[id]
          if (prior?.supersededBy) throw new Error(`claim ${id} was superseded by ${prior.supersededBy}; restatement requires a new claim id with cited new evidence`)
          if (c.kind === 'provisional' && c.valid_until < today && (prior?.expiredAt || recentArchived.some(a => a.id === id))) c.valid_until = new Date(Date.parse(today) + 14 * 86400000).toISOString().slice(0, 10)
          if (prior?.kind === 'correction' && c.kind !== 'correction' && canonical(prior.text) !== canonical(c.text)) throw new Error(`claim ${id}: an explicit correction requires a new cited correction`)
          const evidence = { date: c.date, source: c.source, speaker: c.speaker }
          const refs = prior?.evidence || []
          if (prior && canonical(prior.text) !== canonical(c.text) && prior.date === c.date && prior.source === c.source) throw new Error(`claim ${id}: changed text needs new evidence`)
          const fresh = !refs.some(e => JSON.stringify(e) === JSON.stringify(evidence))
          const same = prior && canonical(prior.text) === canonical(c.text)
          const updated = same ? { ...prior, ...(prior.kind === 'provisional' && c.kind === 'provisional' && (fresh || prior.expiredAt) ? { date: c.date, source: c.source, valid_until: c.valid_until, expiredAt: null } : {}), ...(c.kind === 'correction' ? { kind: 'correction', valid_until: null, expiredAt: null } : {}) } : { ...c, id, history: [...(prior?.history || []), ...(prior ? [{ text: prior.text, date: prior.date, source: prior.source }] : [])].slice(-20) }
          updated.evidence = [...refs, ...(fresh ? [evidence] : [])].slice(-40)
          entries[id] = updated
          if (!prior) delta.added.push(id); else if (JSON.stringify(prior) !== JSON.stringify(updated)) delta.updated.push(id)
          for (const superseded of c.supersedes) {
            if (!entries[superseded] || superseded === id) throw new Error(`claim ${id}: supersedes must name another existing claim`)
            if (entries[superseded].kind === 'correction' && c.kind !== 'correction') throw new Error(`claim ${id}: inference cannot erase a correction`)
            entries[superseded] = { ...entries[superseded], supersededBy: id }
          }
        }
        expireAndArchive(home, target, entries, recentArchived, delta, today, env)
        // The claims the last changing update added or changed keep their
        // priority in later renders, so an update that changes nothing
        // renders the same document.
        const changed = [...delta.added, ...delta.updated]
        ledger = { ...old, capacityWarning: Object.keys(entries).length > 1000, claims: entries, recentArchived: recentArchived.slice(-20), max_chars: max_chars ?? old.max_chars, ...(changed.length ? { fresh: changed } : {}) }
        if (isDeepStrictEqual(ledger, {...old,capacityWarning:old.capacityWarning ?? false})) return { ...s, reflectionImports }
        ledger.rev++
        return { ...s, reflectionImports, reflection: { ...s.reflection, [target]: ledger } }
      }, env)
      writeReflectionDetail(home, target, ledger, env)
      const rendered = render(ledger, target, ledger.max_chars, ledger.fresh || [])
      // Only this update's own claims are reported as not fitting.
      const changedNow = new Set([...delta.added, ...delta.updated])
      rendered.omittedFresh = rendered.omittedFresh.filter(id => changedNow.has(id))
      if (target === 'user') validateUser(rendered.body); else validateDream(rendered.body)
      const result = writeReflection(home, target, rendered.body, env, ledger.rev)
      if (target === 'dream' && !result.superseded && !result.conflict && result.written) updateState(home, s => s.reflection?.dream?.rev !== ledger.rev ? s : ({ ...s, reflectionImports: { ...s.reflectionImports, dream: reflectionHash(rendered.body) } }), env)
      if (target === 'dream' && !result.conflict && !result.superseded && !result.unchanged) writeInHome(home, `dreams/alignment/${today}.md`, readText(join(home, 'dreams/alignment/latest.md'), ''), env)
      const fitWarning = rendered.omittedFresh.length ? `New or changed claim(s) ${rendered.omittedFresh.join(', ')} did not fit the ${ledger.max_chars}-character ${reflectionPath(target)} budget even after older lines were trimmed; they are kept in mind/reflection/${target}.md. Retire or supersede older claims, or raise max_chars.` : null
      const warning = [ledger.capacityWarning ? 'Owner corrections exceed the claim budget; retained in full. Review them with the owner.' : null, fitWarning, invalidDateWarning(invalidDates, target === 'dream')].filter(Boolean).join(' ')
      return { ...result, ...(warning ? { warning } : {}), revision: ledger.rev, delta, omitted: rendered.omitted, ...(rendered.omittedFresh.length ? { omittedFresh: rendered.omittedFresh } : {}), detail: `mind/reflection/${target}.md` }
    },
  }]
}
