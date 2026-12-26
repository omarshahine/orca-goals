import { signalDue } from './source-signals.mjs'
import { ownerDigestDue } from './owner-away.mjs'
import { deliveryClock } from './delivery-policy.mjs'
import { relationshipInput } from './relationship-input.mjs'
import { createHash } from 'node:crypto'
import { pruneUpkeepReports, saveDayReport, reportBase } from './reports.mjs'
import { maintainIdeas } from './idea-lifecycle.mjs'
import { pruneFeedInteractions } from './feed.mjs'
// Precheck logic (R20, R23, KTD6, KTD7). Exit 0 runs the job, 1 skips it.
// It refreshes the cron.d mirrors on every call, then skips a quiet day.
import { join } from 'node:path'
import { discoverNativeMemory, publishMemory } from './memory.mjs'
import { collectWork, observeWork } from './work.mjs'
import { cadenceCompleted, cadenceOccurrence } from './cadence.mjs'
import { collect, collectFromOrca, readBudget, readConcurrency, prune, automationOf, humanInRun } from './digest.mjs'
import { appendInHome, botAgentOf, readJson, readText, writeInHome } from './files.mjs'
import { maintainKnowledge, redactionNotes } from './redaction.mjs'
import { hasPendingCoverage, maintainCoverage, writeCoverageDigest, cachedSession, acknowledgeStudyContext, coverageBatch, readCoverageChunk } from './coverage.mjs'
import { writeMirrors } from './mirror.mjs'
import { JOB_PREFIX, localDate } from './paths.mjs'
import { readState, updateState } from './state.mjs'
import { goalMirrorBindings, publishAllGoalStatus, listGoals, readGoal, recoverCheckin } from './tools/goals.mjs'
import { leadRecords, publishLeads, renderStudying } from './tools/study.mjs'
import { trackedPrecheck } from './health.mjs'
import { deliveryDue, inboxItemClosuresDue, recordInboxAnswers, pausedSubjects, deferredSummary, snoozeWakesDue } from './inbox.mjs'
import { researchDue, reuseResearch, researchProgress, RESEARCH_PROBE_MAX_AGE, researchNeedsRefresh, researchProbeCurrent } from './research.mjs'
import { changeTopics, publishLearning } from './topics.mjs'
import { studyInputs } from './study-inputs.mjs'
import { seedDecisionInbox } from './tools/inbox.mjs'

// Jobs gated on relevant activity, each with its own watermark and digest.
export const ACTIVITY_JOBS = ['dream', 'study', 'skill-review', 'memory-upkeep', 'relationships', 'ideas']
export const JOBS = [...ACTIVITY_JOBS, 'goal-checkin', 'inbox-delivery']

// The cleaning of saved Knowledge text (redaction.mjs) starts no step in the
// last 10 s before the 55 s guard in bin/precheck.mjs, because a step, such as
// one SQLite statement, cannot be stopped. One large source may use all the
// time up to there; everything else stops after CLEANING_MS.
const CLEANING_MS = 15000
const CLEANING_ENDS_MS = 45000
const CLEANING_MIN_MS = 1000

// The weekly job reads one week of chats at most, even on its first run.
export const LOOKBACK_MS = { 'skill-review': 7 * 86400000, 'memory-upkeep': 2 * 86400000, relationships: 2 * 86400000, ideas: 2 * 86400000 }
// A bot read through Orca (Codex, Copilot) pays one `orca agent read` per
// chat, so on a first run (watermark 0) or after a long gap the nightly jobs
// look back two days at most. A Claude bot reads local transcripts and keeps
// LOOKBACK_MS.
export const ORCA_LOOKBACK_MS = { dream: 2 * 86400000, study: 2 * 86400000, 'skill-review': 7 * 86400000, 'memory-upkeep': 2 * 86400000, relationships: 2 * 86400000, ideas: 2 * 86400000 }
// Jobs with their own digest file; Dream keeps the plain nightly one.
const OWN_DIGEST = new Set(['study', 'skill-review', 'memory-upkeep', 'relationships', 'ideas'])

export function botIdOf(home) {
  const b = readJson(join(home, 'bot.json'), null)
  return b && typeof b.id === 'string' ? b.id : null
}

// Latest activity across the bot's chats, leaving out orca-goals' own runs.
export function latestActivity(chats, automations = []) {
  let max = 0
  for (const c of chats) {
    if (typeof c.title === 'string' && c.title.startsWith(JOB_PREFIX) && !humanInRun(c, automationOf(c.title, automations) || {})) continue
    if (typeof c.lastActivityAt === 'number' && c.lastActivityAt > max) max = c.lastActivityAt
  }
  return max
}

// Logging goes through the guard like every other write. If the guard refuses
// (a link where the log should be), nothing is written anywhere.
export function log(home, line) {
  try {
    appendInHome(home, 'mind/logs/precheck.log', `${new Date().toISOString()} ${line}\n`)
    return true
  } catch {
    return false
  }
}

// Where a backfill keeps its digest (relative to the bot home) until its run
// succeeds. Each precheck after it builds the day's digest from this copy plus
// the chats read since, so a retried precheck never adds the same text twice.
const backfillRel = (job) => `mind/digest/backfill-${job}.md`

// The backfill this job has not consumed yet (its digest still waits for a
// successful run), or null.
function pendingBackfill(state, job, watermark, home) {
  const bf = (state.backfill || {})[job]
  if (!bf || typeof bf.pending !== 'number' || bf.pending <= watermark) return null
  const text = readText(join(home, ...backfillRel(job).split('/')), null)
  return typeof text === 'string' ? { ...bf, text } : null
}

function emptyStudy(home, env, now) {
  if (readState(home,env).learningTopics) return publishLearning(home,env,now)
  const rel = 'goals/STUDYING.md'
  const markdown = renderStudying([], new Map(), '').replace(', updated .', '.')
  const current=readText(join(home,rel),null)
  if (current !== null && current !== markdown) {
    if (!current.startsWith('<!-- Written by orca-goals')) return
    changeTopics(home,[],env,now); return publishLearning(home,env,now)
  }
  if (current !== markdown) writeInHome(home, rel, markdown, env)
}

// clock: the real time, for the read budget (now may be a test's fixed date).
// backfill: { sinceMs } for a one-time read of every human chat since then,
// with no time budget (run by hand, outside Orca's 60 s precheck limit). It
// writes the digest and records it, so the next precheck reads only the chats
// after it. onProgress(done, total) reports each chat read.
export async function runPrecheck(opts) {
  if (!JOBS.includes(opts.job)) throw new Error(`unknown job: ${opts.job}`)
  // Backfill prepares input for a later run; it does not start a report contract.
  if (opts.backfill) return collectPrecheck(opts)
  const clock = opts.clock || Date.now
  const started = clock()
  return trackedPrecheck(opts, async () => {
    const result = await collectPrecheck(opts)
    if (opts.job === 'memory-upkeep' && result.run) {
      const native = await discoverNativeMemory(opts.orca)
      updateState(opts.home, s => ({ ...s, nativeMemory: native }), opts.env)
    }
    // Last, with the time the job's own input left over, also after a skipped
    // or quiet job and with Knowledge off now. Nothing here changes the result.
    try {
      const aloneMs = started + CLEANING_ENDS_MS - clock()
      if (!opts.detached && aloneMs >= CLEANING_MIN_MS) {
        const { status, reason } = await maintainKnowledge(opts.home, opts.env, { budgetMs: Math.min(CLEANING_MS, aloneMs), aloneMs })
        if (reason) log(opts.home, `knowledge cleaning ${status}: ${reason}`)
      }
      const notes = redactionNotes(readState(opts.home, opts.env))
      if (notes.length) result.notes = notes
    } catch (err) { log(opts.home, `knowledge cleaning failed: ${err.message}`) }
    return result
  })
}

async function collectPrecheck({ bot, job, goal = null, home, orca, now = new Date(), env = process.env, force = false, detached = false, clock = Date.now, backfill = null, onProgress = null, answerBudgetMs = 15000 }) {
  const started = clock()
  const botId = botIdOf(home)
  if (!botId) throw new Error('bot.json has no id')
  if (readState(home, env).coverage) maintainCoverage(home, env, { now: now.getTime() })
  maintainIdeas(home, env, now)
  pruneFeedInteractions(home, env, now)
  let state = readState(home, env)
  if (state.paused && !force) return { run: false, reason: 'paused' }

  if (job === 'ideas' && (!readText(join(home, 'mind/VERSION'), null) || state.ideasUpkeep?.enabled === false)) return { run: false, reason: 'Ideas are off or bot is not enrolled' }
  if (job === 'relationships' && !readText(join(home, 'mind/VERSION'), null)) return { run: false, reason: 'bot is not enrolled' }
  if (job === 'relationships' && state.relationshipUpkeep?.enabled === false) return { run: false, reason: 'relationship upkeep is switched off for this bot' }
  if (job === 'memory-upkeep' && !readText(join(home, 'mind/VERSION'), null)) return { run: false, reason: 'bot is not enrolled' }
  if (job === 'memory-upkeep' && state.memoryUpkeep?.enabled === false) return { run: false, reason: 'plugin memory upkeep is switched off for this bot' }
  if (job === 'memory-upkeep') {
    if (state.memoryBank) {
      try { publishMemory(home, env, now) }
      catch (error) { updateState(home, s => ({ ...s, memoryPublicationError: `Memory view refresh failed: ${error.message}` }), env) }
    }
  }
  pruneUpkeepReports(home, env, now)
  const automations = await orca.listAutomations()
  const ownAutomations = automations.filter((a) => !a || !a.bot || !a.bot.botId || a.bot.botId === botId)
  const mirrors = writeMirrors(home, botId, automations, { ...goalMirrorBindings(home, env), env })
  if (job === 'inbox-delivery') {
    const warnings = new Set()
    const { restoreDue, restoreErrors } = await recordInboxAnswers({ home, orca, env, now, budgetMs: answerBudgetMs, closeItems: false, warnings })
    for (const error of restoreErrors) warnings.add(error)
    seedDecisionInbox(home, env, now)
    const subjects = pausedSubjects(home, env, now)
    const delivery = deliveryDue(home, env, now, subjects)
    const closeItems = inboxItemClosuresDue(home, env, now)
    const snoozeWake = snoozeWakesDue(home, env, now, ownAutomations, botId)
    const digest = !snoozeWake && !delivery && !closeItems && !restoreDue && !force && !backfill && ownerDigestDue({ home, env, now, botId, subjects })
    const run = delivery || closeItems || restoreDue || snoozeWake || digest
    const { deferred, allHeld } = deferredSummary(home, env, now, subjects)
    let report
    if (warnings.size || !run && allHeld) {
      const { day } = deliveryClock(state, now)
      const section = [
        `# ${job} run ${day}`, '', '- status: ok', '- no_change: true', `- finished: ${now.toISOString()}`, '- message: hold', '',
        '## Summary', '', run ? 'Checked owner answers before delivery.' : 'No suggestion was delivered. The delivery precheck deferred these cards.',
        ...(warnings.size ? ['', '## Delivery notes', '', ...[...warnings].map(warning => `- ${warning}`)] : []),
        ...(deferred.length ? ['', '## Deferred suggestions', '', ...deferred.map(e => `- ${e.subject}: ${e.reason}`)] : []), '',
      ].join('\n')
      report = saveDayReport(home, { base: reportBase(day, job), job, env, section }).rel
    }
    return { run, ...(warnings.size ? { warnings: [...warnings] } : {}), ...(deferred.length ? { deferred } : {}), ...(report ? { report } : {}), reason: delivery ? 'owner decisions ready for delivery' : closeItems ? 'resolved decision items ready to close' : restoreDue ? 'unanswered item cards ready to restore' : snoozeWake ? 'decision snooze wakes ready to schedule' : digest ? 'owner phone digest due' : 'no deliverable owner decisions in this window', ...(run ? {} : { nothingToDeliver: true }), mirrors }
  }
  // Re-render the projections from the newest state, so a copy left stale by
  // a crashed writer is repaired at the next run.
  try {
    if (Object.keys(leadRecords(readState(home, env))).length) publishLeads(home, env)
    publishAllGoalStatus(home, env)
  } catch (err) {
    log(home, `projection refresh failed: ${err && err.message}`)
  }

  // An active goal checks in on its saved cadence using its own input sources.
  if (job === 'goal-checkin') {
    if (typeof goal !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(goal)) throw new Error('goal-checkin needs --goal <slug>')
    const g = readGoal(home, goal, env)
    if (!g || g.flags.includes('unregistered')) return { run: false, reason: `no goal ${goal}`, mirrors }
    if (g.status !== 'active') return { run: false, reason: `goal ${goal} is ${g.status}`, mirrors }
    // A scheduled run needs a schedule the owner still wants. An explicit Run now
    // (force) may check in on an active goal without one.
    if (!g.checkin && !force) return { run: false, reason: `goal ${goal} has no check-in schedule`, mirrors }
    recoverCheckin(home, goal, env)
    const rec = readState(home, env).goals?.[goal]
    const occurrence = cadenceOccurrence(rec, now)
    if (!force && (!occurrence || cadenceCompleted(rec, occurrence))) return { run: false, ...(occurrence && rec.cadenceResult?.result.status === 'blocked' ? { blocked: true } : {}), reason: occurrence ? `cadence already completed${rec.cadenceResult?.result.status === 'blocked' ? `: blocked: ${rec.blocked}` : ''}` : 'no cadence occurrence due', mirrors }
    return { run: true, reason: force ? 'forced' : 'scheduled check-in', mirrors }
  }

  // Activity in a Home Chat Orca has since closed counts too (--all).
  const chats = await orca.botChats(botId, { all: true })
  const activity = latestActivity(chats, automations)
  const watermark = state.watermarks[job] || 0
  // A Claude bot's chats are Claude Code transcripts on this machine; any
  // other agent's are read through Orca (agent neutral).
  const agent = botAgentOf(home) || 'claude'
  // Recovery can force a reread only while its source still exists.
  if (Object.keys(state.coverage?.recovery || {}).length) {
    const candidates = new Set(Object.values(state.coverage.recovery).filter(g => !g.onlyJob || g.onlyJob === job).map(g => g.chat))
    const liveChats = new Set(agent === 'claude' ? collect(home, 0, env, { sessionIds: candidates, includeHumanFollowups: true, includeWorkOutcomes: job === 'skill-review', includeToolOutcomes: job === 'skill-review', automations: ownAutomations }).map(c => c.id) : chats.map(c => c.id))
    updateState(home, s => {
     const lost = []
     const recovery = Object.fromEntries(Object.entries(s.coverage?.recovery || {}).filter(([, g]) => {
      if (g.onlyJob && g.onlyJob !== job) return true
      let exists
      if (g.reference?.startsWith('digest:backfill-')) {
       const name = g.reference.slice('digest:backfill-'.length)
       exists = ACTIVITY_JOBS.includes(name) && Boolean(readText(join(home, backfillRel(name)), null))
      } else exists = liveChats.has(g.chat)
      if (!exists) lost.push(g)
      return exists
     }))
     const retention = lost.length ? { ...s.coverage.retention, at: now.getTime(), evictedMessages: (s.coverage.retention?.evictedMessages || 0) + lost.length, evictedBytes: s.coverage.retention?.evictedBytes || 0, jobs: [...new Set([...(s.coverage.retention?.jobs || []), ...lost.flatMap(g => g.onlyJob ? [g.onlyJob] : ACTIVITY_JOBS)])] } : s.coverage.retention
     return { ...s, coverage: { ...s.coverage, recovery, retention } }
    }, env)
    state = readState(home, env)
  }
  if (backfill && agent === 'claude') throw new Error('backfill is for bots read through Orca (Codex, Copilot); a Claude bot reads its transcripts directly')
  const study = job === 'study' ? studyInputs(home, env, now) : null
  if (study && !force && !backfill && activity <= watermark) await reuseResearch(home, env, now, { bot, orca, clock })
  const research = study ? researchDue(home, env, now).filter(g => {
    const researchState = readState(home, env).research
    const probe = researchState?.probes?.[g.slug]
    return researchNeedsRefresh(g, researchState?.records?.[g.slug], localDate(now)) || force || backfill || !probe || probe.expired || now.getTime() - probe.at >= RESEARCH_PROBE_MAX_AGE || !researchProbeCurrent(bot, g, researchState?.records?.[g.slug], probe) || !Object.values(probe.chains || {}).some(chain => chain.nextCursor != null)
  }) : []
  if (study) updateState(home, s => ({ ...s, research: { schema: 1, records: {}, ...s.research, expectedDay: s.research?.enabled === false ? null : (research.length || Object.keys(s.research?.records || {}).length) ? localDate(now) : null } }), env)
  const checked = latestStudyCheckpoint(state)
  const dueBlocked = study?.due && checked?.blocked && checked.goalFingerprint === study.fingerprint && checked.fingerprint === study.dueFingerprint
  const changedGoals = !dueBlocked && study?.goals.length && study.fingerprint !== state.jobInputs?.study
  const dueLeads = study ? Object.values(state.leads || {}).filter(l => l.status === 'open' && (!l.snoozeUntil || l.snoozeUntil <= now.getTime())).map(l => [l.id, l.statement, l.snoozeUntil || null, l.evidence, l.confidence, l.kind, l.confirmIf, l.rejectIf]).sort(([a], [b]) => String(a).localeCompare(String(b))) : []
  const leadFingerprint = dueLeads.length ? createHash('sha256').update(JSON.stringify(dueLeads)).digest('hex') : null
  const leadsDue = Boolean(leadFingerprint && leadFingerprint !== state.studyLeadsChecked)
  const dueWork = (job === 'dream' && state.forgetSuggestions?.length > 0) || research.length > 0 || (study?.due && !dueBlocked) || changedGoals || leadsDue
  const researchBlocked = study && researchProgress(home, env, now).blocked > 0
  const quietReason = researchBlocked ? 'research blocked: no new evidence; waiting for a change' : dueBlocked ? 'learning review blocked: no new evidence or topics' : study ? 'no relevant Study work or new signal' : 'no new activity'
  const sourceSignalDue = signalDue(home,job,env,now,force)
  const pendingCoverage = hasPendingCoverage(home, job, env)
  if (job !== 'skill-review' && activity <= watermark && !force && !backfill && !pendingCoverage && !dueWork && !sourceSignalDue) {
    if (study && !study.goals.length) emptyStudy(home, env, now)
    return { run: false, reason: quietReason, blocked: Boolean(dueBlocked || researchBlocked), mirrors }
  }

  const readAt = (state.readAt || {})[job] || null
  const bf = agent === 'claude' || backfill ? null : pendingBackfill(state, job, watermark, home)
  const lookback = agent === 'claude' ? LOOKBACK_MS[job] : ORCA_LOOKBACK_MS[job]
  let since = lookback ? Math.max(watermark, now.getTime() - lookback) : watermark
  // Keep an existing boundary marker eligible during migration; archived
  // snapshots and range receipts supersede its old whole-chat skip list.
  if (agent !== 'claude' && readAt && readAt.at === watermark + 1) since = watermark
  const recoveries = Object.values(state.coverage?.recovery || {}).filter(g => !g.onlyJob || g.onlyJob === job)
  for (const recovery of recoveries) if (typeof recovery.at === 'number') since = Math.min(since, recovery.at - 1)
  if (backfill) since = backfill.sinceMs
  // After a backfill only the chats past it are read; its digest has the rest.
  if (bf) since = Math.max(watermark, bf.pending)
  const sessions =
    agent === 'claude'
      ? null
      : await collectFromOrca(orca, botId, since, {
          skip: null,
          chats: backfill ? chats : chats.filter(c => state.coverage?.collections?.[job]?.[c.id] !== c.lastActivityAt),
          automations: ownAutomations,
          deadline: backfill ? Infinity : started + readBudget(env),
          concurrency: readConcurrency(env),
          clock,
          onProgress,
          fullText: true,
          fair: true,
          includeWorkOutcomes: ['study', 'skill-review'].includes(job),
          includeOwnRuns: job === 'skill-review',
          cachedSession: backfill ? null : (id, version, since) => cachedSession(home, id, version, since, env, job),
        })
  // Every fresh Orca read dates newly seen work messages for Skill review.
  // Best effort: a failure here only leaves the new messages undated.
  if (sessions) try { observeWork(home, sessions, env, { readStart: started, readEnd: clock() }) } catch (err) { log(home, `work dating skipped: ${err.message}`) }
  let sessionMetrics = sessions ? { read: sessions.readCount, skipped: sessions.skipped, deferred: sessions.deferred, automationRuns: sessions.automationRuns, cacheHits: sessions.cacheHits } : null
  // The budget ran out before any chat was read: there is nothing to digest,
  // so skip and try again next time (the watermark stays).
  if (sessions && sessions.deferred && sessions.readCount === 0 && !bf && !pendingCoverage && !dueWork && !sourceSignalDue) return { run: false, reason: `read budget spent, ${sessions.deferred} chat(s) unread`, mirrors, sessions: sessionMetrics }
  const available = sessions || collect(home, since, env, { fullText: true, includeHumanFollowups: true, includeWorkOutcomes: job === 'skill-review', includeToolOutcomes: job === 'skill-review', automations: ownAutomations, cachedSession: (id, version, start) => cachedSession(home, id, version, start, env, job) })
  const work = job === 'skill-review' ? collectWork(home, available, env, now) : []
  if (!sessions) sessionMetrics = { read: available.length, cacheHits: available.cacheHits || 0, skipped: 0, deferred: 0 }
  const legacyRecovery = recoveries.find(g => g.reference === `digest:backfill-${job}`)
  const legacyText = bf?.text || (legacyRecovery ? readText(join(home, backfillRel(job)), null) : null)
  if ((bf && !state.coverage?.jobs?.[job] || legacyRecovery) && legacyText) available.push({ id: `legacy-backfill-${job}`, kind: 'legacy-digest', reference: `digest:backfill-${job}`, onlyJob: job, title: 'Legacy pending backfill (unverified provenance)', archiveTime: bf?.at || now.getTime(), limited: true, messages: [{ at: null, role: 'context', text: legacyText }] })
  const digest = writeCoverageDigest(home, job, since, { now, env, name: OWN_DIGEST.has(job) ? job : null, extendHistory: Boolean(backfill), detached, source: agent === 'claude' ? 'transcripts' : 'orca', sessions: available })
  prune(home, now, env)
  // New activity metadata can outlive the actual readable input. Keep forced
  // manual review available; scheduled jobs need evidence or due source work.
  const advanceQuiet = () => updateState(home, s => ({ ...s, watermarks: { ...s.watermarks, [job]: Math.max(s.watermarks[job] || 0, activity) } }), env)
  if (!force && !backfill && !sourceSignalDue && !digest.chunks && !digest.gaps && !sessions?.skipped && !sessions?.deferred && !dueWork && !work.some(e => !(state.workReviewed || []).includes(e.id)) && ['memory-upkeep', 'relationships', 'ideas'].includes(job)) {
    acknowledgeStudyContext(home, digest.coverage, env, job, () => false)
    advanceQuiet()
    return { run: false, reason: 'no job input', mirrors, sessions: sessionMetrics }
  }
  if (job === 'relationships' && !force && !backfill && !sourceSignalDue && !sessions?.skipped && !sessions?.deferred) {
    const batch = coverageBatch(home, job, digest.coverage, env)
    const messages = batch.chunks.flatMap(c => readCoverageChunk(home, job, batch.id, c.id, env).messages)
    const sources = readState(home, env).coverage.sources
    const wholeOrClassified = messages.every(m => m.from === 0 && m.to === sources[m.source]?.length || !relationshipInput([{ provenance: m.provenance, text: 'unread source' }]))
    if (!batch.gaps.length && wholeOrClassified && !relationshipInput(messages)) {
      const wholeQuiet = new Set(messages.filter(m => m.from === 0 && m.to === sources[m.source]?.length).map(m => m.source))
      acknowledgeStudyContext(home, batch.id, env, job, source => wholeQuiet.has(source.id) || !relationshipInput([{ provenance: source.provenance, text: 'unread source' }]))
      advanceQuiet()
      return { run: false, reason: 'no identity-bearing relationship input', mirrors, sessions: sessionMetrics }
    }
  }
  if (job === 'ideas' && !force && !backfill && !sourceSignalDue) {
    const coverage = readState(home, env).coverage
    const progress = coverage.jobs.ideas
    const relevant = Object.values(coverage.sources).some(s => (!s.onlyJob || s.onlyJob === job) && (s.onlyJob || s.at > progress.since) && (progress.offsets[s.id] || 0) < s.length && ['human-request', 'bot-response', 'legacy-context', 'external-source'].includes(s.provenance))
    if (!relevant && !sessions?.skipped && !sessions?.deferred && !Object.values(coverage.recovery || {}).some(g => !g.onlyJob || g.onlyJob === job)) {
      acknowledgeStudyContext(home, digest.coverage, env, 'ideas')
      updateState(home, s => ({ ...s, watermarks: { ...s.watermarks, ideas: Math.max(s.watermarks.ideas || 0, activity) } }), env)
      return { run: false, reason: 'no new Ideas signal', mirrors, sessions: sessionMetrics }
    }
  }
  if (job === 'skill-review' && !digest.chunks && !work.some(e => !(state.workReviewed || []).includes(e.id)) && !force && !backfill) return { run: false, reason: 'no work evidence', mirrors, sessions: sessionMetrics }
  if (study && !force && !backfill && !bf && !dueWork) {
    const coverage = readState(home, env).coverage
    const progress = coverage.jobs.study
    const relevant = Object.values(coverage.sources).some(s => (!s.onlyJob || s.onlyJob === 'study') && (s.onlyJob || s.at > progress.since) && (progress.offsets[s.id] || 0) < s.length && ['human-request', 'bot-response', 'legacy-context', 'external-source'].includes(s.provenance))
    if (!relevant && !Object.values(coverage.recovery || {}).some(g => !g.onlyJob || g.onlyJob === 'study') && !sessions?.skipped && !sessions?.deferred) {
      acknowledgeStudyContext(home, digest.coverage, env)
      if (!study.goals.length) emptyStudy(home, env, now)
      updateState(home, s => ({ ...s, watermarks: { ...s.watermarks, study: Math.max(s.watermarks.study || 0, activity) } }), env)
      return { run: false, reason: quietReason, blocked: Boolean(dueBlocked || researchBlocked), mirrors, sessions: sessionMetrics }
    }
  }
  // Legacy watermarks describe collection only. Unread or deferred chats
  // hold collection back; archived text has its own consumed-range ledger.
  const unreadFrom = sessions && typeof sessions.unreadFrom === 'number' ? sessions.unreadFrom : null
  const holds = [unreadFrom, bf ? bf.holdFrom : null].filter((t) => typeof t === 'number')
  const pending = holds.length ? Math.max(watermark, Math.min(activity, ...holds.map((t) => t - 1))) : activity
  // When the hold falls inside a group of chats with the same last activity
  // (the watermark stops just below it), remember which of them this digest
  // read, so the next one skips them and reads the rest of the group.
  const boundary = pending + 1
  const readHere = (digest.read || []).filter((r) => r.at === boundary).map((r) => r.id)
  const before = readAt && readAt.at === boundary && Array.isArray(readAt.ids) ? readAt.ids : []
  const pendingRead = holds.length && readHere.length ? { at: boundary, ids: [...new Set([...before, ...readHere])] } : null
  const holdFrom = holds.length ? Math.min(...holds) : null
  if (backfill) writeInHome(home, backfillRel(job), readText(digest.path, ''), env)
  const record = backfill ? { pending, holdFrom, at: now.getTime() } : null
  if (!detached) updateState(
    home,
    (s) => ({
      ...s,
      pendingActivity: { ...s.pendingActivity, [job]: pending },
      ...(study ? { pendingStudyLeads: leadFingerprint, pendingJobInputs: { ...s.pendingJobInputs, study: study.fingerprint }, pendingStudyDue: Boolean(study.due && !dueBlocked) } : {}),
      pendingRead: { ...(s.pendingRead || {}), [job]: pendingRead },
      ...(backfill ? { backfill: { ...(s.backfill || {}), [job]: record } } : {}),
    }),
    env,
  )
  const reason = job === 'dream' && state.forgetSuggestions?.length ? 'queued memory suggestions' : sourceSignalDue ? 'approved source polling due in bot turn' : leadsDue ? 'open leads due for review' : research.length ? `${research.length} active goal(s) due for research` : study?.due && !dueBlocked ? 'due learning review' : changedGoals ? 'changed learning goal files' : backfill ? 'backfill' : bf ? 'after backfill' : activity <= watermark ? pendingCoverage ? 'unconsumed coverage' : 'forced' : 'new activity'
  return { run: true, sourceSignalDue, reason, mirrors, digest, activity, pending, pendingRead, ...(detached ? { inputs: { activity: pending, read: pendingRead, coverageBatch: digest.coverage } } : {}), sessions: sessionMetrics }

}

// A backfill window: "30d", "48h" or an ISO date. Returns the start in ms.
export function latestStudyCheckpoint(state) {
  // A blocked report can checkpoint its due input without a coverage commit.
  const runs = Object.values(state.healthRuns || {}).filter(run => run.key === 'study' && run.status !== 'failed' && run.inputProgress?.studyDueChecked).sort((a, b) => (b.started || 0) - (a.started || 0))
  return runs[0]?.inputProgress.studyDueChecked || state.studyDueChecked
}

export function parseSince(text, now = Date.now()) {
  const m = /^(\d{1,4})([dh])$/.exec(String(text).trim())
  if (m) return now - Number(m[1]) * (m[2] === 'd' ? 86400000 : 3600000)
  const t = Date.parse(text)
  if (Number.isFinite(t) && t < now) return t
  throw new Error(`bad --since: ${text} (use 30d, 48h or an ISO date)`)
}
