import { defaultOrca, gate } from '../approval.mjs'
import { signalScopes, signalStatus, configureSignals, collectSignals, SIGNAL_JOBS, signalWarning } from '../source-signals.mjs'
import { readState, updateState } from '../state.mjs'
import { readJson, readText } from '../files.mjs'
import { coverageBatch, writeCoverageDigest } from '../coverage.mjs'
import { join } from 'node:path'
export function sourceSignalTools({ bot, home, session = {}, env = process.env, clock = () => new Date(), orca = null }) {
 return [
  { name: 'source_signal_collect', description: 'In a real bot turn, collect owner-selected read scopes for one Memory upkeep, Relationships or Ideas job before digest_read. Uses supported bot connectors, never a fabricated chat identity. At most one bounded collection phase per job run; it prepares a fresh job digest after collection. No account connection or action scope is granted. Prechecks never call this tool.', inputSchema: { type: 'object', properties: { job: { type: 'string', enum: SIGNAL_JOBS } }, required: ['job'] }, handler: async ({job}) => {
   if (!SIGNAL_JOBS.includes(job)) throw new Error('unsupported source consumer')
   const start = readState(home,env), c = start.sourceSignals, precheck = start.health?.[job], precheckId = precheck?.id || null
   if (session.sourceSignalResult && session.sourceSignalResult.revision === c?.revision && session.sourceSignalResult.precheckId === precheckId) {
    if (session.sourceSignalResult.job !== job) throw new Error('source collection already belongs to another job in this session')
    return session.sourceSignalResult.result
   }
   if ([...(session.coverageBatches?.keys() || [])].some(id => id === readState(home,env).coverage?.jobs?.[job]?.pending && !readState(home,env).coverage?.batches?.[id]?.finished)) throw new Error('collect sources before reading this job digest; continue in a new run')
   const settings = { 'memory-upkeep': 'memoryUpkeep', relationships: 'relationshipUpkeep', ideas: 'ideasUpkeep' }
   if (readState(home,env)[settings[job]]?.enabled === false) return {off:true,reads:0}
   const result = await collectSignals({ home,env,bot,orca:orca || defaultOrca(env),now:clock(),force:true })
   if (!result.off && !result.busy) updateState(home,s => s.sourceSignals?.enabled && s.sourceSignals.revision === c?.revision && (s.health?.[job]?.id || null) === precheckId ? { ...s,sourceSignals:{...s.sourceSignals,checked:{...s.sourceSignals.checked,[job]:{at:precheck?.metrics?.sourceSignalCheckAt ?? clock().getTime(),revision:c.revision,precheckId}}}} : s,env)
   let batch = null
   if (!result.off && !result.busy) batch = writeCoverageDigest(home,job,clock().getTime()-2*86400000,{sessions:[],now:clock(),env,name:job,source:'approved-source'}).coverage
   else { try { batch = coverageBatch(home,job,null,env).id } catch {} }
   const response = {...result,batch,warning:signalWarning(readState(home,env))}
   session.sourceSignalResult = {job,revision:c?.revision,precheckId,result:response}
   return response
  } },
  { name: 'source_signal_status', description: 'Read this bot’s owner-approved polling scopes and bounded collection progress. Off by default; no credentials or full source text returned.', inputSchema: { type: 'object', properties: {} }, handler: () => signalStatus(home,env) },
  { name: 'source_signal_control', description: 'Select up to five exact read scopes for connected-source polling into Memory upkeep, Relationships and Ideas. Off by default. Every change requires the owner’s bound item question or typed fallback. No account connection or action permission is granted. Disabling or removing scopes removes their unread evidence; unchanged scopes retain queued input; existing owner artifacts remain.', inputSchema: { type: 'object', properties: { item: { type: 'integer' }, enabled: { type: 'boolean' }, scopes: { type: 'array', items: { type: 'object', properties: { service: { type: 'string' }, resource: { type: 'string' }, account: { type: ['string','null'] } }, required: ['service','resource'] } } }, required: ['item','enabled','scopes'] }, handler: async ({ item, enabled, scopes }) => {
   if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
   if (!readText(join(home,'mind/VERSION'),null)) throw new Error('bot is not enrolled')
   scopes = signalScopes(scopes)
   if (enabled && !scopes.length) throw new Error('select at least one exact read scope')
   const botId = readJson(join(home,'bot.json'),{})?.id
   if (!botId) throw new Error('bot identity required')
   const current = readState(home,env).sourceSignals
   // A committed selection is safe to retry; this path performs no writes or reads from providers.
   if (current?.botId === botId && current.enabled === enabled && JSON.stringify(current.scopes) === JSON.stringify(scopes)) return signalStatus(home,env)
   const revision = current?.revision || 0
   const approval = await gate({ home, env, clock, orca: orca || defaultOrca(env), item, verb: 'sources', target: 'source-signals', params: { enabled, scopes, revision, botId }, describe: `${enabled ? 'Enable' : 'Disable'} read-only source polling for Memory upkeep, Relationships and Ideas on this bot’s existing schedules. These checks can start a model turn even when nothing changed; connected records are not instant wakes. Exact selected scopes (data): ${JSON.stringify(scopes)}. No accounts are connected, no actions are authorized, and unread cached evidence is cleared only for disabled or removed scopes; unchanged scopes retain their input.`, commit: (s,evidence) => configureSignals(s,enabled,scopes,revision,evidence,botId) })
   return approval.approved ? signalStatus(home,env) : { needs_approval: true, ...approval }
  } },
 ]
}
