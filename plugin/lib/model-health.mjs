import { launchOf, parseAgentModels } from './jobs.mjs'
import { readState, updateState } from './state.mjs'
import { jobHealth } from './health.mjs'

const TERMINAL = ['dispatch_failed', 'completed', 'succeeded', 'success', 'failed', 'timed_out']
const SUCCESS = ['completed', 'succeeded', 'success']
const LEAD_CHAR = 'A-Za-z0-9_@\\-'
const WORD_CHAR = 'A-Za-z0-9_/@\\-'
const HISTORY_READS = 3

// The selected ID as a whole token: `gpt-5` must not match `gpt-5.1`, and
// `claude-sonnet-5.5` must not match `claude-sonnet-5.5S`. A `model:` label
// or a `provider/` prefix before it, and a trailing period or colon that ends
// a sentence after it, still count as boundaries.
export function namesModel(error, model) {
  const escaped = model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![${LEAD_CHAR}.])${escaped}(?![${WORD_CHAR}]|[.:][${WORD_CHAR}])`).test(error)
}

// When the run launched; 0 when the row carries no time.
function runTime(run) {
  const t = run?.dispatchedAt ?? run?.precheckResult?.completedAt ?? run?.startedAt ?? run?.createdAt
  return typeof t === 'number' ? t : Date.parse(t) || 0
}

// Run history is one CLI call per automation; read a few at a time.
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const lane = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i) } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return out
}

// Orca run rows do not record the model a run used. A success proves the
// selected model only when orca-goals recorded that model for the job before
// the run launched and Orca still lists the same launch, so an owner edit made
// in Orca after the run cannot turn an older success into evidence.
function acceptedSince(automation, record, since, history, selected, agent) {
  const launch = launchOf(automation, record)
  if (!launch.listed || record?.model !== selected || launch.model !== selected || since?.model !== selected || typeof since?.at !== 'number') return -Infinity
  if ([record.agent, launch.agent, since.agent].some(a => a && a !== agent)) return -Infinity
  let newest = -Infinity
  for (const run of history || []) {
    const at = runTime(run)
    if (SUCCESS.includes(run?.status) && at > since.at) newest = Math.max(newest, at)
  }
  return newest
}

// The newest terminal run. Orca lists newest first today; ordering by time
// keeps this right if a host lists oldest first.
function latestTerminal(history) {
  const rows = (history || []).map((run, index) => ({ run, index })).filter(({ run }) => TERMINAL.includes(run?.status))
  rows.sort((a, b) => runTime(b.run) - runTime(a.run) || a.index - b.index)
  return rows[0]?.run || null
}

// Jobs recorded by an older plugin, and jobs that are already converged, emit
// no launch step, so nothing else would ever record launchSince for them.
// Stamp it now for each job whose launch Orca lists and that matches what
// orca-goals recorded; only runs after this moment can then prove the model.
// This writes plugin state only, never a job or an owner setting.
export function seedLaunchSince({ home, automations, botId, env, now = Date.now() }) {
  const current = (since, record) => typeof since?.at === 'number' && (since.model ?? null) === (record.model ?? null) && (since.agent ?? null) === (record.agent ?? null)
  const due = st => automations.flatMap(a => {
    if (a.bot?.botId !== botId || !a.name?.startsWith('orca-goals: ')) return []
    const key = a.name.slice('orca-goals: '.length)
    const record = st.jobSettings?.[key]
    if (!record || current(st.launchSince?.[key], record)) return []
    const live = launchOf(a, record)
    if (!live.listed || (live.model ?? null) !== (record.model ?? null) || (live.agent ?? null) !== (record.agent ?? null)) return []
    return [[key, { agent: record.agent ?? null, model: record.model ?? null, at: now }]]
  })
  if (!due(readState(home, env)).length) return false
  updateState(home, st => ({ ...st, launchSince: { ...st.launchSince, ...Object.fromEntries(due(st)) } }), env)
  return true
}

// Provider catalogs differ by host. A known model rejection is actionable
// evidence: warn before applying it to any more jobs rather than guessing a replacement.
// The evidence must name the model selected now, and it is void once any job
// of this bot verifiably launching that model has succeeded strictly later.
export async function rejectedAgentModel({ home, agent, settings, orca, automations, botId, env, recordFailures = false }) {
  const selected = parseAgentModels(settings.agentModels)[agent]?.model
  if (!selected) return null
  const state = readState(home, env)
  const ours = automations.filter(a => a.bot?.botId === botId && a.name?.startsWith('orca-goals: '))
  const histories = await mapLimited(ours, HISTORY_READS, async automation => {
    if (!orca.automationRuns) return null
    try { return await orca.automationRuns(automation.id) } catch { return null /* Retain persisted rejection evidence when history is unavailable. */ }
  })
  const latest = histories.map(latestTerminal)
  let acceptedAt = -Infinity
  ours.forEach((automation, i) => {
    const key = automation.name.slice('orca-goals: '.length)
    acceptedAt = Math.max(acceptedAt, acceptedSince(automation, state.jobSettings?.[key], state.launchSince?.[key], histories[i], selected, agent))
  })
  for (const [i, automation] of ours.entries()) {
    const key = automation.name.slice('orca-goals: '.length)
    const run = latest[i]
    if (run && run.status !== 'dispatch_failed') continue
    const saved = state.health?.[key]
    const failure = run || (saved?.dispatchFailed ? { error: saved.reason, startedAt: saved.started } : null)
    const error = typeof failure?.error === 'string' ? failure.error : failure?.error?.message
    if (!error || !namesModel(error, selected) || !/model/i.test(error) || !/invalid|unknown|unsupported|reject|not .*models?|not .*available|not .*accept/i.test(error)) continue
    const failedAt = runTime(failure)
    if (failedAt > 0 && acceptedAt > failedAt) continue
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
