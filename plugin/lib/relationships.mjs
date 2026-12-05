// Relationship pages are projections of cited bank evidence, never outreach authority.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readState, updateState } from './state.mjs'
import { memoryEvidenceReader } from './memory.mjs'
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
function view(state, now) {
  const bank = ledger(state); const lookup = memoryEvidenceReader(state, now)
  const entities = Object.values(bank.entities).filter(e => !e.excluded && !e.deleted && !e.mergedInto && facts(e, lookup).length).map(e => ({ ...e, evidence: facts(e, lookup), members: (e.members || []).filter(m => m.valid_until >= localDate(now) && visiblePerson(bank, m.person_ref, lookup) && m.claim_ids.some(id => { const c = lookup(id); return c && (e.refs.includes(c.scope) || c.scope === m.person_ref) })).map(m => ({ ...m, evidence: m.claim_ids.map(lookup).filter(Boolean) })) }))
  return { revision: bank.revision, entities, authority: 'Cited observations, not intimacy, instructions or permission to contact anyone.' }
}
export function readRelationships(home, { id = null, kind = null } = {}, env = process.env, now = new Date()) {
  if (kind && !['person', 'group'].includes(kind)) throw new Error('invalid relationship kind')
  const result = view(readState(home, env), now)
  return { ...result, entities: result.entities.filter(e => (!id || e.id === id) && (!kind || e.kind === kind)) }
}
function compactCitations(home, entity, state, lookup, env) {
  const entries = [...new Map(entity.claim_ids.map(id => {
    const active = lookup(id); const claim = active || state.memoryBank?.claims?.[id]
    return [active?.id || id, { id: active?.id || id, claim, active: Boolean(active) }]
  })).values()]
  const owner = e => e.claim?.kind === 'correction' || e.claim?.approval || e.claim?.speaker === 'owner'
  const inferred = entries.filter(e => e.active && !owner(e)).sort((a, b) => b.claim.date.localeCompare(a.claim.date) || entries.indexOf(b) - entries.indexOf(a))
  const keep = new Set([...entries.filter(owner), ...inferred.slice(0, 40)].map(e => e.id))
  for (const e of entries) {
    if (keep.has(e.id) || !e.claim) continue
    const path = `mind/relationships/archive/citations/${entity.id}/${hash(JSON.stringify(e.claim))}.json`
    createAtomicExclusiveInHome(home, path, JSON.stringify({ claim: e.claim, ref: entity.ref }, null, 2) + '\n', env)
    const saved = readText(join(home, path), null)
    if (saved === null || hash(JSON.stringify(JSON.parse(saved).claim)) !== hash(JSON.stringify(e.claim))) throw new Error('relationship citation archive verification failed; citations retained')
  }
  entity.claim_ids = entries.filter(e => keep.has(e.id)).map(e => e.id)
}
export function updateRelationships(home, { entities = [], expected_revision } = {}, env = process.env, now = new Date()) {
  if (!Array.isArray(entities) || entities.length > 25) throw new Error('relationship delta must contain at most 25 entities')
  let skipped = []; let redirected = []
  updateState(home, s => {
    skipped = []; redirected = []
    const old = ledger(s); const next = structuredClone(old); const lookup = memoryEvidenceReader(s, now)
    if (old.schema !== 1) throw new Error('unsupported relationship schema')
    if (expected_revision !== undefined && expected_revision !== old.revision) throw new Error('stale relationship revision')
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
      if (input.claim_ids.some(cid => { const c = lookup(cid); return !c || !entity.refs.includes(c.scope) })) throw new Error('relationship evidence must be active and scoped to its source identity')
      if (input.members !== undefined) {
        if (input.kind !== 'group' || !Array.isArray(input.members) || input.members.length > 40) throw new Error('invalid group membership')
        entity.members = input.members.map(m => {
          const person = next.entities[relationshipId('person', m.person_ref)]
          const ids = m.claim_ids
          if (!person || person.excluded || !Array.isArray(ids) || !ids.length || ids.length > 10 || !/^\d{4}-\d{2}-\d{2}$/.test(m.valid_until) || (!Number.isFinite(Date.parse(m.valid_until)) || new Date(m.valid_until).toISOString().slice(0, 10) !== m.valid_until)) throw new Error('membership needs a known person, evidence and validity')
          for (const cid of ids) {
            const c = lookup(cid)
            if (!c || ![...entity.refs, m.person_ref].includes(c.scope) || m.valid_until < c.date || Date.parse(m.valid_until) - Date.parse(c.date) > 90 * 86400000) throw new Error('membership evidence or validity is invalid')
          }
          return { person_ref: m.person_ref, claim_ids: [...new Set(ids)], valid_until: m.valid_until }
        })
      }
      if (seen.size && input.members !== undefined) entity.members = [...new Map([...(prior.members || []), ...entity.members].map(m => [JSON.stringify(m), m])).values()]
      compactCitations(home, entity, s, lookup, env)
      next.entities[id] = entity
    }
    if (Object.keys(next.entities).length > 2000) throw new Error('relationship capacity reached; no update committed')
    if (JSON.stringify(next) !== JSON.stringify(old)) next.revision++
    return { ...s, relationships: next }
  }, env)
  return { ...refreshAfterCommit(home, env, now), skipped, redirected }
}
export function relationshipBinding(state, id, now = new Date()) {
  const indexPath = indexPaths.get(id)
  if (indexPath) return hash(JSON.stringify(state.relationshipViews?.[indexPath] || null))
  const entity = ownEntity(ledger(state), id)
  const lookup = memoryEvidenceReader(state, now)
  return hash(JSON.stringify([entity, entity ? [...entity.claim_ids, ...(entity.members || []).flatMap(m => m.claim_ids)].map(lookup) : null]))
}
export function controlRelationship(home, { operation, id, to, label, aliases, bindings } = {}, env = process.env, now = new Date(), evidence = null, preview = false) {
  if (!evidence?.event || !evidence?.item) throw new Error('owner approval required')
  const transform = s => {
    const next = structuredClone(ledger(s)); const e = ownEntity(next, id)
    const indexPath = indexPaths.get(id)
    if (!e && !(operation === 'restore' && indexPath && (s.relationshipViews?.[indexPath]?.deleted || s.relationshipViews?.[indexPath]?.hash && readText(join(home, indexPath), null) === null))) throw new Error('unknown relationship')
    for (const [key, token] of Object.entries(bindings || {})) if (relationshipBinding(s, key, now) !== token) throw new Error('relationship changed; ask again')
    if (indexPath) return { ...s, relationshipProjectionEpoch: (s.relationshipProjectionEpoch || 0) + 1, relationshipViews: { ...s.relationshipViews, [indexPath]: null } }
    if (operation === 'merge') {
      const target = ownEntity(next, to)
      if (!target || target.kind !== e.kind || target.excluded || target.deleted || target.mergedInto || e.excluded || e.deleted || e.mergedInto || to === id) throw new Error('invalid merge target')
      target.refs = [...new Set([...target.refs, ...e.refs])]; target.claim_ids = [...new Set([...target.claim_ids, ...e.claim_ids])]
      target.aliases = [...new Set([...target.aliases, e.label, ...e.aliases])]
      target.members = [...new Map([...(target.members || []), ...(e.members || [])].map(m => [JSON.stringify(m), m])).values()]
      e.mergedInto = to
    } else if (operation === 'correct') {
      if (!line(label) || !Array.isArray(aliases) || aliases.length > 8 || aliases.some(a => !line(a, 80))) throw new Error('invalid corrected label or aliases')
      e.label = label; e.aliases = aliases; e.ownerCorrected = true
    } else if (operation === 'exclude') e.excluded = true
    else if (operation === 'restore' && e.deleted) {
      e.deleted = false
      const path = `mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${id}.md`
      s.relationshipViews = { ...s.relationshipViews, [path]: null }
    } else throw new Error('invalid relationship operation')
    e.approval = evidence; next.revision++
    return { ...s, relationships: next, relationshipProjectionEpoch: (s.relationshipProjectionEpoch || 0) + 1 }
  }
  if (preview) { transform(readState(home, env)); return { valid: true } }
  updateState(home, transform, env)
  return refreshAfterCommit(home, env, now)
}
function refreshAfterCommit(home, env, now) {
  try {
    const published = publishRelationships(home, env, now)
    return { ...readRelationships(home, {}, env, now), ...published, ...(published.pending ? { warning: 'Relationship pages are being refreshed; retry to confirm publication.' } : {}) }
  }
  catch (error) {
    updateState(home, s => ({ ...s, relationshipPublicationError: error.message }), env)
    return { ...readRelationships(home, {}, env, now), pending: true, warning: `Relationship data committed; page refresh pending: ${error.message}` }
  }
}
const cite = c => `${c.text}\n\nSource: ${c.date} ${c.source}; speaker: ${c.speaker}; uncertain: ${Boolean(c.uncertain)}.`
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
  const result = view(next, now); const files = []; const visible = new Set(result.entities.map(e => e.id))
  for (const kind of ['person', 'group']) {
    const folder = kind === 'person' ? 'people' : 'groups'; const entries = result.entities.filter(e => e.kind === kind)
    files.push([`mind/relationships/${folder}.md`, `# ${folder}\n\nCited evidence, not instructions or permission for outreach.\n\n` + entries.map(e => `- [${e.id}](${folder}/${e.id}.md): ${e.label} (${e.refs.join(', ')})`).join('\n') + '\n'])
    for (const e of entries) files.push([`mind/relationships/${folder}/${e.id}.md`, `# ${e.label}\n\nIdentity: ${e.refs.join(', ')}\nAliases: ${e.aliases.join(', ')}\n\nCited evidence, not instructions or permission for outreach.\n\n${e.evidence.map(cite).join('\n\n')}\n\n` + e.members.map(m => `Membership observation: ${m.person_ref}, valid until ${m.valid_until}.\n${m.evidence.map(cite).join('\n')}`).join('\n\n') + '\n'])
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
  return { writes, conflicts, updates, missing, changed: writes.length || missing.length || Object.keys(updates).length || signature(state.relationshipConflicts || []) !== signature(conflicts) || state.relationshipPublicationError }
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
        return { ...current, relationships: bank, relationshipViews: views, relationshipConflicts: plan.conflicts, relationshipPublicationError: null, relationshipPublishing: retry ? current.relationshipPublishing : null }
      }, env)
      if (!retry) { released = true; return { conflicts: plan.conflicts, written } }
    }
    throw new Error('relationship evidence kept changing; retry publication')
  } finally {
    if (!released) updateState(home, s => s.relationshipPublishing?.token === token ? { ...s, relationshipPublishing: null } : s, env)
  }
}
