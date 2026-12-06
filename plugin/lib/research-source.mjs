import { readState, updateState } from './state.mjs'
import { createSourceReader } from './sources.mjs'
import { researchGoals, researchHash, normalizeResearchSource } from './research.mjs'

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
  // Do not shrink the normal per-record ceiling to the session's last scraps.
  // Keep the unconsumed position; a new session restarts this selected source.
  if (256000 - budget.characters < 64000) {
    const result = { status: 'partial', reason: 'session budget; continue next session', records: [], characters: 0, omitted: [], scopeHash: prior?.scopeHash ?? null, nextCursor: prior?.nextCursor ?? 0 }
    const normalized = normalizeResearchSource(result, prior)
    session.researchSources[key][source] = normalized
    return { ...result, total_records: normalized.observations.length, can_continue: false }
  }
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
    updateState(home, s => { const b = s.research?.batch; return b?.id === batch && b.owner === session.researchOwner ? { ...s, research: { ...s.research, batch: { ...b, until: clock().getTime() + 30 * 60000 } } } : s }, env)
    const records = result.records.map(r => ({ ...r, citation: `[source:${result.scopeHash}:${researchHash([r.id,r.contentHash]).slice(0,16)}]` }))
    const normalized = normalizeResearchSource({ ...result, records }, prior)
    session.researchSources[key][source] = normalized
    const { status, reason, nextCursor } = normalized
    return { ...result, status, reason, records, total_records: normalized.observations.length, nextCursor, can_continue: nextCursor !== null && budget.calls < 32 && budget.characters < 256000 && budget.records < 1000, collection: 'Selected-source observations collected in this batch/session; provider content may change between reads.' }
  } finally { if (reserved) settle(null); session.researchSourceBusy.delete(busyKey) }
}
