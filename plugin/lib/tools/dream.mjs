import { dreamForgetEnabled } from '../enroll-settings.mjs'
import { requireOwnerVoice } from '../suggestion-state.mjs'
import { validationError } from '../validation.mjs'
// Dreaming tools (R3, R5, R6, R7, R22, R29): user_update, dream_write and
// run_report. Each tool enforces its own rule. proposal_write lives in
// proposals.mjs.
import { createHash, randomUUID } from 'node:crypto'
import { readText, writeInHome } from '../files.mjs'
import { resolveWritable } from '../guard.mjs'
import { botShell, exactBotCommandLine, forgetArgs, forgetFactIssue } from '../platform.mjs'
import { botIdIn, localDate } from '../paths.mjs'
import { REFLECTION_FRAMING, normalizeUserFraming, ownerReflectionLines, writeReflection } from '../reflection.mjs'
import { reportBase, saveDayReport, pruneUpkeepReports } from '../reports.mjs'
import { readState, updateState } from '../state.mjs'
import { finishCoverageState, acknowledgeStudyReads, compactConsumedDigest, pendingCoverageState } from '../coverage.mjs'
import { studyInputs } from '../study-inputs.mjs'
import { importDreamDocument } from './reflection.mjs'
import { artifactSnapshot, completionCheck, jobHealth, healthKey, runInputs, retainHealthRuns, pruneClosedGoalHealth } from '../health.mjs'
import { researchProgress } from '../research.mjs'
import { deliveryCommand, linkDecisionGoal, enqueueDecision, enqueueLead, pendingDecisions, prepareDelivery, seedLeadInbox } from '../inbox.mjs'

export const DREAM_SECTIONS = ['Portrait of the owner', 'How to work with the owner', 'Current frictions', 'Relationship guidance', 'Interactions to repair']
export const CITATION = /\[(chat|item|memory|digest|journal|run):[^\]\s][^\]]*\]/
const DATE = /\b\d{4}-\d{2}-\d{2}\b/
const NONE = /^\s*(?:[-*]|\d+\.)\s*(none|none yet|nothing new)\.?\s*$/i
const HEADING = /^#{1,6}\s+\S/
const COMMENT = /^\s*<!--.*-->\s*$/
export const MESSAGE_KINDS = ['lead', 'proposal', 'repair']
export const JOB_NAMES = ['dream', 'study', 'goal-checkin', 'skill-review', 'inbox-delivery', 'memory-upkeep', 'relationships', 'ideas']

function str(v, name, max = 200000) {
  if (typeof v !== 'string' || !v.trim()) throw validationError(`${name} is required`)
  if (v.length > max) throw validationError(`${name} is too long`)
  return v
}

function today(now) {
  return localDate(now)
}

function checkDate(date, now) {
  if (date === undefined) return today(now)
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw validationError('date must be YYYY-MM-DD')
  if (date > today(now)) throw validationError('date is in the future')
  return date
}

// Split markdown into "## " sections. Returns Map(lowercased heading -> lines).
export function sections(md) {
  const map = new Map()
  let cur = null
  for (const line of md.split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) {
      cur = h[1].toLowerCase()
      map.set(cur, [])
    } else if (cur) {
      map.get(cur).push(line)
    }
  }
  return map
}

// Fixed framing lines USER.md may carry without a citation. They are the
// starter's own words, so a bot cannot slip a claim in as "framing".
export const USER_FRAMING = [
  ...REFLECTION_FRAMING,
]

// Every line with content is a claim and must cite its evidence: bullets,
// paragraphs, continuation lines and lines in any section. Only headings,
// blank lines, HTML comments, "- None." and the allowed framing lines pass
// without one.
export function uncitedClaims(lines, { needDate = false, allowed = [] } = {}) {
  return lines.filter((l) => {
    const t = l.trim()
    if (!t || HEADING.test(t) || COMMENT.test(t) || NONE.test(t) || allowed.includes(t)) return false
    return !CITATION.test(l) || (needDate && !DATE.test(l))
  })
}

export function validateDream(md, ownerLines = []) {
  const secs = sections(md)
  const missing = DREAM_SECTIONS.filter((s) => !secs.has(s.toLowerCase()))
  if (missing.length) throw validationError(`dream is missing sections: ${missing.join(', ')}`)
  const bad = uncitedClaims(md.split('\n'), { allowed: ownerLines })
  if (bad.length) throw validationError(`every claim needs a citation like [chat:<id> YYYY-MM-DD], [item:<n>] or [memory:<file>]. Uncited: ${bad.slice(0, 3).map(line => `line ${md.split('\n').indexOf(line) + 1}: ${line}`).join(' | ')}`)
}

export function validateUser(md, ownerLines = []) {
  md = normalizeUserFraming(md)
  if (!/^#\s+\S/m.test(md)) throw validationError('USER.md needs a top heading')
  if (!md.includes('USER-CORE.md')) throw validationError('USER.md must link to ~/.orca-goals/USER-CORE.md (R29)')
  const bad = uncitedClaims(md.split('\n'), { needDate: true, allowed: [...USER_FRAMING, ...ownerLines] })
  if (bad.length) throw validationError(`each claim needs a date and a source citation. Uncited: ${bad.slice(0, 3).map(line => `line ${md.split('\n').indexOf(line) + 1}: ${line}`).join(' | ')}`)
}

export function dreamTools({ bot, home, env = process.env, clock = () => new Date(), session = {} }) {
  const user_update = {
    name: 'user_update',
    description: 'Replace USER.md, your portrait of the owner. Every claim line needs a date and a source citation. It must link to ~/.orca-goals/USER-CORE.md and never contradict it.',
    inputSchema: { type: 'object', properties: { markdown: { type: 'string' } }, required: ['markdown'] },
    handler: ({ markdown }) => {
      const md = normalizeUserFraming(str(markdown, 'markdown'))
      validateUser(md, ownerReflectionLines(home, 'user', env))
      const result = writeReflection(home, 'user', md.endsWith('\n') ? md : md + '\n', env)
      return result
    },
  }

  const dream_write = {
    name: 'dream_write',
    description: `Write tonight's alignment dream to dreams/alignment/YYYY-MM-DD.md and replace latest.md. It needs these five "## " sections: ${DREAM_SECTIONS.join(', ')}. Every bullet cites its evidence, for example [chat:<id> 2026-11-30], [item:12] or [memory:memory/topic.md]. Use "- None." for an empty section.`,
    inputSchema: { type: 'object', properties: { markdown: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD, default today' } }, required: ['markdown'] },
    handler: ({ markdown, date }) => {
      const md = str(markdown, 'markdown')
      const d = checkDate(date, clock())
      validateDream(md, ownerReflectionLines(home, 'dream', env))
      const body = md.endsWith('\n') ? md : md + '\n'
      // Archive and import the outgoing dream before replacing it, so its
      // claims carry over in the structured store (reflection_update).
      const before = importDreamDocument(home, env, localDate(clock()))
      const previous = readText(resolveWritable(home, 'dreams/alignment/latest.md', env), '') || ''
      const unchanged = previous.replace(/^<!-- orca-goals: copy of [^\n]+ -->\n/, '') === body
      const result = writeReflection(home, 'dream', unchanged ? previous : `<!-- orca-goals: copy of ${d}.md -->\n${body}`, env)
      if (result.unchanged || result.superseded) return { ...result, written: [], ...(before.warning ? { warning: before.warning } : {}) }
      writeInHome(home, `dreams/alignment/${d}.md`, readText(resolveWritable(home, 'dreams/alignment/latest.md', env), '').replace(/^<!-- orca-goals: copy of [^\n]+ -->\n/, ''), env)
      // The published dream is committed; a failed import is retried by the
      // next dream_write or reflection_update and only reported here.
      let warning = before.warning
      try { warning = importDreamDocument(home, env, localDate(clock())).warning || warning } catch (err) { warning = `Dream written; its reflection store import is deferred: ${String(err.message).slice(0, 300)}` }
      return { ...result, written: [`dreams/alignment/${d}.md`, 'dreams/alignment/latest.md'], ...(warning ? { warning } : {}) }
    },
  }

  const run_report = {
    name: 'run_report',
    description: 'Finish a background run. Records your work, records Dream memory-removal notes by default (commands require the Dream forget setting), queues suggestions from other jobs for Dream, and persists other suggestions in the owner-decision inbox. Answer "send" means run the returned delivery command once; "hold" keeps the decision for the next permitted window. Only a confirmed item-ask receipt spends the daily notification slot. Never edit MEMORY.md files directly.',
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'string', enum: JOB_NAMES },
        goal: { type: 'string', description: 'goal slug (goal-checkin only)' },
        status: { type: 'string', enum: ['ok', 'blocked', 'failed'] },
        summary: { type: 'string' },
        coverage_batch: { type: 'string', description: 'Batch id from digest_read after all selected chunks have consumed receipts.' },
        no_change: { type: 'boolean', description: 'Explicitly confirm required artifacts need no update after reviewing the evidence.' },
        forget: { type: 'array', items: { type: 'string' }, description: 'exact MEMORY.md fact text that looks stale or wrong; Dream records these as notes unless Dream forget commands are enabled; other jobs queue suggestions for the next Dream run, never an owner question' },
        message: { type: 'object', properties: { goal: { type: ['string', 'null'], description: 'Goal for a newly created suggestion. Existing global cards remain references without changing their ownership or delivery.' }, kind: { type: 'string', enum: MESSAGE_KINDS }, subject: { type: 'string' }, body: { type: 'string' }, lead_id: { type: 'string' } } },
      },
      required: ['job', 'status', 'summary'],
    },
    handler: ({ job, goal, status, summary, forget, message, coverage_batch, no_change = false }) => {
      if (!JOB_NAMES.includes(job)) throw new Error(`unknown job: ${job}`)
      if (job === 'goal-checkin' && (typeof goal !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(goal))) throw new Error('goal-checkin reports need the goal slug')
      if (!['ok', 'blocked', 'failed'].includes(status)) throw validationError('status must be ok, blocked or failed')
      str(summary, 'summary', 20000)
      requireOwnerVoice(summary.trim().split('\n', 1)[0], 'summary')
      if (typeof message?.subject === 'string') requireOwnerVoice(message.subject, 'message.subject')
      const messageSummary = typeof message?.body === 'string' && message.body.trim().split('\n', 1)[0]
      if (messageSummary && !/^(?:>|[“"])/.test(messageSummary)) requireOwnerVoice(messageSummary, 'message summary')
      if (typeof no_change !== 'boolean') throw validationError('no_change must be boolean')
      const suggestionWarnings = []
      let messageGoal = job === 'goal-checkin' ? goal : message?.goal ?? undefined
      if (message && messageGoal !== undefined && (typeof messageGoal !== 'string' || !Object.hasOwn(readState(home, env).goals || {}, messageGoal))) {
        suggestionWarnings.push(`Suggestion skipped: unknown goal ${String(messageGoal)}.`)
        message = null
        messageGoal = null
      }
      const key = healthKey(job, goal)
      // A repeated report for a batch this session already committed (a
      // Copilot session can call run_report again after its final batch) is
      // idempotent: no new report section, no health change, and the run
      // keeps the result its real report earned.
      const repeat = coverage_batch && session.reportedBatches?.get(`${key}:${coverage_batch}`)
      if (repeat) {
        const current = readState(home, env).healthRuns?.[repeat.run]
        const ignored = (message ? 1 : 0) + (Array.isArray(forget) ? forget.length : 0)
        return { report: repeat.report, status: current?.status || repeat.status, already_reported: true, note: `Batch ${coverage_batch} was already reported; this report changed nothing${ignored ? ' and its suggestion and removals were not recorded' : ''}. Read the next batch with digest_read next:true, or end the run.`, message: 'none', forget: [] }
      }
      if (job === 'ideas' && message) throw validationError('Ideas does not accept a report message of any kind; use idea_write for active-goal proposals')
      const state = readState(home, env)
      const dreamCommands = job === 'dream' && dreamForgetEnabled(bot, home, env, state)
      // Repeats ignore new removals; fresh reports validate before any cleanup.
      if (dreamCommands) for (const fact of Array.isArray(forget) ? forget : []) {
        if (typeof fact !== 'string' || !fact.trim()) continue
        const reason = forgetFactIssue(fact, botIdIn(home), state.nodePath || process.execPath)
        if (reason) throw validationError(`Dream memory ${reason}; omit oversized facts and review them separately before retrying the report`)
      }
      const binding = session.reportContracts?.get(key)
      const inputId = binding || session.reportInputContracts?.get(key) || state.health?.[key]?.id
      const identified = binding || session.reportInputContracts?.has(key)
      const facts = identified ? state.healthRuns?.[inputId] || session.reportInputSnapshots?.get(key) : state.health?.[key]
      // A continuation report (a batch from digest_read next:true in the same
      // invocation) finds the binding closed by this session's own earlier
      // report. It stays verified only while that closed record is still the
      // one this session wrote; any other report on a closed binding remains
      // unverified.
      const closedHere = binding && session.closedContracts?.get(key)
      const continuation = Boolean(closedHere) && closedHere.id === binding && state.healthRuns?.[binding]?.finished === closedHere.finished && typeof coverage_batch === 'string' && session.continuationBatches?.has(`${job}:${coverage_batch}`) === true
      const unverifiedContext = session.reportContracts?.has(key) && !binding || binding && !continuation && !['awaiting_report', 'superseded'].includes(state.healthRuns?.[binding]?.status)
      const reportFacts = facts
      const inputs = facts?.inputs || state.healthRuns?.[inputId]?.inputs || runInputs(state, job)
      const reportId = inputId
      // A continuation proves its own batch: its required writes are checked
      // against the artifacts as the previous batch's report left them.
      const checkFacts = continuation && reportFacts ? { ...reportFacts, status: 'awaiting_report', artifacts: closedHere.artifacts ?? reportFacts.artifacts } : reportFacts
      // A Relationships continuation counts only memory writes made after the
      // previous batch's report, never the first batch's evidence.
      const memoryPrecheck = continuation ? ((session.relationshipMemoryWrites || 0) > (closedHere.memoryWrites || 0) ? reportFacts?.id : null) : session.relationshipMemoryPrecheck
      const verified = status === 'ok' && !unverifiedContext && completionCheck(home, job, goal, no_change, env, checkFacts ?? null, memoryPrecheck)
      const ownedCoverage = session.ownedCoverage?.has(coverage_batch) === true
      let ownOutcome
      if (status === 'ok' && coverage_batch && !finishCoverageState(readState(home, env), job, coverage_batch, session.coverageOwner, ownedCoverage).complete) throw new Error('read and consume every selected digest chunk before reporting this coverage batch complete')

      const studyReadChunks = new Set(session.readChunks || [])
      if (status !== 'ok') {
        for (const key of session.readChunks || []) if (key.startsWith(`${job}:`)) session.readChunks.delete(key)
        updateState(home, s => s.coverage ? ({ ...s, coverage: { ...s.coverage, runReceipts: Object.fromEntries(Object.entries(s.coverage.runReceipts || {}).map(([id, owners]) => [id, s.coverage.batches?.[id]?.job !== job ? owners : Object.fromEntries(Object.entries(owners).filter(([owner]) => owner !== session.coverageOwner))])), receipts: { ...(s.coverage.receipts || {}), [job]: Object.fromEntries(Object.entries(s.coverage.receipts?.[job] || {}).filter(([, r]) => r.owner !== session.coverageOwner)) } } }) : s, env)
      }
      const now = clock()
      const d = today(now)
      session.reportEffects ||= new Set()
      const effectId = value => `${job}:${goal || ''}:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
      const effects = []
      forget = (Array.isArray(forget) ? forget : []).filter(f => typeof f === 'string' && f.trim()).filter((fact, index, facts) => {
        if (facts.findIndex(candidate => candidate.trim() === fact.trim()) !== index) return false
        if (!coverage_batch) return true
        const id = effectId(['forget', fact])
        if (session.reportEffects.has(id)) return false
        effects.push(id)
        return true
      })
      if (message) {
        const id = effectId(['message', message.kind, message.lead_id || null, message.subject, message.body])
        if (coverage_batch && session.reportEffects.has(id)) message = null
        else effects.push(id)
      }
      // Memory-removal suggestions are the bot's own housekeeping, never an
      // owner decision. Only Dream may act; other jobs leave suggestions for it.
      seedLeadInbox(home, env, now)
      const forgets = dreamCommands ? forget.map(f => exactBotCommandLine(forgetArgs(f, botIdIn(home)), state.nodePath || process.execPath)) : []
      let suggestionEntry = null
      if (message) {
        if (!MESSAGE_KINDS.includes(message.kind)) throw validationError(`message.kind must be one of ${MESSAGE_KINDS.join(', ')}`)
        str(message.subject, 'message.subject', 200)
        str(message.body, 'message.body', 4000)
        const lead = readState(home, env).leads?.[message.lead_id || session.lastLeadId]
        const targetGoal = messageGoal
        const link = id => { const result = linkDecisionGoal(home, id, targetGoal, env); suggestionEntry = result; if (result.linkWarning) suggestionWarnings.push(result.linkWarning) }
        if (message.kind === 'lead' && lead) {
          const entry = enqueueLead(home, lead, env, now)
          suggestionEntry = entry
          if (targetGoal && entry) link(entry.id)
        } else if (message.kind === 'proposal' && session.lastProposalId) {
          suggestionEntry = readState(home, env).inbox?.[session.lastProposalId]
          if (targetGoal) link(session.lastProposalId)
        } else {
          const entry = enqueueDecision(home, { ...(job === 'goal-checkin' ? { goal } : message.goal ? { goal: message.goal } : {}), kind: message.kind, subject: message.subject, body: message.body }, env, now)
          suggestionEntry = entry
          if (entry.linkWarning) suggestionWarnings.push(entry.linkWarning)
        }
      }
      const muted = suggestionEntry?.source?.kind !== 'lead' && suggestionEntry?.goal && readState(home, env).goals?.[suggestionEntry.goal]?.muted
      const reservation = message ? prepareDelivery(home, env, now) : null
      const decision = reservation ? 'send' : message || pendingDecisions(home, env, now).length ? 'hold' : 'none'
      const send = reservation ? deliveryCommand(home, bot, reservation, env) : null



      const lines = [`# ${job}${job === 'goal-checkin' ? ` ${goal}` : ''} run ${d}`, '', `- status: ${status}`, `- no_change: ${no_change}`, `- finished: ${now.toISOString()}`, `- message: ${decision}${muted && reservation ? ' (own suggestion muted; delivering another queued decision)' : message ? ` (${message.kind}: ${message.subject})` : ''}`, '', '## Summary', '', summary.trim(), '']
      if (job === 'study') {
        const research = researchProgress(home, env, now)
        if (research.expected) lines.push('## Goal research coverage (read-only)', '', research.reason, '', ...research.outcomes.map(o => `- ${o.slug}: ${o.status}: ${o.reason}`), '')
      }
      if (suggestionWarnings.length) lines.push('## Suggestion references', '', ...suggestionWarnings.map(warning => `- ${warning}`), '')
      if (coverage_batch) lines.push(status === 'ok' ? '## Processed source coverage' : `## Not processed: report ${status}`, '', `Batch: ${coverage_batch}`, '')
      const expiry = state.coverage?.batches?.[coverage_batch]?.gaps?.find(g => g.reference === 'coverage:retention')
      if (expiry && !state.coverage?.retention?.reported?.includes(job)) lines.push('## Unavailable source history', '', expiry.reason, '')
      if (forget.length && job === 'dream') {
        const heading = dreamCommands ? 'Suggested MEMORY.md removals (Dream applies or drops these itself; the owner is not asked)' : 'MEMORY.md review notes (Tidy-up handles removals)'
        lines.push(`## ${heading}`, '', ...forget.flatMap((fact, index) => [
          `- Fact: ${JSON.stringify(fact)}`,
          ...(dreamCommands ? [`  Command (${botShell()}): \`${forgets[index]}\``] : []),
        ]), '')
      } else if (forget.length) {
        lines.push('## Suggested MEMORY.md removals (suggestions only for Dream to review; this job must not change MEMORY.md)', '', ...forget.map(fact => `- ${fact}`), '')
      }
      if (message && (decision === 'hold' || muted)) lines.push(muted ? '## Muted message (pending; delivery resumes on unmute)' : '## Held message', '', `${message.subject}: ${message.body}`, '')
      const base = reportBase(d, job, job === 'goal-checkin' ? goal : null)
      // One report per job per day (saveDayReport): each run's section goes on
      // top of the day's newest generated report, and this run's later
      // rewrites replace only its own section.
      const manual = reportFacts?.automationRun && reportFacts.metrics?.force === true
      const silent = !manual && job === 'memory-upkeep' && status === 'ok' && no_change && (!verified || verified === 'no_change') && !message && !forget.length
      let saved = null
      const saveReport = text => {
        if (silent) return
        saved = saveDayReport(home, { base, job, section: text, prior: saved, env })
      }
      saveReport(lines.join('\n'))
      let closedRun = null
      let queuedForgets = []
      let droppedForgets = []
      try {
        updateState(
          home,
          (s) => {
            const currentHealth = s.health?.[key]
            const live = !reportId || currentHealth?.id === reportId || currentHealth?.id === reportFacts?.replacesHealth && Boolean(currentHealth?.id) || (!['prechecking', 'awaiting_report'].includes(currentHealth?.status) && (reportFacts?.started || 0) >= (currentHealth?.started || 0))
            if (job === 'study' && status === 'blocked' && coverage_batch && !ownedCoverage && s.coverage?.jobs?.study?.pending !== coverage_batch) throw new Error('Study coverage changed before blocked report; retry')
            let next = { ...s, watermarks: { ...s.watermarks }, pendingActivity: { ...s.pendingActivity, [job]: inputs.activity }, pendingRead: { ...s.pendingRead, [job]: inputs.read }, pendingJobInputs: { ...s.pendingJobInputs, [job]: inputs.jobInputs }, ...(job === 'study' ? { pendingStudyDue: inputs.studyDue, pendingStudyLeads: inputs.studyLeads } : {}) }
            if (job !== 'dream' && forget.length) {
              const queued = [...(s.forgetSuggestions || [])]
              // This transform may retry after a concurrent state commit.
              queuedForgets = []
              droppedForgets = []
              for (const [index, fact] of forget.entries()) {
                const reason = forgetFactIssue(fact, botIdIn(home), s.nodePath || process.execPath) || (!queued.some(existing => existing.trim() === fact.trim()) && queued.length >= 128 ? 'Dream suggestion queue is full' : null)
                if (reason) { droppedForgets.push({ fact, index: index + 1, reason }); continue }
                const existing = queued.find(candidate => candidate.trim() === fact.trim())
                queuedForgets.push(existing ?? fact)
                if (existing === undefined) queued.push(fact)
              }
              next.forgetSuggestions = queued
              next.forgetSuggestionTokens = Object.fromEntries(queued.map(fact => [fact, s.forgetSuggestions?.includes(fact) ? s.forgetSuggestionTokens?.[fact] || randomUUID() : randomUUID()]))
            }
            if (job === 'dream' && status === 'ok' && session.forgetSuggestions) {
              next.forgetSuggestions = (s.forgetSuggestions || []).filter(fact => !session.forgetSuggestions.includes(fact) || session.forgetSuggestionTokens?.[fact] !== s.forgetSuggestionTokens?.[fact])
              next.forgetSuggestionTokens = Object.fromEntries(next.forgetSuggestions.map(fact => [fact, s.forgetSuggestionTokens?.[fact]]))
            }
            let advanceLegacy = true
            if (status === 'ok' && coverage_batch) {
              const result = finishCoverageState(next, job, coverage_batch, session.coverageOwner, ownedCoverage)
              if (!result.complete) throw new Error('read and consume every selected digest chunk before reporting this coverage batch complete')
              next = result.state
              advanceLegacy = result.advanced
            }
            const dueReviewBlock = job === 'study' && status === 'blocked' && coverage_batch && next.pendingStudyDue === true && !session.toolErrors
            if (dueReviewBlock) next = acknowledgeStudyReads(next, coverage_batch, studyReadChunks, ownedCoverage)
            if ((status === 'ok' || dueReviewBlock) && advanceLegacy && next.pendingActivity[job]) {
              next.watermarks[job] = Math.max(next.watermarks[job] || 0, next.pendingActivity[job])
              delete next.pendingActivity[job]
              // Which chats at the watermark's edge this run already read
              // (precheck's pendingRead), so the next digest skips them.
              const pr = inputs.read || null
              next.readAt = { ...(s.readAt || {}), [job]: (s.watermarks?.[job] || 0) > (inputs.activity || 0) ? s.readAt?.[job] : pr }
              next.pendingRead = { ...(s.pendingRead || {}) }
              delete next.pendingRead[job]
            }
            if (job === 'study' && (status === 'ok' || status === 'blocked' && !session.toolErrors) && next.pendingStudyLeads) {
              next.studyLeadsChecked = next.pendingStudyLeads
              delete next.pendingStudyLeads
            }
            let studyBlocked = false
            let studyDueChecked
            if (advanceLegacy && next.pendingJobInputs?.[job]) {
              if (status === 'ok') next.jobInputs = { ...next.jobInputs, [job]: next.pendingJobInputs[job] }
              if (job === 'study' && ['ok', 'blocked'].includes(status) && (status !== 'blocked' || !session.toolErrors)) {
                const current = studyInputs(home, env, now)
                studyBlocked = current.due
                studyDueChecked = { fingerprint: current.dueFingerprint, goalFingerprint: next.pendingJobInputs[job], blocked: studyBlocked }
                next.studyDueChecked = studyDueChecked
              }
              next.pendingJobInputs = { ...next.pendingJobInputs }
              delete next.pendingJobInputs[job]
              if (job === 'study') delete next.pendingStudyDue
            }
            if (job === 'skill-review' && status === 'ok') next.workReviewed = [...new Set([...(next.workReviewed || []), ...(session.workReadIds || [])])].filter(id => next.workEvidence?.[id]).slice(-512)
            const metrics = { ...(reportFacts?.metrics || next.health?.[key]?.metrics || {}) }
            if (status === 'ok' && coverage_batch && advanceLegacy) {
              const batch = next.coverage.batches[coverage_batch]
              Object.assign(metrics, { coverageBatch: batch.id, omittedFrom: batch.backlog.oldest, backlogCharacters: batch.backlog.characters, oldestUnread: batch.backlog.oldest, oldestUnreadBasis: batch.backlog.oldestBasis })
            }
            const research = job === 'study' ? researchProgress(home, env, now, next) : null
            if (research?.expected) Object.assign(metrics, { researchActive: research.active, researchReviewed: research.reviewed, researchRemaining: research.remaining, researchBlocked: research.blocked })
            const budgetDeferred = research && session.researchDay === localDate(now) && session.researchAttempted?.size >= 20 ? research.outcomes.filter(g => g.status === 'deferred' && !session.researchAttempted.has(g.slug)).length : 0
            if (research?.expected) metrics.researchBudgetDeferred = budgetDeferred
            const unreadBacklog = pendingCoverageState(next, job)
            if (unreadBacklog) metrics.unreadBacklog = true
            else delete metrics.unreadBacklog
            const healthStatus = status !== 'ok' ? status : unverifiedContext ? 'unverified' : reportFacts?.inputGap ? 'history_gap' : reportFacts?.sourceSignalDeferred ? 'history_gap' : research?.expected && research.remaining ? research.blocked ? 'blocked' : budgetDeferred === research.remaining ? 'unread_backlog' : 'unverified' : research?.expected && research.blocked ? 'blocked' : !verified && !no_change ? 'unverified' : studyBlocked ? 'blocked' : unreadBacklog ? 'unread_backlog' : !verified ? 'no_change' : verified
            const completed = { ...(reportFacts || next.health?.[key] || { started: now.getTime() }), finished: now.getTime(), status: healthStatus, reason: research?.expected && (research.remaining || research.blocked) ? `${research.reason} ${summary.trim()}` : summary.trim(), report: saved?.rel ?? null, metrics, inputProgress: { committed: status === 'ok' || Boolean(dueReviewBlock), watermark: inputs.activity, studyDueChecked, jobInputs: next.jobInputs?.[job] }, retries: session.toolRetries || session.toolErrors || 0 }
            if (!live) {
              // Only the run's completed input progress is shared. A newer run
              // retains its pending work and live health.
              next.pendingActivity = s.pendingActivity
              next.pendingRead = s.pendingRead
              next.pendingJobInputs = s.pendingJobInputs
              const newerCheckpoint = Object.values(s.healthRuns || {}).some(run => run.key === key && run.inputProgress?.committed && (run.started || 0) > (reportFacts?.started || 0))
              if (job === 'study') {
                next.pendingStudyDue = s.pendingStudyDue
                next.pendingStudyLeads = s.pendingStudyLeads
                if (newerCheckpoint) {
                  next.studyDueChecked = s.studyDueChecked
                  next.studyLeadsChecked = s.studyLeadsChecked
                  next.jobInputs = s.jobInputs
                }
              }
              ownOutcome = healthStatus
            }
            // Only the report that really closed an open binding, or a valid
            // continuation of it, owns the closure for later batches.
            closedRun = binding && completed.id === binding && !unverifiedContext && (continuation || ['awaiting_report', 'superseded'].includes(s.healthRuns?.[binding]?.status)) ? { id: binding, finished: completed.finished } : null
            return pruneClosedGoalHealth({ ...next, ...(completed.id ? { healthRuns: retainHealthRuns({ ...next.healthRuns, [completed.id]: { ...completed, key } }) } : {}), health: live ? { ...(next.health || {}), [key]: completed } : s.health })
          },
          env,
        )
      } catch (err) {
        if (reservation) {
          try { updateState(home, s => s.deliveryReservation?.token === reservation.token ? { ...s, deliveryReservation: null } : s, env) } catch {}
        }
        try { saveReport(lines.join('\n').replace('- status: ok', '- status: failed').replace('## Processed source coverage', '## Uncommitted source coverage') + `\n\nCoverage commit failed: ${err.message}\n`) } catch {}
        throw err
      }

      if (job === 'dream' && status === 'ok') session.forgetSuggestions = []
      session.closedContracts ||= new Map()
      if (closedRun) session.closedContracts.set(key, { ...closedRun, artifacts: artifactSnapshot(home, job, env), memoryWrites: session.relationshipMemoryWrites || 0 })
      else session.closedContracts.delete(key)
      // A continuation batch authorizes one committed report.
      if (coverage_batch) session.continuationBatches?.delete(`${job}:${coverage_batch}`)
      const outcome = ownOutcome || jobHealth(home, key, null, env, now.getTime())?.status
      // The run is committed: a report rewrite problem is only a warning and
      // never asks for a retry.
      let reportWarning = null
      const forgetWarnings = droppedForgets.map(({ index, reason }) => `Memory suggestion ${index} not queued: ${reason}. Dropped this suggestion; report progress is committed. Do not retry the report for this warning.`)
      if (forgetWarnings.length) lines.push('## Memory suggestion warnings', '', ...forgetWarnings.map(warning => `- ${warning}`), '')
      const unread = status === 'ok' && pendingCoverageState(readState(home, env), job)
      if (unread || forgetWarnings.length) {
        try { saveReport((unread ? lines.join('\n').replace('- status: ok', `- status: ${outcome}`) : lines.join('\n')) + (unread ? '\nUnread digest input remains for continuation.\n' : '')) }
        catch (err) { reportWarning = `Run committed; its report update failed: ${String(err.message).slice(0, 300)}` }
      }
      // Recorded after the backlog rewrite, which can move the section to a
      // new file, so a repeat returns the final report path.
      if (status === 'ok' && coverage_batch) {
        const run = reportFacts?.id || readState(home, env).health?.[key]?.id || null
        session.reportedBatches ||= new Map()
        session.reportedBatches.set(`${key}:${coverage_batch}`, { report: saved?.rel ?? null, run, status: outcome })
      }
      if (status === 'ok' && coverage_batch) {
        try { compactConsumedDigest(home, job, coverage_batch, env) } catch { /* Retention is best effort after the committed report. */ }
      }
      const retention = pruneUpkeepReports(home, env, now)
      if (coverage_batch) for (const id of effects) session.reportEffects.add(id)
      session.toolErrors = 0
      session.toolRetries = 0
      return { report: saved?.rel ?? null, status: outcome, ...(retention.warning ? { health_note: retention.warning } : {}), ...(reportWarning ? { report_warning: reportWarning } : {}), message: decision, ...(suggestionWarnings.length ? { suggestion_warnings: suggestionWarnings } : {}), ...(muted ? { delivery_muted: true } : {}), ...(send ? { ...send, deliveryToken: reservation.token } : {}), forget: forgets, ...(forgets.length ? { forget_shell: botShell(), forget_facts: forget } : {}), ...(job !== 'dream' && forget.length ? { forget_suggestions: queuedForgets, ...(droppedForgets.length ? { forget_dropped: droppedForgets, forget_warnings: forgetWarnings } : {}), forget_note: 'Accepted suggestions queued for the next Dream to review. This job must not change MEMORY.md or ask the owner about memory changes.' } : {}), ...(forgets.length ? { forget_note: 'These are for you, not the owner. A successful Dream report acknowledges review of the received queue before these commands run; suggestions may be dropped and commands remain in the Markdown report. After a failed or blocked report, do not execute these commands: complete a successful Dream review first. Recheck each line against MEMORY.md and your evidence; run the command once if the line is clearly stale or wrong, otherwise drop it. Never ask the owner about memory changes.' } : {}) }
    },
  }

  return [user_update, dream_write, run_report]
}

