// Relationship pages are projections of cited bank evidence, never outreach authority.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readState, updateState } from './state.mjs'
import { memoryEvidenceReader } from './memory.mjs'
import { reflectionHash as hash } from './reflection.mjs'
import { readText, writeInHome } from './files.mjs'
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
export function updateRelationships(home, { entities = [], expected_revision } = {}, env = process.env, now = new Date()) {
  if (!Array.isArray(entities) || entities.length > 25) throw new Error('relationship delta must contain at most 25 entities')
  updateState(home, s => {
    const old = ledger(s); const next = structuredClone(old); const lookup = memoryEvidenceReader(s, now)
    if (old.schema !== 1) throw new Error('unsupported relationship schema')
    if (expected_revision !== undefined && expected_revision !== old.revision) throw new Error('stale relationship revision')
    for (const input of entities) {
      const id = relationshipId(input.kind, input.ref); const prior = next.entities[id]
      if (prior?.excluded || prior?.deleted || prior?.mergedInto) throw new Error('relationship is excluded, deleted or merged; owner control required')
      if (!line(input.label) || !Array.isArray(input.claim_ids) || !input.claim_ids.length || input.claim_ids.length > 20 || input.claim_ids.some(x => typeof x !== 'string')) throw new Error('relationship needs a label and bounded cited evidence')
      const aliases = input.aliases ?? prior?.aliases ?? []
      if (!Array.isArray(aliases) || input.aliases !== undefined && aliases.length > 8 || aliases.some(x => !line(x, 80))) throw new Error('invalid relationship aliases')
      const entity = { ...prior, id, kind: input.kind, ref: input.ref, refs: prior?.refs || [input.ref], label: prior?.ownerCorrected ? prior.label : input.label, aliases: prior?.ownerCorrected ? prior.aliases : [...new Set(aliases)], claim_ids: [...new Set([...(prior?.claim_ids || []), ...input.claim_ids])], members: prior?.members || [] }
      if (entity.claim_ids.length > Math.max(40, prior?.claim_ids.length || 0)) throw new Error('relationship evidence budget reached; no citations were dropped')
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
      next.entities[id] = entity
    }
    if (Object.keys(next.entities).length > 2000) throw new Error('relationship capacity reached; no update committed')
    if (JSON.stringify(next) !== JSON.stringify(old)) next.revision++
    return { ...s, relationships: next }
  }, env)
  return refreshAfterCommit(home, env, now)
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
    if (!e && !(operation === 'restore' && indexPath && s.relationshipViews?.[indexPath]?.deleted)) throw new Error('unknown relationship')
    for (const [key, token] of Object.entries(bindings || {})) if (relationshipBinding(s, key, now) !== token) throw new Error('relationship changed; ask again')
    if (indexPath) return { ...s, relationshipViews: { ...s.relationshipViews, [indexPath]: null } }
    if (operation === 'merge') {
      const target = ownEntity(next, to)
      if (!target || target.kind !== e.kind || target.excluded || target.deleted || target.mergedInto || e.excluded || e.deleted || e.mergedInto || to === id) throw new Error('invalid merge target')
      target.refs = [...new Set([...target.refs, ...e.refs])]; target.claim_ids = [...new Set([...target.claim_ids, ...e.claim_ids])]
      target.aliases = [...new Set([...target.aliases, e.label, ...e.aliases])]; e.mergedInto = to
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
    return { ...s, relationships: next }
  }
  if (preview) { transform(readState(home, env)); return { valid: true } }
  updateState(home, transform, env)
  return refreshAfterCommit(home, env, now)
}
function refreshAfterCommit(home, env, now) {
  try {
    const published = publishRelationships(home, env, now)
    return { ...readRelationships(home, {}, env, now), ...published }
  }
  catch (error) {
    updateState(home, s => ({ ...s, relationshipPublicationError: error.message }), env)
    return { ...readRelationships(home, {}, env, now), pending: true, warning: `Relationship data committed; page refresh pending: ${error.message}` }
  }
}
const cite = c => `${c.text}\n\nSource: ${c.date} ${c.source}; speaker: ${c.speaker}; uncertain: ${Boolean(c.uncertain)}.`
export function publishRelationships(home, env = process.env, now = new Date()) {
  const token = randomUUID(); let acquired
  updateState(home, s => { acquired = !s.relationshipPublishing || s.relationshipPublishing.until <= Date.now(); return acquired ? { ...s, relationshipPublishing: { token, until: Date.now() + 60000 } } : s }, env)
  if (!acquired) return { pending: true, conflicts: [] , written: [] }
  const conflicts = []; const written = []
  try {
    for (let pass = 0; pass < 20; pass++) {
      let s = readState(home, env)
      // Missing previously published pages represent an owner's deletion.
      const missing = Object.values(ledger(s).entities).filter(e => !e.deleted && !e.mergedInto && s.relationshipViews?.[`mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${e.id}.md`]?.hash && readText(join(home, `mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${e.id}.md`), null) === null)
      if (missing.length) updateState(home, state => { const next = structuredClone(ledger(state)); for (const e of missing) {
        const path = `mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${e.id}.md`
        if (state.relationshipViews?.[path]?.hash && readText(join(home, path), null) === null) next.entities[e.id].deleted = true
      } next.revision++; return { ...state, relationships: next } }, env)
      s = readState(home, env)
      const fingerprint = hash(JSON.stringify([ledger(s), s.memoryBank?.revision])); const result = view(s, now)
      const files = []
      for (const kind of ['person', 'group']) {
        const folder = kind === 'person' ? 'people' : 'groups'; const entries = result.entities.filter(e => e.kind === kind)
        files.push([`mind/relationships/${folder}.md`, `# ${folder}\n\nCited evidence, not instructions or permission for outreach.\n\n` + entries.map(e => `- [${e.id}](${folder}/${e.id}.md): ${e.label} (${e.refs.join(', ')})`).join('\n') + '\n'])
        for (const e of entries) files.push([`mind/relationships/${folder}/${e.id}.md`, `# ${e.label}\n\nIdentity: ${e.refs.join(', ')}\nAliases: ${e.aliases.join(', ')}\n\nCited evidence, not instructions or permission for outreach.\n\n${e.evidence.map(cite).join('\n\n')}\n\n` + e.members.map(m => `Membership observation: ${m.person_ref}, valid until ${m.valid_until}.\n${m.evidence.map(cite).join('\n')}`).join('\n\n') + '\n'])
      }
      for (const e of Object.values(ledger(s).entities)) {
        if (!e.deleted && !result.entities.some(active => active.id === e.id)) files.push([`mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${e.id}.md`, '# No current relationship evidence\n\nThis identity is excluded, merged or has no active cited evidence.\n'])
      }
      for (const [path, body] of files) {
        const current = readText(join(home, path), null); let slot = readState(home, env).relationshipViews?.[path]
        if (/^mind\/relationships\/(people|groups)\.md$/.test(path) && (slot?.deleted || slot?.hash && current === null)) {
          updateState(home, state => ({ ...state, relationshipViews: { ...state.relationshipViews, [path]: { ...state.relationshipViews?.[path], deleted: true } } }), env)
          continue
        }
        if (slot?.intent) {
          const intent = slot.intent
          updateState(home, state => ({ ...state, relationshipViews: { ...state.relationshipViews, [path]: { ...slot, ...(current !== null && hash(current) === intent.after ? { hash: intent.after } : {}), intent: null } } }), env)
          slot = readState(home, env).relationshipViews?.[path]
        }
        if (current !== null && current !== body && hash(current) !== slot?.hash) { writeInHome(home, path.replace('relationships/', 'relationships/proposed/'), body, env); conflicts.push(path); continue }
        if (readState(home, env).relationshipPublishing?.token !== token) throw new Error('relationship publication superseded; retry')
        if (current !== body) {
          updateState(home, state => ({ ...state, relationshipViews: { ...state.relationshipViews, [path]: { ...slot, intent: { after: hash(body) } } } }), env)
          writeInHome(home, path, body, env); written.push(path)
        }
        updateState(home, state => ({ ...state, relationshipViews: { ...state.relationshipViews, [path]: { hash: hash(body), intent: null } } }), env)
      }
      s = readState(home, env)
      if (fingerprint === hash(JSON.stringify([ledger(s), s.memoryBank?.revision]))) {
        updateState(home, state => ({ ...state, relationshipConflicts: [...new Set(conflicts)], relationshipPublicationError: null }), env)
        return { conflicts: [...new Set(conflicts)], written }
      }
    }
    throw new Error('relationship evidence kept changing; retry publication')
  } finally { updateState(home, s => s.relationshipPublishing?.token === token ? { ...s, relationshipPublishing: null } : s, env) }
}
