// Automation specs for every orca-goals job (R19, R21, KTD9). enroll/reconcile
// and the goal tools build the same spec, so a check-in job the bot creates in
// chat is exactly the one reconcile would create.
import { HOST, commandString, pathFor, resolveNode } from './platform.mjs'
import { botIdIn, jobName } from './paths.mjs'
import { botArgs, botIdArgs, orcaBotArgs } from './bot-names.mjs'

// Claude reading jobs use the cheaper model; judgment jobs use Opus.
export const JOB_SETTINGS = {
  dream: 'dream', study: 'study', 'skill-review': 'skillReview',
  'memory-upkeep': 'memoryUpkeep', relationships: 'relationships',
  ideas: 'ideas', 'inbox-delivery': 'inboxDelivery', 'goal-checkin': 'goalCheckin',
}
export const JOB_DEFAULTS = Object.fromEntries(Object.entries(JOB_SETTINGS).map(([job, key]) => {
  const reading = ['memory-upkeep', 'relationships', 'inbox-delivery'].includes(job)
  return [key, { model: reading ? 'claude-sonnet-5-5' : 'claude-opus-5-5', effort: reading ? 'medium' : 'high' }]
}))
export const DEFAULTS = {
  model: '', effort: '', agentModels: '', nodePath: '', dreamTime: '04:00', studyTime: '04:30', skillReviewDay: 'DAILY', skillReviewTime: '05:00', knowledgeBots: '', dreamForgetBots: '',
  ...Object.fromEntries(Object.keys(JOB_DEFAULTS).flatMap(key => [[`${key}Model`, 'default'], [`${key}Effort`, 'default']])),
}
export const LAUNCH_SETTING_KEYS = ['model', 'effort', 'agentModels', 'nodePath', ...Object.values(JOB_SETTINGS).flatMap(key => [`${key}Model`, `${key}Effort`])]

export const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']

// System jobs, one automation per bot each (R19): nightly Dream and Study,
// daily skill review for new enrollment. Goal check-ins are per goal.
export const SYSTEM_JOBS = ['dream', 'study', 'skill-review', 'inbox-delivery']
export const CHECKIN_JOB = 'goal-checkin'
// Hourly and daily upkeep jobs the plugin creates itself (memory, people, Ideas).
export const UPKEEP_JOBS = ['memory-upkeep', 'relationships', 'ideas']
export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/

// A node that survives upgrades (see resolveNode): an explicit path first,
// then a fixed install path (Homebrew on a Mac, Program Files on Windows),
// the running node, then PATH. Throws when there is none.
export function stableNode(explicit = '', opts = {}) {
  return resolveNode({ explicit, ...opts })
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/
const EFFORT = /^[a-z][a-z-]{0,15}$/

// "copilot=gpt-6.1-sol:high, codex=gpt-6.1-terra" -> { copilot: {model, effort}, codex: {model, effort: null} }
export function parseAgentModels(text) {
  const out = {}
  for (const part of String(text || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([a-z][a-z0-9-]{0,31})=([^:\s]+)(?::([^:\s]+))?$/.exec(part)
    if (!m || !MODEL_ID.test(m[2]) || (m[3] && !EFFORT.test(m[3]))) throw new Error(`bad agent model "${part}"; use agent=model or agent=model:effort`)
    out[m[1]] = { model: m[2], effort: m[3] || null }
  }
  return out
}

// "default" survives Orca materializing manifest defaults, so an explicit
// per-job choice can be distinguished from an untouched setting. Empty uses
// the global fallback; clearing both model values inherits the bot launch.
export function launchFor(agent, settings, job) {
  const { model, effort } = resolveLaunch(agent, settings, job)
  return { model, effort }
}

// Preserve the source while building specs. A deliberately selected model
// can have exactly the same ID and effort as the plugin default.
export function resolveLaunch(agent, settings = {}, job = 'dream') {
  const named = parseAgentModels(settings.agentModels)[agent]
  let explicitLaunch = Boolean(named)
  let launch = { model: null, effort: null }
  if (named) launch = named
  else if (agent === 'claude') {
    const key = JOB_SETTINGS[job]
    const defaults = JOB_DEFAULTS[key]
    const globalModel = settings.model && settings.model !== 'sonnet' ? settings.model : null
    const globalEffort = settings.effort && !(settings.model === 'sonnet' && settings.effort === 'medium') ? settings.effort : null
    const modelChoice = settings[`${key}Model`] ?? 'default'
    const effortChoice = settings[`${key}Effort`] ?? 'default'
    explicitLaunch = Boolean(globalModel || globalEffort || modelChoice !== 'default' || effortChoice !== 'default')
    launch = {
      model: modelChoice === 'default' ? globalModel || defaults.model : modelChoice || settings.model || null,
      effort: effortChoice === 'default' ? globalEffort || defaults.effort : effortChoice || settings.effort || null,
    }
  }
  if (launch.model && !MODEL_ID.test(launch.model)) throw new Error(`bad model ${launch.model}`)
  if (launch.effort && !EFFORT.test(launch.effort)) throw new Error(`bad effort ${launch.effort}`)
  return { model: launch.model || null, effort: launch.model ? launch.effort || null : null, explicitLaunch }
}

// Daily at time, or weekly on day (MO..SU) at time.
export function rrule(time, day = null) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time || '')
  if (!m) throw new Error(`bad time ${time}; use HH:MM`)
  if (day === null) return `FREQ=DAILY;BYHOUR=${Number(m[1])};BYMINUTE=${Number(m[2])}`
  if (!WEEKDAYS.includes(day)) throw new Error(`bad day ${day}; use one of ${WEEKDAYS.join(', ')}`)
  return `FREQ=WEEKLY;BYDAY=${day};BYHOUR=${Number(m[1])};BYMINUTE=${Number(m[2])}`
}

// The schedules a goal check-in may use: daily or weekly RRULEs as Orca
// accepts them, with no DTSTART, UNTIL or COUNT.
const DAILY = /^FREQ=DAILY;BYHOUR=([01]?\d|2[0-3]);BYMINUTE=([0-5]?\d)$/
const WEEKLY = /^FREQ=WEEKLY;BYDAY=((?:MO|TU|WE|TH|FR|SA|SU)(?:,(?:MO|TU|WE|TH|FR|SA|SU)){0,6});BYHOUR=([01]?\d|2[0-3]);BYMINUTE=([0-5]?\d)$/
export function checkSchedule(s) {
  if (typeof s !== 'string' || !(DAILY.test(s) || WEEKLY.test(s))) {
    throw new Error('schedule must be an RRULE like FREQ=DAILY;BYHOUR=9;BYMINUTE=0 or FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0')
  }
  return s
}

// The precheck command line. Orca runs it through the host's shell (sh on a
// Mac, cmd.exe on Windows), so it is quoted for that platform.
//
// cmd.exe rule (cmd /?, checked on Windows host): with /S, when the first
// character after /C is a quote, cmd strips that quote and the last quote
// on the line. Orca spawns a precheck with Node's shell option, which runs
// `cmd.exe /d /s /c "<command>"` and so adds the pair that gets stripped; a
// bare `cmd /d /s /c <command>` would strip the quotes around a node path such
// as "C:\Program Files\nodejs\node.exe" and fail. A command that starts with a
// quote is therefore prefixed with `call`, which runs the program and returns
// its exit code, so the line never starts with a quote and works both ways.
export function precheckCommand({ nodePath, home, bot, job, goal = null, platform = HOST.platform, botId = botIdIn(home) }) {
  const script = pathFor(platform).join(home, 'mind', 'bin', 'precheck.mjs')
  const line = commandString([nodePath, script, ...botArgs(bot), ...botIdArgs(botId), '--job', job, ...(goal ? ['--goal', goal] : [])], platform)
  return platform === 'win32' && line.startsWith('"') ? `call ${line}` : line
}

// Orca takes one hour and one minute in an RRULE (it rejects BYHOUR=8,16), so
// twice a day is a cron expression. The RRULE list form is what earlier
// plugin versions requested; a recorded one becomes the same cron schedule.
export const TWICE_DAILY_DELIVERY = '5 8,16 * * *'
const LEGACY_TWICE_DAILY = 'FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5'

const TRIGGERS = {
  ideas: () => rrule('07:00'),
  relationships: () => 'FREQ=HOURLY;BYMINUTE=30',
  'memory-upkeep': () => 'FREQ=HOURLY;BYMINUTE=15',
  dream: (s) => rrule(s.dreamTime),
  study: (s) => rrule(s.studyTime),
  // Daily at 05:00 for new enrollment; a named weekday remains supported.
  'skill-review': (s) => rrule(s.skillReviewTime, s.skillReviewDay === 'DAILY' ? null : s.skillReviewDay),
  'inbox-delivery': s => s.ordinaryDeliveryTrigger === LEGACY_TWICE_DAILY ? TWICE_DAILY_DELIVERY : s.ordinaryDeliveryTrigger || (s.ordinaryDeliveryLimit === 2 ? TWICE_DAILY_DELIVERY : rrule('08:05')),
}

// agent is the bot's agent (claude, codex, copilot...). launch, when given,
// is the {model, effort} to use as is (a check-in the bot creates reuses what
// reconcile applied); otherwise it comes from the settings for that agent.
export function jobSpec(job, { bot, home, nodePath, settings, agent = 'claude', launch = null, platform = HOST.platform }) {
  const s = { ...DEFAULTS, ...settings }
  if (!Object.hasOwn(TRIGGERS, job)) throw new Error(`unknown system job: ${job}`)
  const l = launch || resolveLaunch(agent, settings, job)
  return {
    job,
    name: jobName(job),
    prompt: `Run the ${job} job: read and follow mind/jobs/${job}.md.`,
    precheck: precheckCommand({ nodePath, home, bot, job, platform }),
    rrule: TRIGGERS[job](s),
    agent,
    explicitLaunch: l.explicitLaunch ?? Boolean(l.model),
    model: l.model,
    effort: l.effort,
  }
}

export function checkinName(slug) {
  return jobName(`${CHECKIN_JOB} ${slug}`)
}

// A goal's check-in job is identified by its reserved name (R16).
export function checkinSpec({ bot, home, nodePath, settings, slug, schedule, agent = 'claude', launch = null, platform = HOST.platform }) {
  if (!SLUG.test(slug)) throw new Error(`bad goal slug: ${slug}`)
  const l = launch || resolveLaunch(agent, settings, CHECKIN_JOB)
  return {
    job: CHECKIN_JOB,
    name: checkinName(slug),
    prompt: `Run the ${CHECKIN_JOB} job for goal ${slug}: read and follow mind/jobs/${CHECKIN_JOB}.md.`,
    precheck: precheckCommand({ nodePath, home, bot, job: CHECKIN_JOB, goal: slug, platform }),
    rrule: checkSchedule(schedule),
    agent,
    explicitLaunch: l.explicitLaunch ?? Boolean(l.model),
    model: l.model,
    effort: l.effort,
  }
}

// What orca-goals records as applied for a job: the agent and its launch.
export function launchRecord(spec) {
  return { agent: spec.agent ?? null, model: spec.model ?? null, effort: spec.effort ?? null }
}

// Record a job's launch and when orca-goals first recorded its current agent
// and model (launchSince). A run proves a model only when it launched after
// that time (model-health). A job recorded by an older plugin gets the time of
// this write, which can only be later than the truth.
export function recordLaunch(st, key, record, now = Date.now()) {
  const prev = st.launchSince?.[key]
  const same = typeof prev?.at === 'number' && (prev.model ?? null) === (record?.model ?? null) && (prev.agent ?? null) === (record?.agent ?? null)
  return { ...st, jobSettings: { ...st.jobSettings, [key]: record }, launchSince: { ...st.launchSince, [key]: same ? prev : { agent: record?.agent ?? null, model: record?.model ?? null, at: now } } }
}

// A job created while the bot is paused starts disabled, so Resume is the
// only way any of its jobs run again (KTD11).
// --model and --effort only when the agent has a launch (launchFor); without
// them the run uses the bot's own model.
export function createArgs(botId, spec, { disabled = false } = {}) {
  const args = ['automations', 'create', '--name', spec.name, ...orcaBotArgs(botId), '--trigger', spec.rrule, '--prompt', spec.prompt, '--precheck', spec.precheck, '--runs-in', 'new', '--results-to', 'none']
  if (spec.model) args.push('--model', spec.model, ...(spec.effort ? ['--effort', spec.effort] : []))
  if (spec.job !== CHECKIN_JOB && spec.item != null) args.push('--item', String(spec.item))
  if (disabled) args.push('--disabled')
  return args
}

export function findJob(automations, botId, name) {
  return automations.filter((a) => a.bot && a.bot.botId === botId && a.name === name)
}

// A successful CLI reply alone is not proof that the definition survived.
// Verify the returned ID in the same bot's list before recording any success.
export async function createJobAutomation(orca, args) {
  const result = await orca.call(args)
  const id = result?.automation?.id
  const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : args.find(arg => arg.startsWith(`${flag}=`))?.slice(flag.length + 1)
  if (typeof id !== 'string' || !id) throw new Error('could not verify automation creation: no automation ID returned')
  const found = findJob(await orca.listAutomations(), value('--bot'), value('--name'))
  if (!found.some(a => a.id === id)) throw new Error(`could not verify automation creation: ${id} was not found in the bot's automations`)
  return result
}

// Orca lists a precheck as {command, timeoutSeconds}; older builds as the
// command string.
export function precheckOf(a) {
  const p = a && a.precheck
  return p && typeof p === 'object' ? p.command ?? null : p ?? null
}

// The agent, model and effort an automation runs on as Orca lists it
// (bot.agentSetup), falling back to what orca-goals last applied when Orca
// lists none of it.
export function launchOf(a, applied = {}) {
  const setup = a?.bot?.agentSetup || null
  // Orca lists agentId even for inherited launches. An absent setup on
  // those rows is positive evidence, not a reason to revive a cached pin.
  if (!setup && a?.agentId && a.bot && a.model == null && a.bot.model == null && a.effort == null && a.bot.effort == null) {
    return { agent: a.agentId, model: null, effort: null, listed: true }
  }
  const model = a?.model ?? a?.bot?.model ?? setup?.launch?.model
  const effort = a?.effort ?? a?.bot?.effort ?? setup?.launch?.options?.effort
  if (model === undefined && effort === undefined && !setup) return { agent: applied?.agent ?? null, model: applied?.model ?? null, effort: applied?.effort ?? null, listed: false }
  return { agent: setup?.agent ?? applied?.agent ?? null, model: model ?? null, effort: effort ?? null, listed: true }
}

export function launchSettingsKey(job, name) {
  return job === CHECKIN_JOB ? name.slice('orca-goals: '.length) : job
}

export function reconcileJob({ bot, botId, automations, job, spec, applied = {}, paused = false, previousRequest = null, launchWarning = null }) {
  const steps = []
  const found = findJob(automations, botId, spec.name)
  const foundLaunch = found[0] && launchOf(found[0], applied)
  if (launchWarning) {
    // The bot-level warning carries the evidence once; a missing job only
    // says it waits for the hold to clear.
    if (!found.length) return [{ kind: 'model-warning', job, reason: launchWarning, note: `${spec.name} is not created while launch updates are held; correct the agentModels setting (or let a run with that model dispatch), then press Apply settings in the Background mind panel.` }]
    const stale = foundLaunch.agent && foundLaunch.agent !== spec.agent
    spec = { ...spec, model: stale ? null : foundLaunch.model, effort: stale ? null : foundLaunch.effort }
    previousRequest = null
    applied = { ...applied, ownerOverride: true }
  }
  const requested = launchRecord(spec)
  // Legacy requests have no origin. Migrating them alone must preserve direct edits.
  const originChanged = typeof previousRequest?.explicitLaunch === 'boolean' &&
    typeof spec.explicitLaunch === 'boolean' && previousRequest.explicitLaunch !== spec.explicitLaunch
  const changed = previousRequest && (originChanged || JSON.stringify(launchRecord(previousRequest)) !== JSON.stringify(requested))
  // Preserve owner pins, including direct Orca edits, until the setting changes.
  // Only the old plain sonnet default is automatically upgraded.
  const knownLaunch = foundLaunch && (foundLaunch.model != null || foundLaunch.effort != null || applied?.agent || previousRequest)
  // Upkeep jobs were created by the plugin with that default and, before
  // per-job models, without a launch record; with no record their plain
  // sonnet launch is the same old default, not an owner pin.
  const unrecordedUpkeep = UPKEEP_JOBS.includes(job) && applied?.agent == null && applied?.model == null && applied?.effort == null
  const appliedLegacy = (applied?.model === 'sonnet' && applied?.effort === 'medium') || unrecordedUpkeep
  const legacyDefault = !applied?.ownerOverride && spec.agent === 'claude' && foundLaunch?.model === 'sonnet' && foundLaunch?.effort === 'medium' && appliedLegacy && (!previousRequest || previousRequest.model !== 'sonnet')
  // A request may have been recorded before this job was updated. Retry only
  // a launch still matching our applied record, preserving direct owner edits.
  const differsFromApplied = (applied?.model ?? null) !== requested.model || (applied?.effort ?? null) !== requested.effort
  const stillApplied = foundLaunch?.model === (applied?.model ?? null) && foundLaunch?.effort === (applied?.effort ?? null)
  const unpinned = !found[0]?.agentId && job !== CHECKIN_JOB && foundLaunch?.listed && foundLaunch.model === null && foundLaunch.effort === null
  const unapplied = previousRequest && (!applied?.ownerOverride || !stillApplied) && requested.model && differsFromApplied && (stillApplied || unpinned)
  if (knownLaunch && !changed && !legacyDefault && !unapplied && (!foundLaunch.agent || foundLaunch.agent === spec.agent)) {
    spec = { ...spec, model: foundLaunch.model, effort: foundLaunch.effort }
  }
  const previousAgent = previousRequest?.agent || applied?.agent
  const switched = previousAgent && previousAgent !== requested.agent
  const follows = found[0]?.agentId && !found[0].bot.agentSetup && !foundLaunch.model
  const implicit = !requested.model || spec.explicitLaunch === false
  // A change of agent alone isn't a request to pin the Claude defaults
  // again. An explicit agent-specific setting still takes effect.
  if (foundLaunch && implicit && (switched || follows && !changed && previousRequest)) {
    spec = { ...spec, model: null, effort: null }
  }
  const settingsOf = launchRecord(spec)
  if (found.length === 0) return [{ kind: 'create-automation', job, explicitLaunch: spec.explicitLaunch, ...(job === CHECKIN_JOB ? { settingsKey: launchSettingsKey(job, spec.name) } : {}), spec: settingsOf, args: createArgs(botId, spec, { disabled: paused }) }]
  const a = found[0]
  const item = a.item ?? a.bot?.item ?? null
  // --item is an item-side link in current Orca, absent from list/show.
  // Only explicit conflicting metadata proves a foreign binding. Treating
  // absence as a mismatch deletes healthy jobs before a background worker
  // (which cannot write item links) attempts to recreate them.
  if (job !== CHECKIN_JOB && spec.item != null && item != null && item !== spec.item) {
    steps.push({ kind: 'remove-automation', id: a.id, args: ['automations', 'remove', a.id] })
    steps.push({ kind: 'create-automation', job, explicitLaunch: spec.explicitLaunch, spec: settingsOf, args: createArgs(botId, spec, { disabled: paused }) })
  } else {
    const args = []
    if (a.prompt !== spec.prompt) args.push('--prompt', spec.prompt)
    if (precheckOf(a) !== spec.precheck) args.push('--precheck', spec.precheck)
    if (!spec.keepTrigger && a.rrule !== spec.rrule) args.push('--trigger', spec.rrule)
    const cur = launchOf(a, applied)
    // A run pinned to another agent than the bot's (the bot moved from
    // Claude to Copilot, say) follows the bot again.
    const otherAgent = Boolean(cur.agent && spec.agent && cur.agent !== spec.agent)
    let clear = false
    if (spec.model) {
      // With no effort in the spec the run takes the agent's default effort,
      // whatever Orca lists for it, unless orca-goals pinned one before
      // (applied.effort): an edit naming only the model keeps the old effort,
      // so that one is cleared first (`--agent bot`), then the model is set.
      // The record then says no effort, so the next reconcile is quiet.
      const pinnedBefore = Boolean(applied && applied.effort)
      clear = !otherAgent && !spec.effort && pinnedBefore
      const effortDrift = spec.effort ? (cur.effort ?? null) !== spec.effort : clear
      if (clear || otherAgent || cur.model !== spec.model || effortDrift) {
        args.push(...(otherAgent ? ['--agent', spec.agent] : []), '--model', spec.model, ...(spec.effort ? ['--effort', spec.effort] : []))
      }
    } else if (otherAgent || cur.model || changed && cur.effort) {
      // No launch for this agent: drop the pinned model so the run uses the
      // bot's own (`--agent bot` clears it).
      args.push('--agent', 'bot')
    }
    // Match the bot's pause state, e.g. a check-in created enabled while the
    // bot was paused (KTD11).
    if (typeof a.enabled === 'boolean' && a.enabled === paused) args.push(paused ? '--disabled' : '--enabled')
    if (clear) steps.push({ kind: 'edit-automation', id: a.id, job, spec: { ...settingsOf, model: null, effort: null }, args: ['automations', 'edit', a.id, '--agent', 'bot'] })
    if (args.length) steps.push({ kind: 'edit-automation', id: a.id, job, spec: settingsOf, args: ['automations', 'edit', a.id, ...args] })
  }
  for (const extra of found.slice(1)) steps.push({ kind: 'duplicate-automation', id: extra.id, note: `remove by hand: orca automations remove ${extra.id}` })
  // Every job gets a launch record, including upkeep jobs created by a plugin
  // that recorded none: without one, model health can never prove their model.
  if (!steps.some(step => step.spec) && (applied?.agent !== settingsOf.agent || applied?.model !== settingsOf.model || applied?.effort !== settingsOf.effort)) steps.push({ kind: 'record-job-launch', job, spec: { ...settingsOf, ownerOverride: (settingsOf.model !== requested.model || settingsOf.effort !== requested.effort) || undefined } })
  return job === CHECKIN_JOB ? steps.map(step => step.spec ? { ...step, settingsKey: launchSettingsKey(job, spec.name) } : step) : steps
}

