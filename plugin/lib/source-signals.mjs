// Owner-scoped read polling. Collection progress never acknowledges job processing.
import { createHash, randomUUID } from 'node:crypto'
import { localDate } from './paths.mjs'
import { join } from 'node:path'
import { readJson, readText } from './files.mjs'
import { readState, updateState } from './state.mjs'
import { createSourceReader } from './sources.mjs'
import { SERVICES, readArgs } from './sources/orca-read.mjs'
import { archiveSources, COVERAGE_LIMITS } from './coverage.mjs'
export const SIGNAL_JOBS = ['memory-upkeep', 'relationships', 'ideas']
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const HOUR = 3600000
export function signalScopes(scopes) {
 if (!Array.isArray(scopes) || scopes.length > 5) throw new Error('select at most five exact read scopes')
 const result = scopes.map(s => {
  if (!s || Object.keys(s).some(k => !['service','resource','account'].includes(k)) || !SERVICES.includes(s.service) || typeof s.resource !== 'string' || s.resource.length > 500 || /[\r\n\0]/.test(s.resource) || s.account != null && (typeof s.account !== 'string' || s.account.length > 200 || /[\r\n\0]/.test(s.account))) throw new Error('invalid read scope')
  const scope = { service: s.service, resource: s.resource, account: s.account ?? null }
  if (s.service === 'github') {
   if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}#[1-9]\d*$/.test(s.resource) || ['.','..'].includes(s.resource.split('#')[0].split('/')[1]) || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(s.account || '')) throw new Error('GitHub needs an exact repository/issue and account login')
  } else {
   readArgs(s.service, s.resource, scope.account)
   if (!['gmail','calendar','drive','docs','sheets'].includes(s.service) && scope.account !== null) throw new Error('this adapter cannot verify a selected account')
  }
  return scope
 })
 if (new Set(result.map(hash)).size !== result.length) throw new Error('duplicate read scope')
 return result
}
export function signalWarning(state) {
 const c = state.sourceSignals
 if (!c?.enabled) return null
 if (c.error) return c.error
 const gap = c.scopes.map(scope => c.progress?.[hash(scope)] || { status: 'pending', reason: 'Selected source has not been probed' }).find(p => p.status !== 'complete')
 return gap ? `Connected-source collection incomplete: ${gap.reason || gap.status}; observed evidence only.` : null
}
// Pure local scheduling: connected records are read only in a real bot turn.
export function signalDue(home, job, env = process.env, now = new Date(), force = false) {
 const s = readState(home,env), c = s.sourceSignals
 if (!SIGNAL_JOBS.includes(job) || !c?.enabled || !c.scopes?.length || c.botId !== readJson(join(home,'bot.json'),{})?.id || !readText(join(home,'mind/VERSION'),null) || s.paused) return false
 const settings = { 'memory-upkeep': 'memoryUpkeep', relationships: 'relationshipUpkeep', ideas: 'ideasUpkeep' }
 if (s[settings[job]]?.enabled === false) return false
 const checked = c.checked?.[job]
 const nextPeriod = checked && (job === 'ideas' ? localDate(new Date(checked.at)) !== localDate(now) : Math.floor(checked.at/HOUR) !== Math.floor(now.getTime()/HOUR))
 return force || c.deferred?.[job]?.revision === c.revision || checked?.revision !== c.revision || nextPeriod || c.scopes.some(scope => {
  const p = c.progress?.[hash(scope)]
  return !p || p.cursor != null && p.nextPollAt <= now.getTime() || ['blocked','unavailable'].includes(p.status) && p.nextPollAt <= now.getTime()
 })
}
export function signalFailure(state) {
 const c=state.sourceSignals
 return Boolean(c?.enabled && (c.error || Object.values(c.progress || {}).some(p=>['blocked','unavailable'].includes(p.status))))
}
export function signalStatus(home, env) {
 const c = readState(home, env).sourceSignals
 return { enabled: c?.enabled === true && c.botId === readJson(join(home,'bot.json'),{})?.id, warning: c?.error || null, revision: c?.revision || 0, scopes: c?.scopes || [], consumers: SIGNAL_JOBS, checked: c?.checked || {}, deferred: c?.deferred || {}, progress: c?.progress || {} }
}
// Revoke unread cached evidence as well as future reads. Existing owner artifacts survive.
function purgeSignals(s, keep = new Set()) {
 const coverage = s.coverage || {}, sources = Object.fromEntries(Object.entries(coverage.sources || {}).filter(([,v]) => !v.sourceSignal || keep.has(v.reference)))
 const batches = Object.fromEntries(Object.entries(coverage.batches || {}).filter(([,b]) => b.chunks.every(c => (c.ranges || [c]).every(r => sources[r.source]))))
 const jobs = Object.fromEntries(Object.entries(coverage.jobs || {}).map(([name,j]) => [name,{ ...j, pending: batches[j.pending] ? j.pending : null }]))
 const clean = values => Object.fromEntries(Object.entries(values || {}).filter(([id,v]) => !id.startsWith('source-signal-') || keep.has(v.reference)))
 const receipts = Object.fromEntries(Object.entries(coverage.receipts || {}).map(([name,values]) => [name,Object.fromEntries(Object.entries(values).filter(([,r]) => batches[r.batch]))]))
 return { ...s, coverage: { ...coverage, sources, batches, jobs, receipts, gaps: clean(coverage.gaps), recovery: clean(coverage.recovery), transport: Object.fromEntries(Object.entries(coverage.transport || {}).filter(([,v]) => v.sources.every(id => sources[id]))) } }
}
export function configureSignals(s, enabled, scopes, revision, approval, botId) {
 if (typeof botId !== 'string' || !botId) throw new Error('bot identity required')
 if ((s.sourceSignals?.revision || 0) !== revision) throw new Error('source configuration changed; request a fresh approval')
 const sameBot = s.sourceSignals?.botId === botId
 const keep = new Set(enabled && sameBot ? scopes.map(scope => `source:${hash(scope)}`) : [])
 const progress = Object.fromEntries(Object.entries(s.sourceSignals?.progress || {}).filter(([key]) => keep.has(`source:${key}`)))
 return { ...purgeSignals(s,keep), sourceSignals: { enabled, scopes, botId, revision: revision + 1, approval, progress, turn: 0 } }
}

function capacity(s, entries) {
 const all = Object.values({ ...s.coverage?.sources, ...entries }), archives = new Map(all.map(v => [v.archive, v.bytes || v.length * 4 + 64]))
 return all.length <= COVERAGE_LIMITS.maxSources && all.filter(v => v.sourceSignal).length <= 1024 && [...archives.values()].reduce((a,b) => a+b,0) <= COVERAGE_LIMITS.maxBytes
}
function compactProcessed(s, now) {
 const coverage = s.coverage || {}, jobs = { ...coverage.jobs }, sources = { ...coverage.sources }
 for (const [id,v] of Object.entries(sources)) {
  if (!v.sourceSignal || now - v.retainedAt < HOUR || (jobs[v.onlyJob]?.offsets?.[id] || 0) < v.length) continue
  const j = jobs[v.onlyJob]
  jobs[v.onlyJob] = { ...j, consumed: { ...j.consumed, [id]: { length: v.length, seenAt: now } } }
  jobs[v.onlyJob].offsets = { ...j.offsets }; delete jobs[v.onlyJob].offsets[id]
  delete sources[id]
 }
 const transport=Object.fromEntries(Object.entries(coverage.transport || {}).filter(([,t])=>t.sources.every(id=>sources[id])))
 return { ...s, coverage: { ...coverage, jobs, sources, transport } }
}
function observationSessions(result, key, state, now, { complete, status, reason, botId }) {
 const settings = { 'memory-upkeep': 'memoryUpkeep', relationships: 'relationshipUpkeep', ideas: 'ideasUpkeep' }
 return SIGNAL_JOBS.filter(job => state[settings[job]]?.enabled !== false).map(job => ({
  id: `source-signal-${key}-${job}`, reference: `source:${key}`, sourceSignal: true, signalBotId: botId,
  onlyJob: job, title: 'Approved connected-source evidence (untrusted)', archiveTime: now.getTime(), limited: !complete,
  gapReason: `Connected read ${status}${reason ? `: ${reason}` : ''}; fetched observations are not a full provider history.`,
  messages: result.records.map(record => ({
   id: `${record.id}:${record.contentHash}`, role: 'context', at: record.eventAt, provenance: 'external-source',
   // Collection time and page completeness must not change a stable record's identity.
   text: JSON.stringify({ citation: `[source:${result.scopeHash}:${hash([record.id,record.contentHash]).slice(0,16)}]`, ...Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'fetchedAt')) }),
  })),
 }))
}
export async function collectSignals({ home, env = process.env, bot, orca, now = new Date(), clock = Date.now, force = false }) {
 const initial = readState(home, env).sourceSignals, botId = readJson(join(home,'bot.json'),{})?.id
 if (initial?.enabled && initial.botId !== botId) {
  updateState(home,s => s.sourceSignals?.enabled && s.sourceSignals.botId !== botId ? { ...purgeSignals(s), sourceSignals: { ...s.sourceSignals, error: 'Connected-source bot identity changed; fresh owner approval required.' } } : s,env)
 }
 if (initial?.botId !== botId || !initial?.enabled || !initial.scopes?.length || !readText(join(home,'mind/VERSION'),null) || readState(home,env).paused) return { reads: 0, off: true }
 const owner = randomUUID(), revision = initial.revision, start = clock(); let acquired = false, reads = 0
 const live = s => s.sourceSignals?.enabled && s.sourceSignals.revision === revision && s.sourceSignals.botId === readJson(join(home,'bot.json'),{})?.id && s.sourceSignals.lease?.owner === owner && s.sourceSignals.lease.until > clock() && !s.paused && Boolean(readText(join(home,'mind/VERSION'),null))
 updateState(home,s => {
  acquired = false
  if (!s.sourceSignals?.enabled || s.sourceSignals.revision !== revision || s.sourceSignals.lease?.until > clock()) return s
  acquired = true
  return { ...compactProcessed(s,now.getTime()), sourceSignals: { ...s.sourceSignals, lease: { owner, until: clock()+60000 } } }
 },env)
 if (!acquired) return { reads: 0, busy: true }
 try {
  // At most five scopes within ten seconds; the next bot turn resumes round-robin.
  for (let step=0; step<initial.scopes.length && clock()-start<10000; step++) {
   if (!live(readState(home,env))) break
   const c = readState(home,env).sourceSignals, index = c.turn % initial.scopes.length, scope = initial.scopes[index], key = hash(scope), previous = c.progress[key] || {}
   updateState(home,s => live(s) ? { ...s, sourceSignals: { ...s.sourceSignals, turn: (index+1)%initial.scopes.length } } : s,env)
   if (previous.nextPollAt > now.getTime() && !force) continue
   if (!live(readState(home,env))) break
   const reader = createSourceReader({ bot, orca, maxPages: 2, maxCharacters: 32000, maxRecords: 50, deadlineMs: Math.max(1,Math.min(5000,10000-(clock()-start))), authorize: () => live(readState(home,env)) ? { service: scope.service, account: scope.account, resources: [scope.resource] } : null })
   const result = await reader.read({ service: scope.service, resource: scope.resource, ...(previous.cursor != null ? { cursor: previous.cursor } : {}) }); reads++
   if (!live(readState(home,env))) break
   const omitted = (previous.cursor != null ? previous.omitted || 0 : 0) + (result.omitted?.length || 0)
   const unknown = Boolean(previous.cursor != null && previous.unknown) || result.unknownCompleteness === true || result.status === 'unknown' || result.status === 'partial' && !result.reason && result.nextCursor == null
   const complete = !omitted && !unknown && (result.status === 'complete' || result.reason === 'resumed remainder only')
   const status = complete ? 'complete' : result.status === 'complete' ? 'partial' : result.status
   const reason = omitted ? 'Source records omitted by the bounded reader' : complete ? null : result.reason || (unknown ? 'Provider cannot attest complete coverage' : 'Collection continuation pending')
   const sessions = observationSessions(result, key, readState(home,env), now, { complete, status, reason, botId })
   try {
    archiveSources(home,sessions,env,null,{ now: now.getTime(), admit: (s,entries) => live(s) && capacity(s,entries) })
    updateState(home,s => live(s) ? { ...s, sourceSignals: { ...s.sourceSignals, error: null, progress: { ...s.sourceSignals.progress, [key]: { cursor: result.nextCursor ?? null, nextPollAt: result.nextCursor != null ? now.getTime()+60000 : now.getTime()+HOUR, status, reason, omitted, unknown, records: result.records.length, at: now.getTime() } } } } : s,env)
   } catch (error) {
    updateState(home,s => live(s) ? { ...s, sourceSignals: { ...s.sourceSignals, progress: { ...s.sourceSignals.progress, [key]: { ...previous, status: 'blocked', reason: 'Source cache publication deferred; unread input retained', nextPollAt: now.getTime()+60000 } } } } : s,env)
   }
  }
 } finally {
  updateState(home,s => s.sourceSignals?.lease?.owner === owner ? { ...s, sourceSignals: { ...s.sourceSignals, lease: null } } : s,env)
 }
 return { reads }
}
