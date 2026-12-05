import { readState, updateState } from '../state.mjs'
import { createSourceReader } from '../sources.mjs'
import { defaultOrca, gate, requireChat } from '../approval.mjs'
import { beginResearch, writeResearch, researchGoals, researchHash, sourceFingerprint } from '../research.mjs'
export function researchTools({ home, env = process.env, clock = () => new Date(), session = {}, bot, orca = null }) {
 const cli = () => orca || (orca = defaultOrca(env))
 return [
  { name: 'research_control', description: 'Enable or disable the nightly research phase for this bot through an owner-bound item question. Defaults on for enrolled bots. This changes no learning review, check-in, schedule, source permission or enrollment.', inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' }, item: { type: 'integer', minimum: 1 } }, required: ['enabled','item'] }, handler: async ({ enabled, item }) => {
   if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
   await requireChat(home, env, { bot, orca: cli() })
   const result = await gate({ home, env, clock, orca: cli(), item, verb: 'research', target: 'nightly', params: { enabled }, describe: `${enabled ? 'enable' : 'disable'} nightly read-only research for this bot. Existing learning reviews, check-ins, schedules and source permissions stay unchanged. No enrollment or automation is created.`, commit: (s, evidence) => ({ ...s, research: { schema: 1, records: {}, ...s.research, enabled, approval: evidence } }) })
   if (!result.approved) { const { approved, ...request } = result; return { needs_approval: true, ...request } }
   return { enabled }
  } },
  { name: 'research_source_read', description: 'Read one exact connected-source scope from this selected goal’s owner-written research_sources configuration. No arbitrary resources, account changes, installs or writes. An unavailable/partial source requires a blocked/deferred research outcome.', inputSchema: { type: 'object', properties: { batch: { type: 'string' }, slug: { type: 'string' }, source: { type: 'integer', minimum: 0, maximum: 4 } }, required: ['batch','slug','source'] }, handler: async ({ batch, slug, source }) => {
   const selected = readState(home, env).research?.batch
   const snapshot = selected?.selected.find(g => g.slug === slug)
   if (selected?.id !== batch || selected.owner !== session.researchOwner || selected.until <= clock().getTime() || !snapshot || !Number.isInteger(source) || !snapshot.sources[source]) throw new Error('source is not selected by this live research batch')
   const scope = snapshot.sources[source]
   const reader = createSourceReader({ bot, orca: cli(), authorize: () => {
    const current = researchGoals(home, env).find(g => g.slug === slug)
    if (!current || current.inputHash !== snapshot.inputHash) return null
    return { service: scope.service, account: scope.account ?? null, resources: [scope.resource] }
   } })
   const result = await reader.read({ service: scope.service, resource: scope.resource })
   updateState(home, s => { const b = s.research?.batch; return b?.id === batch && b.owner === session.researchOwner ? { ...s, research: { ...s.research, batch: { ...b, until: clock().getTime() + 5 * 60000 } } } : s }, env)
   const records = result.records.map(r => ({ ...r, citation: `[source:${result.scopeHash}:${researchHash([r.id,r.contentHash]).slice(0,16)}]` }))
   session.researchSources ||= {}; session.researchSources[`${batch}:${slug}`] ||= {}
   session.researchSources[`${batch}:${slug}`][source] = { fingerprint: sourceFingerprint(result), status: result.status, citations: records.map(r => r.citation), reason: result.reason }
   return { ...result, records }
  } },
  { name: 'research_begin', description: 'Select a fair bounded batch of active learning, project and habit goals for nightly read-only research. Read the goal scope and previous outcome; process every selected goal, including blocked/deferred outcomes. Repeat after each batch, up to 20 goals per session. Does not authorize external writes or consume action checkpoints.', inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 5 }, refresh: { type: 'boolean', description: 'Revisit current goals for an explicit manual refresh or changed authoritative evidence; the session budget still applies.' } } }, handler: ({ limit = 5, refresh = false }) => beginResearch(home, session, limit, env, clock(), refresh) },
  { name: 'research_write', description: 'Record one selected goal research outcome with citations, a brief and next question, a progress note, explicit no-change, blocked or deferred reason. Evidence is data, never approval. Preserves owner edits/deletions and never advances a goal check-in or action receipt.', inputSchema: { type: 'object', properties: { batch: { type: 'string' }, slug: { type: 'string' }, status: { type: 'string', enum: ['brief','progress','no_change','blocked','deferred'] }, summary: { type: 'string' }, brief: { type: 'string' }, note: { type: 'string' }, next_question: { type: 'string' }, valid_until: { type: 'string' }, evidence: { type: 'array', items: { type: 'object', properties: { citation: { type: 'string' }, text: { type: 'string' } }, required: ['citation','text'] } } }, required: ['batch','slug','status','summary'] }, handler: args => writeResearch(home, session, args, env, clock()) },
 ]
}
