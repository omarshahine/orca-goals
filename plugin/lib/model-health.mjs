import { parseAgentModels } from './jobs.mjs'
import { readState } from './state.mjs'
import { jobHealth } from './health.mjs'

// Provider catalogs differ by host. A known model rejection is actionable
// evidence: warn before applying it to any more jobs rather than guessing a replacement.
export async function rejectedAgentModel({ home, agent, settings, orca, automations, botId, env, recordFailures = false }) {
  const selected = parseAgentModels(settings.agentModels)[agent]?.model
  if (!selected) return null
  const state = readState(home, env)
  for (const automation of automations.filter(a => a.bot?.botId === botId && a.name?.startsWith('orca-goals: '))) {
    const key = automation.name.slice('orca-goals: '.length)
    let history = null
    if (orca.automationRuns) {
      try { history = await orca.automationRuns(automation.id) } catch { /* Retain persisted rejection evidence when history is unavailable. */ }
    }
    const latest = history?.find(run => ['dispatch_failed', 'completed', 'succeeded', 'success', 'failed', 'timed_out'].includes(run.status))
    if (latest && latest.status !== 'dispatch_failed') continue
    const saved = state.health?.[key]
    const failure = latest || (saved?.dispatchFailed ? { error: saved.reason } : null)
    const error = typeof failure?.error === 'string' ? failure.error : failure?.error?.message
    if (!error || !error.includes(selected) || !/model/i.test(error) || !/invalid|unknown|unsupported|reject|not .*models?|not .*available|not .*accept/i.test(error)) continue
    if (latest && recordFailures) jobHealth(home, key, latest, env)
    return `agentModels for ${agent} requests ${selected}, which already failed dispatch: ${error}. Launch updates are held; correct the setting or verify the model with this agent before retrying.`
  }
  return null
}
