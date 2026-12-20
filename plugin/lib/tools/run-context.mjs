import { existingWork, workSummary } from '../existing-work.mjs'
import { dreamForgetEnabled } from '../enroll-settings.mjs'
import { forgetFactIssue } from '../platform.mjs'
import { botIdIn } from '../paths.mjs'
import { readdirSync, statSync } from 'node:fs'
import { isLiveRun } from '../run-status.mjs'
import { validationError } from '../validation.mjs'
import { signalDue } from '../source-signals.mjs'
import { randomUUID } from 'node:crypto'
// Bind report evidence to a real automation invocation, never a caller-supplied id.
import { readState, updateState } from '../state.mjs'
import { readJson, removeInHome } from '../files.mjs'
import { join } from 'node:path'
import { defaultOrca } from '../approval.mjs'
import { SIGNAL_JOBS } from '../source-signals.mjs'
import { JOBS, runPrecheck } from '../precheck.mjs'
import { healthKey, artifactSnapshot, runInputs, retainHealthRuns, runCorrelationPath } from '../health.mjs'

export function runContextTools({ bot, home, env = process.env, session = {}, orca = null, clock = () => new Date() }) {
  session.reportContracts ||= new Map()
  session.reportInputContracts ||= new Map()
  session.reportInputSnapshots ||= new Map()
  return [{
    name: 'run_context',
    description: 'Before doing background work, bind run_report to this automation invocation and its artifact baseline. Supply the job and goal slug when applicable. Includes a warning when launch history cannot be verified; never infer an invocation from shared health.',
    inputSchema: { type: 'object', properties: { job: { type: 'string', enum: JOBS }, goal: { type: 'string' } }, required: ['job'] },
    handler: async ({ job, goal }) => {
      if (!JOBS.includes(job) || job === 'goal-checkin' && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(goal || '')) throw validationError('valid job and goal slug required')
      const key = healthKey(job, goal)
      const suggestionState = job === 'dream' ? readState(home, env) : {}
      const suggestions = [...(suggestionState.forgetSuggestions || [])]
      if (job === 'dream') { session.forgetSuggestions = suggestions; session.forgetSuggestionTokens = { ...suggestionState.forgetSuggestionTokens } }
      const dreamCommands = job === 'dream' && dreamForgetEnabled(bot, home, env, suggestionState)
      const unavailable = (dreamCommands ? suggestions : []).map(fact => ({ fact, reason: forgetFactIssue(fact, botIdIn(home), suggestionState.nodePath || process.execPath) })).filter(entry => entry.reason)
      const usable = suggestions.filter(fact => !unavailable.some(entry => entry.fact === fact))
      const unavailableNote = unavailable.length ? 'Facts listed in forget_unavailable cannot produce a bounded command: review them separately, omit them from run_report forget, and acknowledge dropping them with the successful snapshot review. ' : ''
      const queuedReview = suggestions.length ? { forget_suggestions: usable, ...(unavailable.length ? { forget_unavailable: unavailable } : {}), forget_note: `Review these queued suggestions against MEMORY.md and evidence. ${unavailableNote}Include only clearly stale exact facts in run_report forget; omit the rest. A successful Dream report acknowledges this snapshot. Never ask the owner.` } : {}

      const handoff = job === 'dream' ? { memory_removal_mode: dreamCommands ? 'commands' : 'notes', ...queuedReview } : {}

      if (['study', 'dream', 'ideas'].includes(job)) {
        try { handoff.existing_work = workSummary(await existingWork({ home, env, orca: orca || defaultOrca(env), now: clock() })) }
        catch (error) { handoff.coverage_warning = error.message }
      }
      const warning = detail => {
        const current = readState(home, env).health?.[key]
        if (current?.id) { session.reportInputContracts.set(key, current.id); session.reportInputSnapshots.set(key, { ...current, inputs: readState(home, env).healthRuns?.[current.id]?.inputs || runInputs(readState(home, env), job) }) }
        session.reportContracts.set(key, null); return { ...handoff, warning: `${detail}; report completion cannot be verified against an invocation snapshot.` } }
      const bound = session.reportContracts.get(key)
      if (bound) {
        const gap = readState(home, env).healthRuns?.[bound]?.inputGap || session.reportInputSnapshots.get(key)?.inputGap
        return { ...handoff, precheck_id: bound, ...(gap ? { warning: gap } : {}) }
      }
      if (!env.ORCA_AGENT_SESSION_ID) return warning('Orca session identity unavailable')
      const cli = orca || defaultOrca(env)
      const botId = readJson(join(home, 'bot.json'), {}).id
      let run
      let history = []
      let automationId
      try {
        const automation = (await cli.listAutomations()).find(a => a.bot?.botId === botId && a.name === `orca-goals: ${key}`)
        if (!automation) return warning('Automation unavailable')
        automationId = automation.id
        for (let attempt = 0; attempt < 3; attempt++) {
          const runs = await cli.automationRuns(automation.id)
          history = runs || []
          if (runs === null) return warning('Automation history unsupported')
          run = runs?.find(r => r.automationId === automation.id && r.chatSessionId === env.ORCA_AGENT_SESSION_ID && isLiveRun(r))
          if (run) break
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100))
        }
      } catch { return warning('Automation history unavailable') }
      if (!run || !['scheduled', 'manual', 'event'].includes(run.trigger)) return warning('No matching live automation invocation')
      let state = readState(home, env)
      let id
      let inputGap
      if (run.trigger === 'manual') {
        id = Object.entries(state.healthRuns || {}).find(([, facts]) => facts.key === key && facts.automationRun === run.id)?.[0]
        if (!id) {
          let receipt = readJson(join(home, runCorrelationPath(run.id)))
          const markerCache = new Map()
          const readMarker = path => {
            try {
              const stat = statSync(path)
              const signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
              if (markerCache.get(path)?.signature === signature) return markerCache.get(path).value
              const value = readJson(path)
              markerCache.set(path, { signature, value })
              return value
            } catch { markerCache.delete(path); return null }
          }
          const pending = () => {
            const live = marker => { const age = Date.now() - marker?.at; return age >= 0 && age < 60000 }
            if (live(readMarker(join(home, runCorrelationPath(`pending:${automationId}`))))) return true
            let files
            try { files = readdirSync(join(home, 'mind/run-correlations')) } catch (error) { if (error.code === 'ENOENT') return false; throw error }
            return files.filter(file => /^[a-f0-9]{64}\.json$/.test(file)).some(file => {
              const marker = readMarker(join(home, 'mind/run-correlations', file))
              return marker?.automationId === automationId && live(marker)
            })
          }
          for (let attempt = 0; !receipt && pending() && attempt < 50; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 100))
            receipt = readJson(join(home, runCorrelationPath(run.id)))
          }
          state = readState(home, env)
          id = Object.entries(state.healthRuns || {}).find(([, facts]) => facts.key === key && facts.automationRun === run.id)?.[0]
          if (!id && !receipt && pending()) return warning('Panel dispatch correlation is still pending; retry run_context')
          const original = state.healthRuns?.[receipt?.precheck] || receipt?.facts
          if (receipt?.run === run.id && receipt.key === key && original?.key === key && original.metrics?.force === true) {
            id = receipt.precheck
            updateState(home, s => ({ ...s, healthRuns: { ...s.healthRuns, [id]: { ...original, ...s.healthRuns?.[id], automationRun: run.id } } }), env)
            state = readState(home, env)
            try { removeInHome(home, runCorrelationPath(run.id), env) } catch { /* The persisted state binding is sufficient. */ }
          }
        }
        const upkeepSetting = { 'memory-upkeep': 'memoryUpkeep', relationships: 'relationshipUpkeep', ideas: 'ideasUpkeep' }[job]
        if (!id && (['dream', 'study', 'skill-review'].includes(job) || job === 'memory-upkeep' && state.memoryUpkeep?.enabled !== false || SIGNAL_JOBS.includes(job) && state.sourceSignals?.enabled && state[upkeepSetting]?.enabled !== false)) {
          const fresh = await runPrecheck({ bot, job, home, orca: cli, env, now: clock(), force: true, detached: true })
          if (!fresh.run) {
            if (!['dream', 'study', 'skill-review', 'memory-upkeep'].includes(job)) throw new Error(`manual source precheck did not run: ${fresh.reason}`)
            inputGap = `Fresh manual inputs were not collected: ${fresh.reason}; using a local artifact snapshot. Do not claim unread chats were reviewed.`
          } else {
            id = fresh.precheck.id
            updateState(home, s => ({ ...s, healthRuns: { ...s.healthRuns, [id]: { ...s.healthRuns[id], automationRun: run.id } } }), env)
          }
          state = readState(home, env)
        }
        if (!id) {
          id = randomUUID()
          const facts = { id, key, artifactVersion: 2, started: Date.now(), status: 'awaiting_report', ...(inputGap ? { inputGap } : {}), artifacts: artifactSnapshot(home, job, env), inputs: runInputs(state, job), automationRun: run.id, metrics: { force: true, sourceSignalDue: signalDue(home, job, env, clock(), true), sourceSignalCheckAt: clock().getTime() } }
          updateState(home, s => ({ ...s, healthRuns: retainHealthRuns({ ...s.healthRuns, [id]: facts }) }), env)
          state = readState(home, env)
        }
        // Replace an old pending health row only with terminal history proof.
        // A live scheduled run, or one whose history is unavailable, keeps its health.
        const shared = state.health?.[key]
        if (shared?.id && shared.id !== id && ['prechecking', 'awaiting_report'].includes(shared.status)) {
          const previous = history.find(row => {
            if (state.healthRuns?.[shared.id]?.automationRun === row.id) return true
            try { return JSON.parse(row.precheckResult?.stdout?.trim().split('\n').at(-1)).precheck?.id === shared.id } catch { return false }
          })
          if (previous && ['completed', 'succeeded', 'success', 'failed', 'dispatch_failed', 'timed_out', 'skipped_precheck', 'cancelled'].includes(previous.status)) {
            updateState(home, s => ({ ...s, healthRuns: { ...s.healthRuns, [id]: { ...s.healthRuns[id], replacesHealth: shared.id } } }), env)
            state = readState(home, env)
          }
        }
        session.detachedCoverageJobs ||= new Set()
        session.detachedCoverageJobs.add(job)
        session.sourceSignalManualRun = run.id
        const batch = state.healthRuns?.[id]?.inputs?.coverageBatch
        if (batch && ['dream', 'study', 'skill-review'].includes(job)) { session.selectedCoverage ||= new Map(); session.selectedCoverage.set(job, batch) }
      } else {
        try { id = JSON.parse(run.precheckResult?.stdout?.trim().split('\n').at(-1)).precheck?.id } catch {}
      }
      const facts = state.healthRuns?.[id]
      if (!facts || facts.key !== key || !['awaiting_report', 'superseded'].includes(facts.status)) return warning('Invocation snapshot unavailable or already reported')
      session.reportContracts.set(key, id)
      session.reportInputContracts.set(key, id)
      session.reportInputSnapshots.set(key, facts)
      return { ...handoff, precheck_id: id, ...(facts.inputGap ? { warning: facts.inputGap } : {}) }
    },
  }]
}
