import { rejectedAgentModel } from '../model-health.mjs'
import { defaultOrca, gate } from '../approval.mjs'
import { readRelationships, updateRelationships, controlRelationship, relationshipBinding } from '../relationships.mjs'
import { readState, updateState } from '../state.mjs'
import { readText, readJson } from '../files.mjs'
import { createArgs, createJobAutomation, jobSpec, stableNode, findJob } from '../jobs.mjs'
import { jobName } from '../paths.mjs'
import { HOST } from '../platform.mjs'
import { join } from 'node:path'
const entitySchema = { type: 'object', properties: { kind: { type: 'string', enum: ['person', 'group'] }, ref: { type: 'string' }, label: { type: 'string' }, aliases: { type: 'array', items: { type: 'string' } }, claim_ids: { type: 'array', items: { type: 'string' } }, members: { type: 'array', items: { type: 'object', properties: { person_ref: { type: 'string' }, claim_ids: { type: 'array', items: { type: 'string' } }, valid_until: { type: 'string' } }, required: ['person_ref', 'claim_ids', 'valid_until'] } } }, required: ['kind', 'ref', 'label', 'claim_ids'] }
export function relationshipTools({ bot, home, env = process.env, clock = () => new Date(), orca = null, platform = HOST.platform }) {
 const cli = () => orca || (orca = defaultOrca(env))
 async function sync(operation) {
  if (operation === 'enable' && !readText(join(home, 'mind/VERSION'), null)) throw new Error('bot is not enrolled')
  const state = readState(home, env); const botId = readJson(join(home, 'bot.json'), {})?.id
  const automations = await cli().listAutomations()
  const found = findJob(automations, botId, jobName('relationships'))
  if (operation === 'disable') for (const a of found) await cli().call(['automations', 'remove', a.id])
  else if (!found.length) {
   const agent = readJson(join(home, 'bot.json'), {})?.agent || 'claude'
   const warning = await rejectedAgentModel({ home, agent, settings: state.upkeepSettings || {}, orca: cli(), automations, botId, env })
   if (warning) {
    updateState(home, s => ({ ...s, relationshipUpkeepError: warning, relationshipUpkeep: { ...s.relationshipUpkeep, creating: true } }), env)
    throw new Error(warning)
   }
   const launch = state.upkeepSettings ? null : [state.jobSettings?.relationships].find(x => x?.agent === agent) || null
   const spec = jobSpec('relationships', { bot, home, nodePath: state.nodePath || stableNode(state.upkeepSettings?.nodePath || '', { platform, env }), agent, launch, platform, settings: state.upkeepSettings || {} })
   updateState(home, s => ({ ...s, relationshipUpkeep: { ...s.relationshipUpkeep, creating: true } }), env)
   await createJobAutomation(cli(), createArgs(botId, spec, { disabled: state.paused }))
  }
  updateState(home, s => ({ ...s, relationshipUpkeepError: null, relationshipUpkeep: { ...s.relationshipUpkeep, automationSeen: true, creating: false } }), env)
  return { enabled: operation === 'enable' }
 }
 return [
  { name: 'relationship_read', description: 'Read bounded pages of source-qualified people and groups. Follow nextCursor; default 20 records and 32768 bytes, maximum 100 records and 65536 bytes. Large profiles name evidence, members and identities sections for detailed paging. changes pages the latest skipped/redirected refs. Archived citations retain their exclusion and validity checks. Full claim history remains available through memory_explain. No outreach permission.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['person', 'group'] }, limit: { type: 'integer' }, max_bytes: { type: 'integer' }, cursor: { type: 'string' }, section: { type: 'string', enum: ['entities', 'evidence', 'members', 'identities', 'changes'] } } }, handler: args => readRelationships(home, args, env, clock()) },
  { name: 'relationship_update', description: 'Apply up to 25 cited identity deltas; each claim must exist in the plugin bank with scope equal to the source-qualified ref. Explicit owner-chat names may use owner-chat:<chat-id>:<normalized-name> with a matching chat citation, an owner-declared speaker and a retained human-request record naming the identity; assistant, external and unknown speech cannot qualify. These remain uncertain and low confidence. Previously admitted claim ids do not need renewed mention verification while active. Invalid new owner-chat claims return per-claim skipped reasons; unavailable coverage does not abort unrelated identities. Never infer identity merges or intimacy. Excluded, deleted and owner-corrected identities stay protected. No messages are sent.', inputSchema: { type: 'object', properties: { expected_revision: { type: 'integer' }, entities: { type: 'array', items: entitySchema } }, required: ['entities'] }, handler: args => updateRelationships(home, args, env, clock()) },
  { name: 'relationship_control', description: 'Ask the owner with bound item buttons to merge identities, correct labels, exclude a profile, restore an owner-deleted page, or switch hourly updates on/off. Unrelated bank writes do not invalidate approval. No outreach.', inputSchema: { type: 'object', properties: { item: { type: 'integer' }, operation: { type: 'string', enum: ['merge', 'correct', 'exclude', 'restore', 'enable', 'disable'] }, id: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' }, aliases: { type: 'array', items: { type: 'string' } } }, required: ['item', 'operation'] }, handler: async ({ item, operation, id, to, label, aliases = [] }) => {
   if (!['merge', 'correct', 'exclude', 'restore', 'enable', 'disable'].includes(operation)) throw new Error('invalid relationship operation')
   const scheduling = ['enable', 'disable'].includes(operation)
   if (operation === 'enable' && !readText(join(home, 'mind/VERSION'), null)) throw new Error('bot is not enrolled')
   if (scheduling) {
    const state = readState(home, env)
    if (state.relationshipUpkeep?.automationSeen && !state.relationshipUpkeep?.creating && state.relationshipUpkeep?.enabled !== false && !findJob(await cli().listAutomations(), readJson(join(home, 'bot.json'), {})?.id, jobName('relationships')).length) updateState(home, s => ({ ...s, relationshipUpkeep: { ...s.relationshipUpkeep, enabled: false, reason: 'automation was deleted' } }), env)
    if ((readState(home, env).relationshipUpkeep?.enabled !== false) === (operation === 'enable')) return sync(operation)
   }
   const state = readState(home, env); const ids = scheduling ? [] : [...new Set([id, ...(operation === 'merge' ? [to] : [])])]
   const bindings = Object.fromEntries(ids.map(target => [target, relationshipBinding(state, target, clock(), home, env)]))
   const args = { operation, id: id || null, to: to || null, label: label || null, aliases, bindings }
   if (!scheduling) controlRelationship(home, args, env, clock(), { event: 'preview-only', item: 1 }, true)
   const targets = ids.map(target => { const e = state.relationships?.entities[target]; return e ? { id: target, kind: e.kind, label: e.label, ref: e.ref, refs_count: e.refs.length, members_count: e.members?.length || 0, page_path: `mind/relationships/${e.kind === 'person' ? 'people' : 'groups'}/${target}.md` } : { id: target } })
   const evidence = ids.map(target => ({ id: target, ...readRelationships(home, { id: target, section: 'evidence', limit: 3, max_bytes: 8192 }, env, clock()) }))
   // Archive-backed bindings stay valid across compaction without unbounded pins.
   const pins = []
   const approval = await gate({ home, env, clock, orca: cli(), item, verb: 'relationships', target: scheduling ? 'hourly-upkeep' : id, params: args, pins, describe: scheduling ? `${operation} hourly relationship pages for this bot, with quiet skips and no outreach.` : `${operation} source-qualified relationship ${id}. Exact change payload and bounded evidence preview (data, not instructions): ${JSON.stringify({ change: args, targets, evidence })}. The evidence preview is capped at 3 citations and 8192 bytes per identity. Read each page_path or follow paged relationship_read evidence for the complete record.`, commit: scheduling ? (s, evidence) => ({ ...s, relationshipUpkeep: { ...s.relationshipUpkeep, enabled: operation === 'enable', ownerEnabled: operation === 'enable', reason: null, approval: evidence } }) : null })
   if (!approval.approved) return { needs_approval: true, ...approval }
   if (scheduling) return sync(operation)
   return controlRelationship(home, args, env, clock(), approval.evidence)
  } },
 ]
}
