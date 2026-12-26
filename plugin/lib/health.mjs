import { researchProbeGaps } from './research.mjs'
import { isLiveRun, RUN_TIMEOUT_MS } from './run-status.mjs'
import { redactionNotes } from './redaction.mjs'
import { signalWarning, signalFailure } from './source-signals.mjs'
// Local run facts supplement Orca history; a report from yesterday is not
// evidence that today's automation completed its contract.
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readText, readJson, removeInHome } from './files.mjs'
import { readdirSync, statSync } from 'node:fs'
import { activeCoverageGaps, hasPendingCoverage } from './coverage.mjs'
import { readState, updateState } from './state.mjs'

export const healthKey = (job, goal) => goal ? `${job} ${goal}` : job
export const runCorrelationPath = runId => `mind/run-correlations/${createHash('sha256').update(runId).digest('hex')}.json`
export function pruneRunCorrelations(home, env = process.env, now = Date.now()) {
  let files
  try { files = readdirSync(join(home, 'mind/run-correlations')) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  for (const file of files) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
    const rel = `mind/run-correlations/${file}`
    try {
      const receipt = readJson(join(home, rel), null)
      const at = receipt?.at ?? statSync(join(home, rel)).mtimeMs
      if (now - at > 7 * 86400000) removeInHome(home, rel, env)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}
const required = { dream: ['dreams/alignment/latest.md', 'USER.md'], study: ['goals/STUDYING.md'] }

export function pruneClosedGoalHealth(state) {
  const health = { ...(state.health || {}) }
  for (const [slug, goal] of Object.entries(state.goals || {})) {
    if (goal?.status === 'closed') delete health[healthKey('goal-checkin', slug)]
  }
  return { ...state, health }
}

export function artifactSnapshot(home, job, env = process.env) {
  if (job === 'ideas') {
    const ideas = readState(home, env).ideas
    return { 'mind/ideas/ledger': ideas ? createHash('sha256').update(JSON.stringify(ideas)).digest('hex') : null }
  }
  if (job === 'relationships') {
    const stored = readState(home, env).relationships
    // Archive relocation is bookkeeping, not a new identity delta.
    const bank = stored && { ...stored, revision: undefined, entities: Object.fromEntries(Object.entries(stored.entities || {}).map(([id, entity]) => [id, { ...entity, archived_claims: undefined }])) }
    return { 'mind/relationships/ledger': bank ? createHash('sha256').update(JSON.stringify(bank)).digest('hex') : null }
  }
  if (job === 'memory-upkeep') {
    const bank = readState(home, env).memoryBank
    return { 'mind/memory/ledger': bank ? createHash('sha256').update(JSON.stringify(bank)).digest('hex') : null }
  }
  const result = Object.fromEntries((required[job] || []).map(rel => {
    const text = readText(join(home, rel), null)
    return [rel, text === null ? null : createHash('sha256').update(text).digest('hex')]
  }))
  return result
}

export function runInputs(state, job) {
  return { activity: state.pendingActivity?.[job], read: state.pendingRead?.[job], jobInputs: state.pendingJobInputs?.[job], studyDue: state.pendingStudyDue, studyLeads: state.pendingStudyLeads, coverageBatch: state.coverage?.jobs?.[job]?.pending }
}

export const retainHealthRuns = runs => Object.fromEntries(Object.entries(runs).sort(([, a], [, b]) => (Number.isFinite(a.started) ? a.started : 0) - (Number.isFinite(b.started) ? b.started : 0)).slice(-128))

// A supplemental job bypasses the recurring precheck. Give its report its
// own snapshot even if a scheduled invocation is still awaiting a report.
export function bindWakeReport(home, job, goal, env, session) {
  const key = healthKey(job, goal)
  session.reportContracts ||= new Map()
  if (session.reportContracts.get(key)) return
  const id = randomUUID()
  const facts = { id, key, started: Date.now(), status: 'awaiting_report', artifactVersion: 2, artifacts: artifactSnapshot(home, job, env), metrics: { adHoc: true } }
  updateState(home, s => ({ ...s, healthRuns: retainHealthRuns({ ...s.healthRuns, [id]: { ...facts, inputs: runInputs(s, job) } }) }), env)
  session.reportContracts.set(key, id)
}

export function recordPrecheck(home, job, goal, facts, env = process.env) {
  const key = healthKey(job, goal)
  updateState(home, s => {
    const runs = { ...Object.fromEntries(Object.entries(s.healthRuns || {}).map(([id, run]) => [id, run.key === key && run.status === 'awaiting_report' && id !== facts.id && facts.status === 'prechecking' ? { ...run, status: 'superseded' } : run])), ...(facts.id ? { [facts.id]: { ...facts, key, inputs: facts.inputs || runInputs(s, job) } } : {}) }
    const healthRuns = retainHealthRuns(runs)
    return pruneClosedGoalHealth({ ...s, healthRuns, health: { ...(s.health || {}), [key]: facts } })
  }, env)
  return facts
}

export async function trackedPrecheck(opts, run) {
  const { home, job, goal, env = process.env } = opts
  // A direct UI manual run collects fresh inputs without superseding scheduled work.
  const record = facts => {
    if (!opts.detached) return recordPrecheck(home, job, goal, facts, env)
    updateState(home, s => ({ ...s, healthRuns: retainHealthRuns({ ...s.healthRuns, [facts.id]: { ...facts, key: healthKey(job, goal), inputs: facts.inputs || runInputs(s, job) } }) }), env)
    return facts
  }
  const started = Date.now()
  const base = { id: randomUUID(), started, artifactVersion: 2, artifacts: artifactSnapshot(home, job, env) }
  record({ ...base, status: 'prechecking', reason: 'collecting inputs' })
  try {
    const result = await run()
    const status = result.run ? 'awaiting_report' : result.blocked ? 'blocked' : result.sessions?.deferred > 0 ? 'unread_backlog' : 'quiet_skip'
    const facts = record({ ...base, status, inputs: result.inputs, reason: result.reason, elapsedMs: Date.now() - started, metrics: { force: opts.force === true, sourceSignalDue: result.sourceSignalDue === true, sourceSignalCheckAt: opts.now ? opts.now.getTime() : base.started, ...(result.sessions || {}), digestBytes: result.digest ? Buffer.byteLength(readText(result.digest.path, ''), 'utf8') : 0, omittedFrom: result.digest?.omittedFrom ?? null, backlogCharacters: result.digest?.backlog?.characters ?? 0, oldestUnread: result.digest?.backlog?.oldest ?? null, oldestUnreadBasis: result.digest?.backlog?.oldestBasis ?? null, historyGaps: result.digest?.gaps ?? 0, coverageBatch: result.digest?.coverage ?? null } })
    return { ...result, precheck: facts }
  } catch (err) {
    err.precheck = record({ ...base, status: /consent|approval/i.test(err.message) ? 'consent_failure' : /timeout|timed out/i.test(err.message) ? 'timeout' : 'failed_precheck', reason: err.message, elapsedMs: Date.now() - started })
    throw err
  }
}

export function completionCheck(home, job, goal, noChange, env = process.env, facts = readState(home, env).health?.[healthKey(job, goal)], memoryPrecheck = null) {
  if (!facts || !['awaiting_report', 'superseded'].includes(facts.status)) return false
  const signals = readState(home,env).sourceSignals
  const deferred=facts.sourceSignalDeferred || signals?.deferred?.[job]
  const skipped=deferred?.precheckId===facts.id && deferred?.revision===signals?.revision
  const collected=facts.sourceSignalChecked?.precheckId===facts.id && facts.sourceSignalChecked?.revision===signals?.revision
  if (facts.metrics?.sourceSignalDue && signals?.enabled && !skipped && !collected && (signals.checked?.[job]?.precheckId !== facts.id || signals.checked?.[job]?.revision !== signals.revision)) throw new Error('run source_signal_collect in this bot turn before reporting source polling complete')
  const current = artifactSnapshot(home, job, env)
  const ownMemoryWrite = job === 'relationships' && typeof memoryPrecheck === 'string' && memoryPrecheck === facts.id
  const formatTransition = job === 'relationships' && facts.artifactVersion !== 2
  const missing = Object.keys(current).filter(rel => (formatTransition || current[rel] === null || current[rel] === facts.artifacts?.[rel]))
  if (missing.length && !noChange && !ownMemoryWrite) throw new Error(`required writes missing or unchanged: ${missing.join(', ')}; use no_change: true only after checking that no update is needed`)
  const changed = ownMemoryWrite || !formatTransition && Object.keys(current).some(rel => current[rel] !== null && current[rel] !== facts.artifacts?.[rel])
  return noChange && !changed ? 'no_change' : 'ok'
}

export function jobHealth(home, key, run = null, env = process.env, now = Date.now()) {
  const state = readState(home, env)
  const facts = warningHealth(home, key, run, env, now)
  const inProgress=['prechecking','awaiting_report'].includes(facts?.status) || isLiveRun(run)
  const backlog = !inProgress && (facts?.status === 'unread_backlog' || state.health?.[key]?.status === 'unread_backlog' || state.health?.[key]?.metrics?.unreadBacklog || hasPendingCoverage(home, key, env))
  const deferred=state.sourceSignals?.deferred?.[key]
  const sourceGap=['memory-upkeep','relationships','ideas'].includes(key) && state.sourceSignals?.enabled && deferred?.revision===state.sourceSignals.revision && deferred?.precheckId===(state.health?.[key]?.id || null) ? deferred : null
  const probeGaps = key === 'study' ? state.research && state.research.schema !== 1 ? ['Unsupported research schema; research coverage cannot be verified. Upgrade the runtime before retrying.'] : Object.values(researchProbeGaps(home, env, state)).map(probe => probe.reason) : []
  const notes = [...new Set(probeGaps)]
  if (sourceGap) notes.push(sourceGap.reason)
  if (backlog && facts?.status !== 'unread_backlog') notes.push('Unread digest backlog remains')
  if (backlog && activeCoverageGaps(state, key, now).length) notes.push('Source history or retained cache coverage is incomplete')
  if (['memory-upkeep','relationships','ideas'].includes(key) && state.sourceSignals?.enabled) {
    const warning = signalWarning(state)
    if (warning) notes.push(warning)
  }
  if (state.reportRetentionWarning) notes.push(state.reportRetentionWarning)
  // Added to a job's own result only: a job that never ran has not failed.
  if (facts) notes.push(...redactionNotes(state, now))
  return notes.length ? { ...facts, status: probeGaps.length && (!facts || ['ok','no_change','quiet_skip'].includes(facts.status)) ? 'history_gap' : ['memory-upkeep','relationships','ideas'].includes(key) && signalFailure(state) && (!facts || ['ok','no_change','quiet_skip'].includes(facts.status)) ? 'source_failure' : sourceGap && (!facts || ['ok','no_change','quiet_skip'].includes(facts.status)) ? 'history_gap' : facts?.status || (backlog ? 'unread_backlog' : ['memory-upkeep','relationships','ideas'].includes(key) && signalWarning(state) && !signalFailure(state) ? 'history_gap' : 'source_failure'), reason: [facts?.reason, ...notes].filter(Boolean).join('; '), ...(backlog ? { unreadBacklog: true } : {}) } : facts
}

function warningHealth(home, key, run, env, now) {
  const facts = runHealth(home, key, run, env, now)
  if (key === 'ideas' && readState(home, env).ideaRetentionErrors?.length) {
    const reason = readState(home, env).ideaRetentionErrors[0]
    return !facts || ['ok', 'no_change', 'quiet_skip', 'unread_backlog'].includes(facts.status) ? { ...facts, status: 'source_failure', reason } : { ...facts, reason: `${facts.reason || facts.status}; ${reason}` }
  }
  if (key !== 'inbox-delivery') return facts
  const lost = Object.values(readState(home, env).inbox || {}).filter(e => e.status === 'unrecoverable' && e.recoveryError && !e.recoveryAcknowledged)
  if (!lost.length) return facts
  const e = lost[0]
  const reason = `Item #${e.item} recovery failed after ${e.recoveryError.attempts} attempts; ${lost.length} quarantined decision(s) retained; current sources may be offered again. Inspect mind/inbox/${e.id}.md and the original item. Other deliveries continue.`
  // Retain a current timeout, missing report or failed run above this older
  // source warning; a quiet/successful run still exposes the unavailable post.
  return !facts || ['ok', 'no_change', 'quiet_skip', 'unread_backlog'].includes(facts.status) ? { ...facts, status: 'source_failure', reason } : { ...facts, reason: `${facts.reason || facts.status}; ${reason}` }
}

function runHealth(home, key, run, env, now) {
  const state = readState(home, env)
  const boundEntry = run?.id && Object.entries(state.healthRuns || {}).find(([, facts]) => facts.key === key && facts.automationRun === run.id)
  const bound = boundEntry?.[1]
  const facts = bound || state.health?.[key] || null
  const dispatchTime = run?.precheckResult?.completedAt ?? run?.startedAt ?? run?.createdAt
  const dispatchAt = typeof dispatchTime === 'number' ? dispatchTime : Date.parse(dispatchTime) || 0
  let dispatchPrecheck = null
  if (run?.status === 'dispatch_failed') {
    try { dispatchPrecheck = JSON.parse(run.precheckResult?.stdout?.trim().split('\n').at(-1)).precheck?.id } catch {}
  }
  if (run?.status === 'dispatch_failed' && (!facts || bound || (!Number.isFinite(facts.started) || dispatchAt >= facts.started) || dispatchPrecheck && dispatchPrecheck === facts.id)) {
    const error = typeof run.error === 'string' ? run.error : run.error?.message || 'Automation dispatch failed; check the agentModels setting against the agent’s available models'
    const failed = { started: dispatchAt, finished: dispatchAt, status: 'failed_run', reason: error, dispatchFailed: true }
    if (facts?.status !== failed.status || facts?.started !== dispatchAt || facts?.reason !== error) updateState(home, s => {
      const entryId = boundEntry?.[0] || (facts?.id && s.healthRuns?.[facts.id]?.key === key ? facts.id : null)
      const latest = s.health?.[key]
      const updateLatest = !latest || facts?.id && latest.id === facts.id || (!Number.isFinite(latest.started) || dispatchAt >= latest.started)
      return { ...s, ...(entryId ? { healthRuns: { ...s.healthRuns, [entryId]: { ...s.healthRuns[entryId], ...failed, automationRun: run.id || s.healthRuns[entryId].automationRun } } } : {}), ...(updateLatest ? { health: { ...s.health, [key]: failed } } : {}) }
    }, env)
    return failed
  }
  if (key === 'memory-upkeep' && state.memoryUpkeepError && (!facts || ['ok', 'no_change', 'quiet_skip', 'unread_backlog'].includes(facts.status))) return { ...facts, status: 'source_failure', reason: state.memoryUpkeepError }
  if (key === 'ideas' && state.ideasUpkeepError && (!facts || ['ok', 'no_change', 'quiet_skip', 'unread_backlog'].includes(facts.status))) return { ...facts, status: 'source_failure', reason: state.ideasUpkeepError }
  if (key === 'study' && Object.keys(state.learningArchiveErrors || {}).length && (!facts || ['ok','no_change','quiet_skip','unread_backlog','blocked'].includes(facts.status))) return {...facts,status:'source_failure',reason:Object.values(state.learningArchiveErrors)[0]}
  if (key === 'study' && state.studyPublicationError && (!facts || ['ok','no_change','quiet_skip','unread_backlog'].includes(facts.status))) return {...facts,status:'blocked',reason:state.studyPublicationError}
  if (key === 'relationships' && (state.relationshipUpkeepError || state.relationshipPublicationError || state.relationshipConflicts?.length) && (!facts || ['ok', 'no_change', 'quiet_skip', 'unread_backlog'].includes(facts.status))) return { ...facts, status: 'source_failure', reason: state.relationshipUpkeepError || state.relationshipPublicationError || 'Relationship pages have local edits; see mind/relationships/proposed/.' }
  if (['memory-upkeep', 'relationships'].includes(key) && Object.keys(state.relationshipArchiveErrors || {}).length && (!facts || ['ok', 'no_change', 'quiet_skip', 'unread_backlog'].includes(facts.status))) return { ...facts, status: 'source_failure', reason: `${state.relationshipArchiveErrorCount || Object.keys(state.relationshipArchiveErrors).length} archived relationship citation(s) are unavailable; other claims remain usable. Repair the archive and retry publication to clear this warning.` }
  // Legacy runtimes wrote reports without structured health records.
  if (!facts) return null
  const time = run?.precheckResult?.startedAt ?? run?.startedAt ?? run?.createdAt
  const runAt = typeof time === 'number' ? time : Date.parse(time) || 0
  let outcome = null
  try { outcome = JSON.parse(run?.precheckResult?.stdout?.trim().split('\n').at(-1)).precheck } catch {}
  // Orca starts its precheck process just before our local clock begins.
  // The exported ID joins those records without relying on clock equality.
  if (run && (runAt >= facts.started || (outcome?.id && outcome.id === facts.id))) {
    const status = run.status
    const precheck = run.precheckResult
    if (precheck?.timedOut) return { started: runAt, status: 'timeout', reason: 'Orca precheck timed out' }
    if (status === 'skipped_precheck' && typeof outcome?.status === 'string') return outcome
    if (status === 'failed' || status === 'timed_out') return { started: runAt, status: status === 'timed_out' ? 'timeout' : 'failed_run', reason: run.error || status }
    if (status === 'skipped_precheck' && runAt > facts.started + 60000) return { started: runAt, status: 'unknown_skip', reason: 'Orca skipped the precheck; no matching local outcome' }
    if (['completed', 'succeeded', 'success'].includes(status) && (!facts?.finished || facts.finished < runAt)) return { started: runAt, status: 'missing_report', reason: 'Automation finished without run_report' }
  }
  if (facts?.status === 'awaiting_report' && now - facts.started > RUN_TIMEOUT_MS) return { ...facts, status: 'missing_report', reason: 'No final report after one hour; inspect Orca run history' }
  if (facts?.status === 'prechecking' && now - facts.started > 60000) return { ...facts, status: 'timeout', reason: 'Precheck did not finish within one minute' }
  if (['ok', 'no_change', 'quiet_skip', 'unread_backlog'].includes(facts?.status)) {
    if (key === 'memory-upkeep' && readState(home, env).memoryBank?.capacityWarning) return { ...facts, status: 'blocked', reason: 'Owner corrections, exclusions, live relationship citations or pending decisions exceed the normal memory budget; retained in full. Inferred claims compact to immutable archives.' }
    if (key === 'memory-upkeep' && readState(home, env).memoryPublicationError) return { ...facts, status: 'source_failure', reason: readState(home, env).memoryPublicationError }
    if (key === 'memory-upkeep' && readState(home, env).memoryConflicts?.length) return { ...facts, status: 'source_failure', reason: 'Plugin memory projections have local edits; proposed views are in mind/memory/proposed/. Retrieval uses the authoritative claim ledger.' }
    if (key === 'dream' && Object.values(readState(home, env).reflection || {}).some(r => r.capacityWarning)) return { ...facts, status: 'blocked', reason: 'Owner corrections exceed the reflection claim budget; retained in full. Review with the owner.' }
    const warnings = key.startsWith('goal-checkin ') && readState(home, env).goals?.[key.slice(13)]?.checkinRecoveryWarnings
    if (warnings?.length) return { ...facts, status: 'source_failure', reason: warnings.join('; ').slice(0, 2000) }
    if (facts.metrics?.skipped) return { ...facts, status: 'source_failure', reason: `${facts.metrics.skipped} chat(s) could not be read; ${facts.reason || ''}` }
    const batch = facts.metrics?.coverageBatch && readState(home, env).coverage?.batches?.[facts.metrics.coverageBatch]
    if ((batch?.chunks.length && !batch.finished) || (!batch && hasPendingCoverage(home, key, env))) return { ...facts, status: 'unread_backlog', reason: 'Digest chunks were collected but have no completed consumption receipt' }
    if (facts.metrics?.deferred || facts.metrics?.omittedFrom) return { ...facts, status: 'unread_backlog', reason: `Unread input remains; ${facts.reason || ''}` }
    if (facts.status !== 'unread_backlog' && activeCoverageGaps(readState(home, env), key, now).length) return { ...facts, status: 'history_gap', reason: 'Source history or retained cache coverage is incomplete' }
  }
  return facts
}
