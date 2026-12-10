import { isLiveRun } from '../run-status.mjs'
import { validationError } from '../validation.mjs'
import { defaultOrca, gate } from '../approval.mjs'
import { signalScopes, signalStatus, configureSignals, collectSignals, SIGNAL_JOBS, signalWarning } from '../source-signals.mjs'
import { readState, updateState } from '../state.mjs'
import { readJson, readText } from '../files.mjs'
import { writeCoverageDigest } from '../coverage.mjs'
import { join } from 'node:path'
import { runPrecheck } from '../precheck.mjs'
async function jobInvocation(cli,env,home,job,precheck) {
 const sessionId=env.ORCA_AGENT_SESSION_ID
 if (!sessionId) return {gap:'Connected-source collection skipped: ORCA_AGENT_SESSION_ID is missing from the MCP process. Restart or reconcile the bot MCP launch with the session environment inherited; collection will retry next run.'}
 const botId=readJson(join(home,'bot.json'),{})?.id
 try {
  const automation=(await cli.listAutomations()).find(a=>a.bot?.botId===botId && a.name===`orca-goals: ${job}`)
  if (!automation) return {gap:'Connected-source collection skipped: matching automation is missing or renamed. Press Apply settings in the Background mind panel to restore the job, then retry.'}
  const runs=await cli.automationRuns(automation.id)
  if (!Array.isArray(runs) || !runs.length) return {gap:'Connected-source collection skipped: Orca run history is unavailable or empty. Restore automation run-history access and retry on the next run.'}
  return runs.find(r=>{
   let id
   try { id=JSON.parse(r.precheckResult?.stdout?.trim().split('\n').at(-1)).precheck?.id } catch {}
   return typeof r.id==='string' && r.chatSessionId===sessionId && r.automationId===automation.id && isLiveRun(r) && (r.trigger==='manual' || precheck?.id && id===precheck.id)
  }) || null
 } catch { return {gap:'Connected-source collection skipped: Orca run history could not be read. Restore automation list/run-history access and retry on the next run.'} }
}
export function sourceSignalTools({ bot, home, session = {}, env = process.env, clock = () => new Date(), orca = null }) {
 return [
  { name: 'source_signal_collect', description: 'In a real bot turn, collect owner-selected read scopes for one Memory upkeep, Relationships or Ideas job before digest_read. Uses supported bot connectors, never a fabricated chat identity. At most one bounded collection phase per job run; it prepares a fresh job digest after collection. No account connection or action scope is granted. Prechecks never call this tool. Missing caller identity or unavailable run history skips only app collection with a recovery warning; continue local work and report the gap.', inputSchema: { type: 'object', properties: { job: { type: 'string', enum: SIGNAL_JOBS } }, required: ['job'] }, handler: async ({job}) => {
   if (!SIGNAL_JOBS.includes(job)) throw validationError('unsupported source consumer')
   const contractId = session.reportContracts?.get(job)
   let start = readState(home,env), c = start.sourceSignals, precheck = start.healthRuns?.[contractId] || start.health?.[job], precheckId = precheck?.id || null
   if (session.sourceSignalResult && session.sourceSignalResult.revision === c?.revision && session.sourceSignalResult.precheckId === precheckId) {
    if (session.sourceSignalResult.job !== job) throw new Error('source collection already belongs to another job in this session')
    return session.sourceSignalResult.result
   }
   if ([...(session.coverageBatches?.keys() || [])].some(id => id === readState(home,env).coverage?.jobs?.[job]?.pending && !readState(home,env).coverage?.batches?.[id]?.finished)) throw new Error('collect sources before reading this job digest; continue in a new run')
   const settings = { 'memory-upkeep': 'memoryUpkeep', relationships: 'relationshipUpkeep', ideas: 'ideasUpkeep' }
   if (readState(home,env)[settings[job]]?.enabled === false) return {off:true,reads:0}
   const cli=orca || defaultOrca(env)
   const due = precheck?.status === 'awaiting_report' && precheck.metrics?.sourceSignalDue
   const skipDiscovery = c?.enabled && !due && !env.ORCA_AGENT_SESSION_ID
   const invocation = skipDiscovery ? {gap: signalWarning(start) || 'Connected-source collection is not due; local input remains available.'} : c?.enabled ? await jobInvocation(cli,env,home,job,precheck) : null
   if (invocation?.gap) {
    updateState(home,s=>{
     if (!s.sourceSignals?.enabled || s.sourceSignals.revision !== c.revision) return s
     const facts = contractId ? s.healthRuns?.[contractId] : s.health?.[job]
     if (facts?.status !== 'awaiting_report' || !facts.metrics?.sourceSignalDue || facts.id !== precheckId) return s
     const deferred={precheckId,revision:c.revision,at:clock().getTime(),reason:invocation.gap}
     if (contractId && s.healthRuns?.[contractId] && s.health?.[job]?.id !== contractId) return {...s,healthRuns:{...s.healthRuns,[contractId]:{...s.healthRuns[contractId],sourceSignalDeferred:deferred}}}
     return (s.health?.[job]?.id || null)===precheckId ? {...s,sourceSignals:{...s.sourceSignals,deferred:{...s.sourceSignals.deferred,[job]:deferred}}}:s
    },env)
    const batch=writeCoverageDigest(home,job,clock().getTime()-2*86400000,{sessions:[],now:clock(),env,name:job,detached:true,source:'local-only; connected collection skipped'}).coverage
    const response={skipped:true,reads:0,batch,warning:invocation.gap}
    session.sourceSignalResult={job,revision:c.revision,precheckId,result:response}
    return response
   }
   if (invocation?.trigger==='manual' && session.sourceSignalManualRun!==invocation.id) {
    // Orca's own Run now bypasses prechecks. Never borrow a scheduled snapshot.
    const fresh=await runPrecheck({bot,job,home,orca:cli,env,now:clock(),force:true})
    if (!fresh.run) throw new Error(`manual source precheck did not run: ${fresh.reason}`)
    start=readState(home,env); c=start.sourceSignals; precheck=start.health?.[job]; precheckId=precheck?.id || null
    session.sourceSignalManualRun=invocation.id
   }
   if (c?.enabled && precheck?.status==='awaiting_report' && precheck.metrics?.sourceSignalDue && !invocation) throw new Error('source polling completion requires this job’s matching live automation session and precheck; retry when run history is available')
   const result = await collectSignals({ home,env,bot,orca:cli,now:clock(),force:true })
   if (!result.off && !result.busy && invocation && (invocation.trigger!=='manual' || precheck?.metrics?.force===true)) updateState(home,s => {
    if (!s.sourceSignals?.enabled || s.sourceSignals.revision !== c?.revision) return s
    const checked = {at:precheck?.metrics?.sourceSignalCheckAt ?? clock().getTime(),revision:c.revision,precheckId}
    if (contractId && s.healthRuns?.[contractId] && s.health?.[job]?.id !== contractId) return {...s,healthRuns:{...s.healthRuns,[contractId]:{...s.healthRuns[contractId],sourceSignalChecked:checked,sourceSignalDeferred:null}}}
    return (s.health?.[job]?.id || null) === precheckId ? {...s,sourceSignals:{...s.sourceSignals,deferred:{...s.sourceSignals.deferred,[job]:null},checked:{...s.sourceSignals.checked,[job]:checked}}} : s
   },env)
   let batch = null
   if (!result.off && !result.busy) batch = writeCoverageDigest(home,job,clock().getTime()-2*86400000,{sessions:[],now:clock(),env,name:job,detached:true,source:'approved-source'}).coverage
   else batch = writeCoverageDigest(home,job,clock().getTime()-2*86400000,{sessions:[],now:clock(),env,name:job,detached:true,source:'local-only; connected collection unavailable'}).coverage
   const response = {...result,batch,warning:signalWarning(readState(home,env))}
   session.sourceSignalResult = {job,revision:c?.revision,precheckId,result:response}
   return response
  } },
  { name: 'source_signal_status', description: 'Read this bot’s owner-approved polling scopes and bounded collection progress. Off by default; no credentials or full source text returned.', inputSchema: { type: 'object', properties: {} }, handler: () => signalStatus(home,env) },
  { name: 'source_signal_control', description: 'Select up to five exact read scopes for connected-source polling into Memory upkeep, Relationships and Ideas. Off by default. Every change requires the owner’s bound item question or typed fallback. No account connection or action permission is granted. Disabling or removing scopes removes their unread evidence; unchanged scopes retain queued input; existing owner artifacts remain.', inputSchema: { type: 'object', properties: { item: { type: 'integer' }, enabled: { type: 'boolean' }, scopes: { type: 'array', items: { type: 'object', properties: { service: { type: 'string' }, resource: { type: 'string' }, account: { type: ['string','null'] } }, required: ['service','resource'] } } }, required: ['item','enabled','scopes'] }, handler: async ({ item, enabled, scopes }) => {
   if (typeof enabled !== 'boolean') throw validationError('enabled must be boolean')
   if (!readText(join(home,'mind/VERSION'),null)) throw new Error('bot is not enrolled')
   scopes = signalScopes(scopes)
   if (enabled && !scopes.length) throw new Error('select at least one exact read scope')
   const botId = readJson(join(home,'bot.json'),{})?.id
   if (!botId) throw new Error('bot identity required')
   const current = readState(home,env).sourceSignals
   if (!current && !enabled && !scopes.length) return signalStatus(home,env)
   // A committed selection is safe to retry; this path performs no writes or reads from providers.
   if (current?.botId === botId && current.enabled === enabled && JSON.stringify(current.scopes) === JSON.stringify(scopes)) return signalStatus(home,env)
   const revision = current?.revision || 0
   const approval = await gate({ home, env, clock, orca: orca || defaultOrca(env), item, verb: 'sources', target: 'source-signals', params: { enabled, scopes, revision, botId }, describe: `${enabled ? 'Enable' : 'Disable'} read-only source polling for Memory upkeep, Relationships and Ideas on this bot’s existing schedules. These checks can start a model turn even when nothing changed; connected records are not instant wakes. Exact selected scopes (data): ${JSON.stringify(scopes)}. No accounts are connected, no actions are authorized, and unread cached evidence is cleared only for disabled or removed scopes; unchanged scopes retain their input.`, commit: (s,evidence) => configureSignals(s,enabled,scopes,revision,evidence,botId) })
   return approval.approved ? signalStatus(home,env) : { needs_approval: true, ...approval }
  } },
 ]
}
