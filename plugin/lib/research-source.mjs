import { readState, updateState } from './state.mjs'
import { createSourceReader } from './sources.mjs'
import { researchGoals, researchHash, sourceFingerprint } from './research.mjs'

// Continuations are bound to the selected goal, source, batch and MCP session.
// They attest a bounded collection of observations, not an atomic provider snapshot.
export async function readResearchSource({ home, env, session, bot, orca, clock }, { batch, slug, source, next = false }) {
  if (typeof next !== 'boolean') throw new Error('next must be boolean')
  const selected = readState(home, env).research?.batch
  const snapshot = selected?.selected.find(g => g.slug === slug)
  if (selected?.id !== batch || selected.owner !== session.researchOwner || selected.until <= clock().getTime() || !snapshot || !Number.isInteger(source) || !snapshot.sources[source]) throw new Error('source is not selected by this live research batch')
  const key = `${batch}:${slug}`
  session.researchSources ||= {}; session.researchSources[key] ||= {}
  const prior = next ? session.researchSources[key][source] : null
  if (next && prior?.nextCursor == null) throw new Error('no continuation in this session; read the selected source from the beginning')
  session.researchSourceBudget ||= { calls: 0, characters: 0, records: 0 }
  const budget = session.researchSourceBudget
  if (budget.calls >= 32 || budget.characters >= 256000 || budget.records >= 1000) throw new Error('source session budget exhausted; report blocked/deferred and use a narrower scope or retry next run')
  session.researchSourceBusy ||= new Set()
  const busyKey = `${key}:${source}`
  if (session.researchSourceBusy.has(busyKey)) throw new Error('source read already in progress')
  session.researchSourceBusy.add(busyKey)
  budget.calls++
  const allowance = { characters: Math.min(64000, 256000 - budget.characters), records: Math.min(100, 1000 - budget.records) }
  budget.characters += allowance.characters; budget.records += allowance.records
  let reserved = true
  const settle = result => {
    budget.characters += (result?.characters || 0) - allowance.characters
    budget.records += (result?.records.length || 0) - allowance.records
    reserved = false
  }
  try {
    const scope = snapshot.sources[source]
    const reader = createSourceReader({ bot, orca, maxCharacters: allowance.characters, maxRecords: allowance.records, authorize: () => {
      const current = researchGoals(home, env).find(g => g.slug === slug)
      if (!current || current.inputHash !== snapshot.inputHash) return null
      return { service: scope.service, account: scope.account ?? null, resources: [scope.resource] }
    } })
    const result = await reader.read({ service: scope.service, resource: scope.resource, ...(next ? { cursor: prior.nextCursor } : {}) })
    settle(result)
    updateState(home, s => { const b = s.research?.batch; return b?.id === batch && b.owner === session.researchOwner ? { ...s, research: { ...s.research, batch: { ...b, until: clock().getTime() + 5 * 60000 } } } : s }, env)
    const records = result.records.map(r => ({ ...r, citation: `[source:${result.scopeHash}:${researchHash([r.id,r.contentHash]).slice(0,16)}]` }))
    const denied = ['scope_denied', 'forbidden', 'not_connected', 'signed_out', 'consent_required', 'connection_unavailable'].includes(result.reason) || prior && prior.scopeHash !== result.scopeHash
    const observations = new Map(denied ? [] : prior?.observations || [])
    let changed = Boolean(prior?.changed)
    for (const record of records) {
      const identity = record.range ? `${record.id}:${researchHash(record.range)}` : record.id
      if (observations.has(identity) && observations.get(identity) !== record.contentHash) changed = true
      observations.set(identity, record.contentHash)
    }
    const omitted = (prior?.omitted || 0) + (result.omitted?.length || 0)
    const end = result.status === 'complete' || result.reason === 'resumed remainder only'
    const complete = end && !denied && !changed && !omitted
    const status = complete ? 'complete' : denied ? 'unavailable' : result.status === 'complete' ? 'partial' : result.status
    const reason = denied ? result.reason || 'source scope changed' : changed ? 'source changed during collection; restart the selected read' : omitted ? 'collection omitted source records' : complete ? null : result.reason
    const citations = denied ? [] : [...new Set([...(prior?.citations || []), ...records.map(r => r.citation)])]
    const nextCursor = denied || changed ? null : result.nextCursor ?? null
    session.researchSources[key][source] = { status, reason, scopeHash: result.scopeHash, observations: [...observations], omitted, changed, nextCursor, citations, fingerprint: sourceFingerprint({ status, reason, records: [...observations].map(([id, contentHash]) => ({ id, contentHash })) }) }
    return { ...result, status, reason, records, total_records: observations.size, nextCursor, can_continue: nextCursor !== null && budget.calls < 32 && budget.characters < 256000 && budget.records < 1000, collection: 'Selected-source observations collected in this batch/session; provider content may change between reads.' }
  } finally { if (reserved) settle(null); session.researchSourceBusy.delete(busyKey) }
}
