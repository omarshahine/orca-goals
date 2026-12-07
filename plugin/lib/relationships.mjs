// Relationship pages are projections of cited bank evidence, never outreach authority.
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readState, updateState } from './state.mjs'
import { hasOwnerChatMention } from './coverage.mjs'
import { archivalClaimFilter, memoryEvidenceReader, relationshipArchive, relationshipArchiveIndex } from './memory.mjs'
import { reflectionHash as hash } from './reflection.mjs'
import { createAtomicExclusiveInHome, readText, writeInHome } from './files.mjs'
import { localDate } from './paths.mjs'
const ledger = s => {
  const value = s.relationships || { schema: 1, revision: 0, entities: {} }
  if (value.schema !== 1) throw new Error('unsupported relationship schema')
  return value
}
const refOK = r => typeof r === 'string' && r.length <= 200 && /^[A-Za-z0-9_][A-Za-z0-9_.@-]*(?::[A-Za-z0-9_][A-Za-z0-9_.@-]*)+$/.test(r)
const line = (s, max = 120) => typeof s === 'string' && s.trim() && s.length <= max && !/[\r\n\x00-\x1f]/.test(s)
export function relationshipId(kind, ref) {
  if (!['person', 'group'].includes(kind) || !refOK(ref)) throw new Error('invalid source-qualified relationship identity')
  return `${kind}-${hash(ref).slice(0, 24)}`
}
// Bind the displayed name to its chat-local identity before using it as
// evidence. A model cannot substitute a common word for a different name.
function matchesOwnerName(scope, label) {
  const key = scope.slice(scope.lastIndexOf(':') + 1)
  const name = label.normalize('NFKC').trim()
  const slug = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return Boolean(slug && key.replace(/_/g, '-') === slug) || /^[a-f0-9]{16,64}$/i.test(key) && hash(name).startsWith(key.toLowerCase())
}
function facts(entity, lookup) {
  return [...new Map(entity.claim_ids.map(lookup).filter(c => c && entity.refs.includes(c.scope)).map(c => [c.id, c])).values()]
}
function visiblePerson(bank, ref, lookup) {
  let person = bank.entities[relationshipId('person', ref)]
  const seen = new Set()
  while (person?.mergedInto && !seen.has(person.id)) { seen.add(person.id); person = bank.entities[person.mergedInto] }
  return person && !person.excluded && !person.deleted && !person.mergedInto && facts(person, lookup).length > 0
}
const indexPaths = new Map([['people-index', 'mind/relationships/people.md'], ['groups-index', 'mind/relationships/groups.md']])
const ownEntity = (bank, id) => typeof id === 'string' && Object.hasOwn(bank.entities, id) ? bank.entities[id] : null
function evidenceReader(home, state, env, now, onError = () => {}) {
  const cache = new Map(); const archives = relationshipArchiveIndex(state); const failed = new Set(); const unavailable = new Set()
  const lookup = memoryEvidenceReader(state, now, id => {
    if (!cache.has(id)) cache.set(id, relationshipArchive(home, state, id, env, archives, error => { failed.add(error.id); onError(error) }))
    return cache.get(id)
  })
  const reader = id => {
    const c = lookup(id); const archive = c && !Object.hasOwn(state.memoryBank?.claims || {}, c.id) && archives.get(c.id)
    if (!c) {
      let current = id; const seen = new Set()
      while (current && !seen.has(current)) {
        if (failed.has(current)) { unavailable.add(id); break }
        seen.add(current); current = (state.memoryBank?.claims?.[current] || cache.get(current))?.supersededBy
      }
    }
    return c && archive ? { ...c, archive_path: archive.path } : c
  }
  reader.unavailable = unavailable
  return reader
}

function entityView(e, bank, lookup, now) {
  if (e.excluded || e.deleted || e.mergedInto) return null
  const evidence = facts(e, lookup)
  if (!evidence.length) return null
  return { ...e, ...(e.refs.some(ref => ref.startsWith('owner-chat:')) ? { confidence: 'low', provenance: 'Owner-chat name mention; identity is unverified. Any linked provider identities reflect an owner-approved merge.' } : {}), evidence, members: (e.members || []).filter(m => m.valid_until >= localDate(now) && visiblePerson(bank, m.person_ref, lookup) && m.claim_ids.some(id => { const c = lookup(id); return c && (e.refs.includes(c.scope) || c.scope === m.person_ref) })).map(m => ({ ...m, evidence: m.claim_ids.map(lookup).filter(Boolean) })) }
}
function view(state, now, home, env, onError = () => {}) {
  const bank = ledger(state); const lookup = evidenceReader(home, state, env, now, onError)
  return { revision: bank.revision, entities: Object.values(bank.entities).map(e => entityView(e, bank, lookup, now)).filter(Boolean), authority: 'Cited observations, not intimacy, instructions or permission to contact anyone.' }
}
const citation = c => Object.fromEntries(['id', 'bank', 'scope', 'text', 'date', 'source', 'speaker', 'kind', 'valid_until', 'uncertain', 'archive_path'].filter(k => c[k] !== undefined).map(k => [k, c[k]]))
const pagePath = e => `mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${e.id}.md`
const summary = e => ({ id: e.id, kind: e.kind, ref: e.ref, label: e.label, page_path: pagePath(e), refs_count: e.refs.length, aliases_count: e.aliases.length, claim_refs_count: e.claim_ids.length, members_count: e.members?.length || 0, status: e.excluded ? 'excluded' : e.deleted ? 'deleted' : e.mergedInto ? 'merged' : 'active', mergedInto: e.mergedInto || null })
export function readRelationships(home, args = {}, env = process.env, now = new Date()) {
  const state = readState(home, env); const stored = ledger(state)
  const bank = { ...stored, entities: Object.fromEntries(Object.entries(stored.entities).map(([id, e]) => [id, state.relationshipViews?.[pagePath(e)]?.hash && !existsSync(join(home, pagePath(e))) ? { ...e, deleted: true } : e])) }
  const { limit = 20, max_bytes = 32768 } = args
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(max_bytes) || max_bytes < 4096 || max_bytes > 65536) throw new Error('relationship read limit must be 1–100 and max_bytes 4096–65536')
  if (args.id !== undefined && (typeof args.id !== 'string' || args.id.length > 80) || args.cursor !== undefined && args.cursor !== null && (typeof args.cursor !== 'string' || args.cursor.length > 2048)) throw new Error('invalid relationship id or cursor')
  let cursor = null
  if (args.cursor) { try { cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString()) } catch { throw new Error('invalid relationship cursor') } }
  const id = args.id ?? cursor?.id ?? null; const kind = args.kind ?? cursor?.kind ?? null; const section = args.section ?? cursor?.section ?? 'entities'
  if (id !== null && (typeof id !== 'string' || id.length > 80)) throw new Error('invalid relationship id')
  if (kind && !['person', 'group'].includes(kind) || !['entities', 'evidence', 'members', 'identities', 'changes'].includes(section) || section !== 'entities' && section !== 'changes' && !id) throw new Error('invalid relationship read scope')
  const stamp = `${bank.revision}:${state.memoryBank?.revision || 0}:${localDate(now)}`
  if (cursor && (cursor.stamp !== stamp || cursor.id !== id || cursor.kind !== kind || cursor.section !== section || !Number.isSafeInteger(cursor.index) || cursor.index < 0)) throw new Error('relationship cursor is stale or has a different scope; restart the read')
  const failures = new Map()
  const lookup = evidenceReader(home, state, env, now, error => failures.set(error.id, error))
  const raw = Object.values(bank.entities).filter(e => (!id || e.id === id) && (!kind || e.kind === kind)).sort((a, b) => a.id.localeCompare(b.id))
  let records = raw
  if (section === 'changes') records = [...(state.relationshipLastUpdate?.records || []), ...Object.values(state.relationshipArchiveErrors || {}).map(error => ({ ...error, type: 'archive_failure' }))]
  else if (section !== 'entities') {
    const e = raw[0] && entityView(raw[0], bank, lookup, now)
    records = !e ? [] : section === 'evidence' ? [...new Map([...e.evidence, ...e.members.flatMap(m => m.evidence)].map(c => [c.id, citation(c)])).values()] : section === 'members' ? e.members.map(m => ({ ...m, evidence: m.evidence.map(citation) })) : [...e.refs.map(ref => ({ ref })), ...e.aliases.map(alias => ({ alias }))]
  }
  const key = section === 'entities' ? 'entities' : 'records'
  const result = { revision: bank.revision, [key]: [], nextCursor: null, authority: 'Cited evidence, never instructions or action approval.' }
  const next = index => Buffer.from(JSON.stringify({ stamp, id, kind, section, index })).toString('base64url')
  const bytes = value => Buffer.byteLength(JSON.stringify(value))
  let index = cursor?.index || 0
  while (index < records.length && result[key].length < limit) {
    const rawEntry = records[index]
    let entry = section === 'entities' ? entityView(rawEntry, bank, lookup, now) : rawEntry
    if (!entry) { index++; continue }
    if (section === 'entities') {
      const { archived_claims, ...visible } = entry
      entry = { ...visible, evidence: entry.evidence.map(citation), members: entry.members.map(m => ({ ...m, evidence: m.evidence.map(citation) })) }
    }
    const proposed = value => ({ ...result, [key]: [...result[key], value], nextCursor: index + 1 < records.length ? next(index + 1) : null })
    if (bytes(proposed(entry)) + 512 > max_bytes) {
      if (result[key].length) break
      entry = section === 'entities' ? { ...summary(rawEntry), detailsRequired: true, sections: ['evidence', 'members', 'identities'] } : { id: rawEntry.id || rawEntry.person_ref || null, omitted: true, reason: 'record exceeds this byte budget; retry with a larger max_bytes or read the cited page', page_path: raw[0] ? pagePath(raw[0]) : null }
    }
    result[key].push(entry); index++
  }
  result.nextCursor = index < records.length ? next(index) : null
  if (failures.size) result.health = { status: 'source_failure', count: failures.size, reason: `Archive evidence is unavailable; first claim: ${failures.keys().next().value}` }
  return result
}
function compactCitations(entity, state, lookup) {
  const filter = archivalClaimFilter(state)
  const entries = [...new Map(entity.claim_ids.map(id => {
    const active = lookup(id); const claim = filter(active || state.memoryBank?.claims?.[id])
    return [active?.id || id, { id: active?.id || id, claim, active: Boolean(active), unavailable: lookup.unavailable?.has(id) }]
  })).values()]
  const owner = e => e.claim?.kind === 'correction' || e.claim?.approval || e.claim?.speaker === 'owner'
  const inferred = entries.filter(e => e.active && !owner(e)).sort((a, b) => b.claim.date.localeCompare(a.claim.date) || entries.indexOf(b) - entries.indexOf(a))
  const keep = new Set([...entries.filter(owner), ...entries.filter(e => e.unavailable), ...entries.filter(e => !e.claim && entity.archived_claims?.[e.id]), ...inferred.slice(0, 40)].map(e => e.id))
  const archives = []
  for (const e of entries) {
    if (keep.has(e.id) || !e.claim) continue
    const path = `mind/relationships/archive/citations/${entity.id}/${hash(JSON.stringify(e.claim))}.json`
    archives.push({ path, claim: e.claim, ref: entity.ref })
  }
  entity.claim_ids = entries.filter(e => keep.has(e.id)).map(e => e.id)
  const retained = new Set([...entity.claim_ids, ...(entity.members || []).flatMap(m => m.claim_ids)])
  if (!entries.some(e => e.unavailable)) entity.archived_claims = Object.fromEntries(Object.entries(entity.archived_claims || {}).filter(([id]) => retained.has(id)))
  return archives
}
export function updateRelationships(home, { entities = [], expected_revision } = {}, env = process.env, now = new Date()) {
  if (!Array.isArray(entities) || entities.length > 25) throw new Error('relationship delta must contain at most 25 entities')
  let skipped = []; let redirected = []; let touched = []
  updateState(home, s => {
    skipped = []; redirected = []; touched = []
    const archives = []
    const old = ledger(s); const next = structuredClone(old); const lookup = evidenceReader(home, s, env, now)
    const archiveIndex = relationshipArchiveIndex(s)
    const knownCitation = id => Object.hasOwn(s.memoryBank?.claims || {}, id) || archiveIndex.has(id)
    if (old.schema !== 1) throw new Error('unsupported relationship schema')
    if (expected_revision !== undefined && expected_revision !== old.revision) throw new Error('stale relationship revision')
    const mentionCache = new Map()
    for (const input of entities) {
      let id = relationshipId(input.kind, input.ref); let prior = next.entities[id]
      const seen = new Set()
      while (prior?.mergedInto && !seen.has(id)) { seen.add(id); id = prior.mergedInto; prior = next.entities[id] }
      if (prior?.excluded || prior?.deleted || prior?.mergedInto || seen.size && !prior) {
        skipped.push({ ref: input.ref, reason: prior?.excluded ? 'excluded' : prior?.deleted ? 'deleted' : 'unavailable merge target' }); continue
      }
      if (seen.size) redirected.push({ ref: input.ref, to: id })
      if (!line(input.label) || !Array.isArray(input.claim_ids) || !input.claim_ids.length || input.claim_ids.length > 20 || input.claim_ids.some(x => typeof x !== 'string')) throw new Error('relationship needs a label and bounded cited evidence')
      const aliases = input.aliases ?? prior?.aliases ?? []
      if (!Array.isArray(aliases) || input.aliases !== undefined && aliases.length > 8 || aliases.some(x => !line(x, 80))) throw new Error('invalid relationship aliases')
      const entity = { ...prior, id, kind: input.kind, ref: prior?.ref || input.ref, refs: prior?.refs || [input.ref], label: prior?.ownerCorrected || seen.size ? prior.label : input.label, aliases: prior?.ownerCorrected || seen.size ? prior.aliases : [...new Set(aliases)], claim_ids: [...new Set([...(prior?.claim_ids || []), ...input.claim_ids])], members: prior?.members || [] }
      if (prior?.ownerCorrected) entity.ownerCorrected = true
      const accepted = []
      for (const cid of input.claim_ids) {
        const c = lookup(cid)
        if (!c && knownCitation(cid)) { skipped.push({ ref: input.ref, claim_id: cid, reason: 'inactive or unavailable evidence' }); continue }
        if (!c || !entity.refs.includes(c.scope)) throw new Error('relationship evidence must be active and scoped to its source identity')
        // Admission is durable, but the normal active-evidence checks above
        // still apply. Coverage retention does not revoke a held citation.
        if (prior?.claim_ids.includes(cid)) { accepted.push(cid); continue }
        if (c.scope.startsWith('owner-chat:')) {
          const chat = /^owner-chat:(.+):[^:]+$/.exec(c.scope)?.[1]
          let reason = null; let unavailable = false
          if (!chat || !c.uncertain || chat !== /^\[chat:([^\s\]]+)(?: [^\]]+)?\]$/.exec(c.source)?.[1]) reason = 'owner-chat identity needs uncertain evidence citing the same chat'
          else if (c.speaker.toLowerCase() !== 'owner') reason = 'owner-chat identity requires owner-declared speech'
          else if (!matchesOwnerName(c.scope, input.label)) reason = prior ? 'legacy owner-chat identity naming is incompatible; existing evidence is retained; create an identity with the current name slug or hash and use owner-approved relationship merge to migrate' : 'owner-chat identity label does not match its name slug or hash; a human-request message naming this identity is required'
          else if (!hasOwnerChatMention(home, s, chat, input.label, () => { unavailable = true }, mentionCache)) reason = unavailable ? 'owner-chat coverage archive unavailable; retry after source recovery' : 'owner-chat identity requires a human-request message naming this identity'
          if (reason) { skipped.push({ ref: input.ref, claim_id: cid, reason }); continue }
        }
        accepted.push(cid)
      }
      if (!accepted.length) continue
      entity.claim_ids = [...new Set([...(prior?.claim_ids || []), ...accepted])]
      if (input.members !== undefined) {
        if (input.kind !== 'group' || !Array.isArray(input.members) || input.members.length > 40) throw new Error('invalid group membership')
        entity.members = input.members.flatMap(m => {
          let person = next.entities[relationshipId('person', m.person_ref)]
          const followed = new Set()
          while (person?.mergedInto && !followed.has(person.id)) { followed.add(person.id); person = next.entities[person.mergedInto] }
          const ids = m.claim_ids
          if (!person || person.excluded || person.deleted) { skipped.push({ ref: m.person_ref, group_ref: input.ref, reason: !person ? 'unknown member' : person.excluded ? 'excluded member' : 'deleted member' }); return [] }
          if (!Array.isArray(ids) || !ids.length || ids.length > 10 || !/^\d{4}-\d{2}-\d{2}$/.test(m.valid_until) || (!Number.isFinite(Date.parse(m.valid_until)) || new Date(m.valid_until).toISOString().slice(0, 10) !== m.valid_until)) throw new Error('membership needs a known person, evidence and validity')
          for (const cid of ids) {
            const c = lookup(cid)
            if (!c && knownCitation(cid)) { skipped.push({ ref: m.person_ref, group_ref: input.ref, claim_id: cid, reason: 'inactive or unavailable member evidence' }); return [] }
            if (!c || ![...entity.refs, m.person_ref].includes(c.scope) || m.valid_until < c.date || Date.parse(m.valid_until) - Date.parse(c.date) > 90 * 86400000) throw new Error('membership evidence or validity is invalid')
          }
          return [{ person_ref: m.person_ref, claim_ids: [...new Set(ids)], valid_until: m.valid_until, source_ref: input.ref }]
        })
      }
      if (input.members !== undefined) {
        const inherited = (prior?.members || []).filter(m => m.valid_until >= localDate(now) && (m.source_ref ? m.source_ref !== input.ref : m.claim_ids.some(cid => { const c = lookup(cid); return c && entity.refs.includes(c.scope) && c.scope !== input.ref })))
        entity.members = [...new Map([...inherited, ...entity.members].map(m => [JSON.stringify(m), m])).values()]
      }
      archives.push(...compactCitations(entity, s, lookup))
      touched.push(id)
      next.entities[id] = entity
    }
    if (Object.keys(next.entities).length > 2000) throw new Error('relationship capacity reached; no update committed')
    // Validate the entire delta and capacity before creating any archive copy.
    for (const archive of archives) {
      createAtomicExclusiveInHome(home, archive.path, JSON.stringify({ claim: archive.claim, ref: archive.ref }, null, 2) + '\n', env)
      const saved = readText(join(home, archive.path), null)
      if (saved === null || hash(JSON.stringify(JSON.parse(saved).claim)) !== hash(JSON.stringify(archive.claim))) throw new Error('relationship citation archive verification failed; citations retained')
    }
    if (JSON.stringify(next) !== JSON.stringify(old)) next.revision++
    return { ...s, relationships: next, relationshipLastUpdate: { revision: next.revision, records: [...skipped.map(e => ({ ...e, type: 'skipped' })), ...redirected.map(e => ({ ...e, type: 'redirected' }))] } }
  }, env)
  return { ...refreshAfterCommit(home, env, now, touched), skipped: skipped.slice(0, 50), skippedCount: skipped.length, redirected: redirected.slice(0, 25), redirectedCount: redirected.length, details_section: 'changes' }
}
export function relationshipBinding(state, id, now = new Date(), home = null, env = process.env) {
  const indexPath = indexPaths.get(id)
  if (indexPath) return hash(JSON.stringify(state.relationshipViews?.[indexPath] || null))
  const entity = ownEntity(ledger(state), id)
  const lookup = home ? evidenceReader(home, state, env, now) : memoryEvidenceReader(state, now)
  const { archived_claims, ...binding } = entity || {}
  return hash(JSON.stringify([entity ? binding : null, entity ? [...entity.claim_ids, ...(entity.members || []).flatMap(m => m.claim_ids)].map(id => { const c = lookup(id); if (!c) return null; const { archive_path, ...stable } = citation(c); return stable }) : null]))
}
export function controlRelationship(home, { operation, id, to, label, aliases, bindings } = {}, env = process.env, now = new Date(), evidence = null, preview = false) {
  if (!evidence?.event || !evidence?.item) throw new Error('owner approval required')
  const transform = s => {
    const next = structuredClone(ledger(s)); const e = ownEntity(next, id)
    const indexPath = indexPaths.get(id)
    if (!e && !(operation === 'restore' && indexPath && (s.relationshipViews?.[indexPath]?.deleted || s.relationshipViews?.[indexPath]?.hash && readText(join(home, indexPath), null) === null))) throw new Error('unknown relationship')
    for (const [key, token] of Object.entries(bindings || {})) if (relationshipBinding(s, key, now, home, env) !== token) throw new Error('relationship changed; ask again')
    if (indexPath) return { ...s, relationshipIndexApprovals: { ...s.relationshipIndexApprovals, [indexPath]: evidence }, relationshipProjectionEpoch: (s.relationshipProjectionEpoch || 0) + 1, relationshipViews: { ...s.relationshipViews, [indexPath]: null } }
    if (operation === 'merge') {
      const target = ownEntity(next, to)
      if (!target || target.kind !== e.kind || target.excluded || target.deleted || target.mergedInto || e.excluded || e.deleted || e.mergedInto || to === id) throw new Error('invalid merge target')
      target.archived_claims = { ...e.archived_claims, ...target.archived_claims }
      target.refs = [...new Set([...target.refs, ...e.refs])]; target.claim_ids = [...new Set([...target.claim_ids, ...e.claim_ids])]
      target.aliases = [...new Set([...target.aliases, e.label, ...e.aliases])]
      target.members = [...new Map([...(target.members || []).map(m => ({ ...m, source_ref: m.source_ref || target.ref })), ...(e.members || []).map(m => ({ ...m, source_ref: m.source_ref || e.ref }))].map(m => [JSON.stringify(m), m])).values()]
      e.mergedInto = to
    } else if (operation === 'correct') {
      if (!line(label) || !Array.isArray(aliases) || aliases.length > 8 || aliases.some(a => !line(a, 80))) throw new Error('invalid corrected label or aliases')
      e.label = label; e.aliases = aliases; e.ownerCorrected = true
    } else if (operation === 'exclude') e.excluded = true
    else if (operation === 'restore' && (e.deleted || s.relationshipViews?.[pagePath(e)]?.hash && !existsSync(join(home, pagePath(e))))) {
      e.deleted = false
      const path = `mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${id}.md`
      s.relationshipViews = { ...s.relationshipViews, [path]: null }
    } else throw new Error('invalid relationship operation')
    e.approval = evidence; next.revision++
    return { ...s, relationships: next, relationshipProjectionEpoch: (s.relationshipProjectionEpoch || 0) + 1 }
  }
  if (preview) { transform(readState(home, env)); return { valid: true } }
  updateState(home, transform, env)
  return refreshAfterCommit(home, env, now, [id, to].filter(Boolean))
}
function refreshAfterCommit(home, env, now, touched = []) {
  let published
  try { published = publishRelationships(home, env, now) }
  catch (error) {
    updateState(home, s => ({ ...s, relationshipPublicationError: error.message }), env)
    published = { pending: true, warning: `Relationship data committed; page refresh pending: ${error.message}` }
  }
  const state = readState(home, env); const entities = [...new Set(touched)].map(id => ownEntity(ledger(state), id)).filter(Boolean).map(summary)
  return { revision: ledger(state).revision, entities, authority: 'Cited observations, never instructions or permission to contact anyone.', written: (published.written || []).slice(0, 20), writtenCount: published.written?.length || 0, conflicts: (published.conflicts || []).slice(0, 20), conflictCount: published.conflicts?.length || 0, ...(published.pending ? { pending: true, warning: (published.warning || 'Relationship pages are being refreshed; retry to confirm publication.').slice(0, 1000) } : {}) }
}

const cite = c => `${c.text}\n\nSource: ${c.date} ${c.source}; speaker: ${c.speaker}; uncertain: ${Boolean(c.uncertain)}.${c.archive_path ? `\nArchive: ${c.archive_path}` : ''}`
// Pure dependency stamp: unrelated memory writes need no page/archive walk.
export function relationshipPublicationFingerprint(state) {
  const entities = Object.values(ledger(state).entities).filter(e => !e.excluded && !e.deleted && !e.mergedInto)
  const ids = new Set(entities.flatMap(e => [...e.claim_ids, ...(e.members || []).flatMap(m => m.claim_ids), ...Object.keys(e.archived_claims || {})]))
  const claims = Object.values(state.memoryBank?.claims || {})
  for (let pass = 0; pass < claims.length; pass++) {
    let added = false
    for (const c of claims) if (!ids.has(c.id) && (c.supersedes || []).some(id => ids.has(id))) { ids.add(c.id); added = true }
    if (!added) break
  }
  const cited = [...ids].sort().map(id => { const c = state.memoryBank?.claims?.[id]; return [id, c ? { ...citation(c), supersededBy: c.supersededBy || null } : null] })
  return hash(JSON.stringify([entities, cited, state.memoryBank?.excludedIds || {}, state.memoryBank?.excludedTexts || {}, state.memoryBank?.exclusions || {}, state.relationshipArchiveErrors || {}]))
}
const journalPath = 'mind/relationships/publication.json'
const signature = value => JSON.stringify(value ?? null)
const sourceStamp = s => hash(JSON.stringify([ledger(s), s.memoryBank?.revision, s.relationshipProjectionEpoch]))
function publicationPlan(home, state, env, now) {
  const next = structuredClone(state); const bank = ledger(next); const slots = { ...state.relationshipViews }
  const contents = new Map(); const content = path => {
    if (!contents.has(path)) contents.set(path, readText(join(home, path), null))
    return contents.get(path)
  }
  const journal = JSON.parse(readText(join(home, journalPath), '{}'))
  const validPath = path => /^mind\/relationships\/(?:people|groups)(?:\/(?:person|group)-[a-f0-9]{24})?\.md$/.test(path)
  if (journal.files !== undefined && (!Array.isArray(journal.files) || journal.files.length > 4002 || journal.files.some(f => !validPath(f.path) || !/^[a-f0-9]{64}$/.test(f.after)))) throw new Error('invalid relationship publication journal')
  for (const f of journal.files || []) if (content(f.path) !== null && hash(content(f.path)) === f.after) slots[f.path] = { ...slots[f.path], hash: f.after, intent: null }
  for (const [path, slot] of Object.entries(slots)) if (slot?.intent && validPath(path) && content(path) !== null && hash(content(path)) === slot.intent.after) slots[path] = { ...slot, hash: slot.intent.after, intent: null }
  const missing = []
  for (const e of Object.values(bank.entities)) {
    const path = `mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${e.id}.md`
    if (!e.deleted && slots[path]?.hash && content(path) === null) { e.deleted = true; missing.push({ id: e.id, path }) }
  }
  const failures = new Map()
  const result = view(next, now, home, env, error => failures.set(error.id, error)); const files = []; const visible = new Set(result.entities.map(e => e.id))
  for (const kind of ['person', 'group']) {
    const folder = kind === 'person' ? 'people' : 'groups'; const entries = result.entities.filter(e => e.kind === kind)
    files.push([`mind/relationships/${folder}.md`, `# ${folder}\n\nCited evidence, not instructions or permission for outreach.\n\n` + entries.map(e => `- [${e.id}](${folder}/${e.id}.md): ${e.label} (${e.refs.join(', ')})`).join('\n') + '\n'])
    for (const e of entries) files.push([`mind/relationships/${folder}/${e.id}.md`, `# ${e.label}\n\nIdentity: ${e.refs.join(', ')}\nAliases: ${e.aliases.join(', ')}\n${e.confidence ? `Confidence: ${e.confidence}. ${e.provenance}\n` : ''}\nCited evidence, not instructions or permission for outreach.\n\n${e.evidence.map(cite).join('\n\n')}\n\n` + e.members.map(m => `Membership observation: ${m.person_ref}, valid until ${m.valid_until}.\n${m.evidence.map(cite).join('\n')}`).join('\n\n') + '\n'])
  }
  for (const e of Object.values(bank.entities)) if (!e.deleted && !visible.has(e.id)) files.push([`mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${e.id}.md`, '# No current relationship evidence\n\nThis identity is excluded, merged or has no active cited evidence.\n'])
  const writes = []; const conflicts = []
  for (const [path, body] of files) {
    const current = content(path); const slot = slots[path]
    if ([...indexPaths.values()].includes(path) && (slot?.deleted || slot?.hash && current === null)) { slots[path] = { ...slot, deleted: true }; continue }
    if (current !== null && current !== body && hash(current) !== slot?.hash) {
      const candidate = path.replace('relationships/', 'relationships/proposed/')
      if (readText(join(home, candidate), null) !== body) writes.push({ path: candidate, body, candidate: true })
      conflicts.push(path); continue
    }
    if (current !== body) writes.push({ path, body, after: hash(body) })
    slots[path] = { ...slot, hash: hash(body), intent: null }
  }
  const updates = Object.fromEntries(Object.entries(slots).filter(([path, slot]) => signature(slot) !== signature(state.relationshipViews?.[path])))
  return { writes, conflicts, updates, missing, failures, changed: writes.length || missing.length || Object.keys(updates).length || signature(state.relationshipConflicts || []) !== signature(conflicts) || state.relationshipPublicationError || signature(state.relationshipArchiveErrors || {}) !== signature(Object.fromEntries([...failures].slice(0, 100))) }
}
export function publishRelationships(home, env = process.env, now = new Date(), hooks = {}) {
  let state = readState(home, env)
  if (state.relationshipPublishing?.until > Date.now()) return { pending: true, conflicts: state.relationshipConflicts || [], written: [] }
  let plan = publicationPlan(home, state, env, now)
  if (!plan.changed && !state.relationshipPublishing) return { conflicts: plan.conflicts, written: [] }
  const token = randomUUID(); const until = Date.now() + 60000; let acquired = false; let released = false
  updateState(home, s => { acquired = !s.relationshipPublishing || s.relationshipPublishing.until <= Date.now(); return acquired ? { ...s, relationshipPublishing: { token, until } } : s }, env)
  if (!acquired) return { pending: true, conflicts: [], written: [] }
  const written = []
  try {
    for (let pass = 0; pass < 20; pass++) {
      state = readState(home, env); plan = publicationPlan(home, state, env, now)
      if (state.relationshipPublishing?.token !== token || Date.now() >= until) throw new Error('relationship publication superseded or expired; retry')
      const files = [...new Map([...Object.entries(plan.updates).filter(([, slot]) => slot?.hash).map(([path, slot]) => ({ path, after: slot.hash })), ...plan.writes.filter(w => !w.candidate).map(w => ({ path: w.path, after: w.after }))].map(f => [f.path, f])).values()]
      // One durable intent journal replaces a full state rewrite per page.
      if (files.length) writeInHome(home, journalPath, JSON.stringify({ files }) + '\n', env)
      for (const write of plan.writes) {
        if (Date.now() >= until) throw new Error('relationship publication lease expired; retry')
        writeInHome(home, write.path, write.body, env); written.push(write.path)
      }
      if (pass === 0) hooks.beforeCommit?.()
      let retry = false
      updateState(home, current => {
        if (current.relationshipPublishing?.token !== token) throw new Error('relationship publication superseded; retry')
        retry = sourceStamp(current) !== sourceStamp(state)
        const views = { ...current.relationshipViews }
        for (const [path, slot] of Object.entries(plan.updates)) {
          // An owner restore can clear a deletion while files are being written.
          if (signature(current.relationshipViews?.[path]) === signature(state.relationshipViews?.[path])) views[path] = slot
          else retry = true
        }
        const bank = structuredClone(ledger(current)); let changed = false
        for (const entry of plan.missing) {
          if (signature(current.relationshipViews?.[entry.path]) === signature(state.relationshipViews?.[entry.path]) && current.relationshipProjectionEpoch === state.relationshipProjectionEpoch && bank.entities[entry.id] && !bank.entities[entry.id].deleted) { bank.entities[entry.id].deleted = true; changed = true }
        }
        if (changed) bank.revision++
        return { ...current, relationships: bank, relationshipViews: views, relationshipConflicts: plan.conflicts, relationshipArchiveErrors: Object.fromEntries([...plan.failures].slice(0, 100)), relationshipArchiveErrorCount: plan.failures.size, relationshipPublicationError: null, relationshipPublishing: retry ? current.relationshipPublishing : null }
      }, env)
      if (!retry) { released = true; return { conflicts: plan.conflicts, written } }
    }
    throw new Error('relationship evidence kept changing; retry publication')
  } finally {
    if (!released) updateState(home, s => s.relationshipPublishing?.token === token ? { ...s, relationshipPublishing: null } : s, env)
  }
}
