import { launchOf, parseAgentModels } from './jobs.mjs'
import { readState } from './state.mjs'
import { jobHealth } from './health.mjs'

const TERMINAL = ['dispatch_failed', 'completed', 'succeeded', 'success', 'failed', 'timed_out']
const SUCCESS = ['completed', 'succeeded', 'success']
const MODEL_CHAR = 'A-Za-z0-9_:/@\\-'
const WORD_CHAR = 'A-Za-z0-9_/@\\-'

// The selected ID as a whole token: `gpt-5` must not match `gpt-5.1`, and
// `claude-sonnet-5.5` must not match `claude-sonnet-5.5S`. A trailing period
// or colon that ends a sentence still counts as a boundary.
export function namesModel(error, model) {
  const escaped = model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![${MODEL_CHAR}.])${escaped}(?![${WORD_CHAR}]|[.:][${WORD_CHAR}])`).test(error)
}

function runTime(run) {
  const t = run?.precheckResult?.completedAt ?? run?.startedAt ?? run?.createdAt
  return typeof t === 'number' ? t : Date.parse(t) || 0
}

// The newest terminal run. Orca lists newest first today; ordering by time
// keeps this right if a host lists oldest first.
function latestTerminal(history) {
  const rows = (history || []).map((run, index) => ({ run, index })).filter(({ run }) => TERMINAL.includes(run?.status))
  rows.sort((a, b) => runTime(b.run) - runTime(a.run) || a.index - b.index)
  return rows[0]?.run || null
}

// Provider catalogs differ by host. A known model rejection is actionable
// evidence: warn before applying it to any more jobs rather than guessing a replacement.
// The evidence must name the model selected now, and it is void once any job
// of this bot launching that model has dispatched successfully since.
export async function rejectedAgentModel({ home, agent, settings, orca, automations, botId, env, recordFailures = false }) {
  const selected = parseAgentModels(settings.agentModels)[agent]?.model
  if (!selected) return null
  const state = readState(home, env)
  const ours = automations.filter(a => a.bot?.botId === botId && a.name?.startsWith('orca-goals: '))
  const histories = await Promise.all(ours.map(async automation => {
    if (!orca.automationRuns) return null
    try { return await orca.automationRuns(automation.id) } catch { return null /* Retain persisted rejection evidence when history is unavailable. */ }
  }))
  const latest = histories.map(latestTerminal)
  let acceptedAt = -Infinity
  ours.forEach((automation, i) => {
    const launch = launchOf(automation, state.jobSettings?.[automation.name.slice('orca-goals: '.length)])
    if (SUCCESS.includes(latest[i]?.status) && launch.model === selected && (!launch.agent || launch.agent === agent)) acceptedAt = Math.max(acceptedAt, runTime(latest[i]))
  })
  for (const [i, automation] of ours.entries()) {
    const key = automation.name.slice('orca-goals: '.length)
    const run = latest[i]
    if (run && run.status !== 'dispatch_failed') continue
    const saved = state.health?.[key]
    const failure = run || (saved?.dispatchFailed ? { error: saved.reason, startedAt: saved.started } : null)
    const error = typeof failure?.error === 'string' ? failure.error : failure?.error?.message
    if (!error || !namesModel(error, selected) || !/model/i.test(error) || !/invalid|unknown|unsupported|reject|not .*models?|not .*available|not .*accept/i.test(error)) continue
    if (runTime(failure) <= acceptedAt) continue
    if (run && recordFailures) jobHealth(home, key, run, env)
    return `agentModels for ${agent} requests ${selected}, which already failed dispatch: ${error}. Launch updates are held; correct the setting or verify the model with this agent before retrying.`
  }
  return null
}

// A held launch update is a warning about the owner's setting, not a failure
// of the plugin; callers log it apart from errors.
export function modelHoldError(warning) {
  return Object.assign(new Error(warning), { code: 'model_hold' })
}
