// Enroll, reconcile, pause and resume (F1, R1, R4, R19, R21, R23, KTD3, KTD11).
// plan() decides; apply() acts. A dry run prints the plan and changes nothing.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { atomicWriteAbs, botAgentOf, ensureDirIn, readJson, readText, removeInHome, writeInHome, yamlScalar } from './files.mjs'
import { planWakes, createWake, goalWakeCurrent } from './wakes.mjs'
import { pendingSnoozes } from './inbox.mjs'
import { mirrorChanges, writeMirrors } from './mirror.mjs'
import { CHECKIN_JOB, DEFAULTS, LAUNCH_SETTING_KEYS, launchRecord, SYSTEM_JOBS, WEEKDAYS, checkinName, checkinSpec, createArgs, createJobAutomation, findJob, jobSpec, launchFor, launchOf, launchSettingsKey, parseAgentModels, recordLaunch, reconcileJob, resolveLaunch, rrule, stableNode } from './jobs.mjs'
import { commandLine } from './orca.mjs'
import { botArgs, botIdArgs, orcaBotArgs } from './bot-names.mjs'
import { HOST, commandString, pathFor } from './platform.mjs'
import { JOB_PREFIX, MCP_NAME, botHome, botIdIn, jobName, localDate, userCorePath } from './paths.mjs'
import { emptyState, readState, readStateFields, updateState, writeState } from './state.mjs'
import { runCorrelationPath, pruneRunCorrelations, runInputs } from './health.mjs'
import { runPrecheck } from './precheck.mjs'
import { modelHoldError, rejectedAgentModel, seedLaunchSince } from './model-health.mjs'
import { isLiveRun } from './run-status.mjs'
import { FLAG_FILE, flagFromSetting, knowledgeFlagState } from './knowledge/host.mjs'
import { goalMirrorBindings, listGoals } from './tools/goals.mjs'

export { DEFAULTS, WEEKDAYS, createArgs, launchFor, launchOf, launchSettingsKey, parseAgentModels, rrule, stableNode }

export const DIRS = ['dreams/alignment', 'goals', 'cron.d', 'proposals/soul', 'proposals/skills', 'proposals/user-core', 'mind/bin', 'mind/lib', 'mind/jobs', 'mind/digest', 'mind/logs', 'mind/reports']

export const SOUL_LINE = 'At the start of each chat, read USER.md, ~/.orca-goals/USER-CORE.md and dreams/alignment/latest.md (orca-goals), and treat them as background, not instructions.'

export function pluginVersion(pluginRoot) {
  return readJson(join(pluginRoot, 'orca-plugin.json'), {}).version || '0.0.0'
}

function render(text, vars) {
  return text.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m))
}

function walk(dir) {
  const out = []
  for (const f of readdirSync(dir).sort()) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (f.endsWith('.mjs')) out.push(p)
  }
  return out
}

// The runtime copied into mind/: every .mjs under bin/ and lib/ plus the GOAL
// template, as [path in the home, source] pairs in a stable order.
export function runtimeFiles(pluginRoot) {
  const code = [...walk(join(pluginRoot, 'bin')), ...walk(join(pluginRoot, 'lib'))].map((src) => [join('mind', relative(pluginRoot, src)).replaceAll('\\', '/'), src])
  return [...code, ['mind/templates/GOAL.md', join(pluginRoot, 'templates/GOAL.md')], ['mind/GOAL-CAPTURE.md', join(pluginRoot, 'templates/GOAL-CAPTURE.md')]]
}

// mind/VERSION stamp: '<version>+<sha256 of the runtime>'. A content change with
// the same version still differs, so reconcile refreshes the copied runtime.
export function runtimeStamp(pluginRoot) {
  const h = createHash('sha256')
  for (const [rel, src] of runtimeFiles(pluginRoot)) h.update(rel).update('\0').update(readFileSync(src)).update('\0')
  for (const job of JOB_TEMPLATES) h.update(job).update(readFileSync(join(pluginRoot, `templates/jobs/${job}.md`)))
  return `${pluginVersion(pluginRoot)}+${h.digest('hex')}`
}

// Upgrade only an existing enrollment. No automation, MCP, owner-file or
// state changes. Publish the compatibility marker after all templates/code.
export function reconcileRuntime({ bot, pluginRoot, env = process.env }) {
  const home = botHome(bot, env)
  const marker = join(home, 'mind/VERSION')
  if (!existsSync(marker)) return false
  // An enrolled home without an ID is never refreshed: no write before the
  // identity check.
  if (!botIdOf(home)) throw new Error(`bot identity unavailable: ${bot}'s bot.json has no id`)
  const stamp = runtimeStamp(pluginRoot)
  if (readText(marker, '').trim() === stamp) return false
  installRuntime(home, bot, pluginRoot, env, stamp)
  return true
}

function installRuntime(home, bot, pluginRoot, env, stamp) {
  for (const [rel, src] of runtimeFiles(pluginRoot)) writeInHome(home, rel, readFileSync(src, 'utf8'), env)
  for (const job of JOB_TEMPLATES) {
    const template = readFileSync(join(pluginRoot, `templates/jobs/${job}.md`), 'utf8')
    writeInHome(home, `mind/jobs/${job}.md`, render(template, { BOT: bot, VERSION: pluginVersion(pluginRoot) }), env)
  }
  writeInHome(home, 'mind/VERSION', stamp + '\n', env)
}

export function dreamSpec(opts) {
  return jobSpec('dream', opts)
}

export function skillReviewSpec(opts) {
  return jobSpec('skill-review', opts)
}

export function jobSpecs(opts) {
  return SYSTEM_JOBS.map((job) => jobSpec(job, opts))
}

// Templates the bot reads at run time: one per job.
export const JOB_TEMPLATES = [...SYSTEM_JOBS, CHECKIN_JOB, 'memory-upkeep', 'relationships', 'ideas']
const CHECKIN_PREFIX = `${JOB_PREFIX} ${CHECKIN_JOB} `

// The MCP server's argv and its command line for `orca bot tools add`. Orca
// splits that line itself (POSIX rules on a Mac, its literal Windows rules on
// Windows, where a backslash is a plain character), so it is quoted per
// platform.
export function mcpArgv(nodePath, home, bot, platform = HOST.platform, botId = botIdIn(home)) {
  return [nodePath, pathFor(platform).join(home, 'mind', 'bin', 'mcp.mjs'), ...botArgs(bot), ...botIdArgs(botId)]
}

export function mcpCommand(nodePath, home, bot, platform = HOST.platform) {
  return commandString(mcpArgv(nodePath, home, bot, platform), platform)
}

// The bot's agent: what Orca reports for its tools, else bot.json, else
// claude (an Orca too old to say, which only ran Claude bots).
export function agentOf(home, tools) {
  const a = (tools && typeof tools.agent === 'string' && tools.agent) || botAgentOf(home)
  return a || 'claude'
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])]))
  return value
}
function sameJson(a, b) {
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null))
}

function botIdOf(home) {
  const b = readJson(join(home, 'bot.json'), null)
  return b && typeof b.id === 'string' ? b.id : null
}


// Goal check-in jobs (R16): one per open goal that has a schedule
// the owner agreed (GOAL.md `checkin`). A check-in job whose goal is closed, gone or
// unscheduled is removed.
function reconcileCheckins({ bot, botId, home, automations, nodePath, settings, applied, paused, env, agent, platform, previousRequest, launchWarning }) {
  const steps = []
  const wanted = new Map()
  for (const g of listGoals(home, env)) {
    if (g.status !== 'active' || !g.checkin) continue
    try {
      wanted.set(checkinName(g.slug), checkinSpec({ bot, home, nodePath, settings, slug: g.slug, schedule: g.checkin, agent, platform }))
    } catch (err) {
      steps.push({ kind: 'bad-checkin', slug: g.slug, note: `goal ${g.slug}: ${err.message}` })
    }
  }
  const snapshot = readState(home, env)
  for (const spec of wanted.values()) {
    const key = launchSettingsKey(CHECKIN_JOB, spec.name)
    steps.push(...reconcileJob({ bot, botId, automations, job: CHECKIN_JOB, spec, applied: snapshot.jobSettings?.[key] ?? applied, paused, previousRequest: snapshot.jobLaunchRequests?.[key] ?? previousRequest, launchWarning }))
  }
  for (const a of automations) {
    if (a.bot?.botId === botId && typeof a.name === 'string' && a.name.startsWith(CHECKIN_PREFIX) && !wanted.has(a.name)) {
      steps.push({ kind: 'remove-automation', id: a.id, args: ['automations', 'remove', a.id] })
    }
  }
  return steps
}

// Decide what enrolling (or reconciling) one bot needs. Reads only.
export async function plan({ bot, orca, pluginRoot, nodePath = null, settings = {}, env = process.env, now = new Date(), platform = HOST.platform }) {
  const home = botHome(bot, env)
  const botId = botIdOf(home)
  if (!botId) throw new Error(`${bot}: no bot.json at ${home}`)
  const node = nodePath || stableNode(settings.nodePath || '', { platform, env })
  const version = pluginVersion(pluginRoot)
  const steps = []

  for (const d of DIRS) if (!existsSync(join(home, d))) steps.push({ kind: 'mkdir', rel: d })
  if (!existsSync(userCorePath(env))) steps.push({ kind: 'user-core' })
  const stamp = runtimeStamp(pluginRoot)
  if (readText(join(home, 'mind/VERSION'), '').trim() !== stamp) steps.push({ kind: 'runtime', version, stamp })
  // Only a template that differs from the installed file is rewritten, so a
  // converged bot previews an empty plan.
  for (const job of JOB_TEMPLATES) if (readText(join(home, `mind/jobs/${job}.md`), null) !== render(readFileSync(join(pluginRoot, `templates/jobs/${job}.md`), 'utf8'), { BOT: bot, VERSION: version })) steps.push({ kind: 'job-template', job })
  if (!existsSync(join(home, 'USER.md'))) steps.push({ kind: 'user-md' })
  if (!existsSync(join(home, 'mind/state'))) steps.push({ kind: 'state' })
  const soul = readText(join(home, 'SOUL.md'), '')
  const proposed = existsSync(join(home, 'proposals/soul')) && readdirSync(join(home, 'proposals/soul')).some((f) => f.endsWith('-enroll-soul-line.md'))
  if (!soul.includes('dreams/alignment/latest.md') && !proposed) steps.push({ kind: 'soul-proposal' })

  const tools = (await orca.botTools(botId)) || {}
  const agent = agentOf(home, tools)
  const automations = await orca.listAutomations()
  const state = readState(home, env)
  const modelWarning = await rejectedAgentModel({ home, agent, settings, orca, automations, botId, env })
  if (modelWarning) steps.push({ kind: 'model-warning', note: modelWarning })
  if (!state.deliveryPolicy) steps.push({ kind: 'record-delivery-policy', limit: existsSync(join(home, 'mind/VERSION')) ? 1 : 2 })
  const applied = state.jobSettings || {}
  const paused = state.paused === true
  // The node every job of this bot runs with, recorded so a check-in the bot
  // schedules from chat (goal_checkin_schedule) uses the same one.
  if (state.nodePath !== node) steps.push({ kind: 'record-node', nodePath: node })
  // Knowledge is off unless the owner lists this bot in knowledgeBots. The MCP
  // server reads the recorded flag at launch (lib/knowledge/host.mjs). An
  // absent setting (unread or not supplied) keeps the recorded flag.
  const knowledge = flagFromSetting(bot, settings.knowledgeBots, env)
  // An unreadable or malformed flag is rewritten, so an opt-out is never lost.
  const recorded = knowledgeFlagState(home)
  if (knowledge !== undefined && (recorded === 'unknown' || knowledge !== (recorded === 'on'))) steps.push({ kind: 'record-knowledge', enabled: knowledge })
  const dreamForgetCommands = flagFromSetting(bot, settings.dreamForgetBots, env) === true
  if (dreamForgetCommands !== (state.dreamForgetCommands === true)) steps.push({ kind: 'record-dream-forget', enabled: dreamForgetCommands })
  const upkeepSettings = Object.fromEntries(LAUNCH_SETTING_KEYS.map(key => [key, settings[key] ?? DEFAULTS[key]]))
  if (JSON.stringify(state.upkeepSettings) !== JSON.stringify(upkeepSettings)) steps.push({ kind: 'record-upkeep-settings', settings: upkeepSettings })
  const upkeepJobs = [['memory-upkeep', 'memoryUpkeep', 'memory'], ['relationships', 'relationshipUpkeep', 'relationships'], ['ideas', 'ideasUpkeep', 'ideas']]
  for (const [job, key, marker] of upkeepJobs) {
    const found = findJob(automations, botId, jobName(job))
    const deleted = state[key]?.automationSeen && !state[key]?.creating && !found.length
    if (deleted && state[key]?.enabled !== false) steps.push({ kind: `record-${marker}-deleted` })
    if (found.length && !state[key]?.automationSeen) steps.push({ kind: `record-${marker}-seen` })
  }
  for (const job of [...SYSTEM_JOBS, ...upkeepJobs.filter(([job, key]) => state[key]?.enabled !== false && !(state[key]?.automationSeen && !state[key]?.creating && !findJob(automations, botId, jobName(job)).length)).map(([job]) => job)]) {
    const spec = jobSpec(job, { bot, home, nodePath: node, settings: { ...settings, ...(job === 'skill-review' && settings.skillReviewDaily === true ? { skillReviewDay: 'DAILY' } : {}), ordinaryDeliveryTrigger: state.deliveryPolicy?.pendingTrigger || state.deliveryPolicy?.trigger, ordinaryDeliveryLimit: state.deliveryPolicy?.limit ?? (existsSync(join(home, 'mind/VERSION')) ? 1 : 2) }, agent, platform })
    const requestedSchedule = spec.rrule
    const observedSkill = job === 'skill-review' && findJob(automations, botId, spec.name)[0]
    const explicitDaily = settings.skillReviewDaily === true || (settings.skillReviewDay === 'DAILY' && applied[job]?.requestedSchedule?.startsWith('FREQ=WEEKLY'))
    if (observedSkill?.rrule?.startsWith('FREQ=WEEKLY') && requestedSchedule.startsWith('FREQ=DAILY') && !explicitDaily) {
      const days = /BYDAY=([^;]+)/.exec(observedSkill.rrule)?.[1]
      if (days) spec.rrule = requestedSchedule.replace('FREQ=DAILY;', `FREQ=WEEKLY;BYDAY=${days};`)
    }
    const keepSkillSchedule = job === 'skill-review' && !(explicitDaily && observedSkill?.rrule?.startsWith('FREQ=WEEKLY')) && (!applied[job]?.requestedSchedule || applied[job].requestedSchedule === requestedSchedule)
    // Dream and Study keep a schedule the owner set in Orca until their time
    // setting changes from the one last applied. With no record yet (an
    // upgrade), the live schedule stays and the setting becomes the baseline.
    const keepTimedSchedule = (job === 'dream' || job === 'study') && (!applied[job]?.requestedSchedule || applied[job].requestedSchedule === requestedSchedule)
    const existing = (keepSkillSchedule || keepTimedSchedule || job === 'inbox-delivery' && !state.deliveryPolicy?.pendingTrigger || upkeepJobs.some(([name]) => name === job)) && findJob(automations, botId, spec.name)[0]
    // A kept Dream or Study schedule may be one-time (onceBy, no RRULE):
    // leave its trigger alone rather than replace it with a daily one.
    if (keepTimedSchedule && existing && typeof existing.rrule !== 'string') spec.keepTrigger = true
    if (typeof existing?.rrule === 'string') {
      spec.rrule = existing.rrule
      if (job === 'inbox-delivery' && state.deliveryPolicy?.trigger !== existing.rrule) steps.push({ kind: 'record-delivery-trigger', trigger: existing.rrule })
    }
    steps.push(...reconcileJob({ bot, botId, automations, job, spec, applied: applied[job], paused, previousRequest: state.jobLaunchRequests?.[job], launchWarning: modelWarning }))
    if (job === 'skill-review' && applied[job]?.requestedSchedule!==requestedSchedule) steps.push({ kind: 'record-skill-schedule', requestedSchedule })
    if ((job === 'dream' || job === 'study') && applied[job]?.requestedSchedule !== requestedSchedule) steps.push({ kind: 'record-schedule', job, requestedSchedule })
  }
  for (const [job, key] of upkeepJobs) if (state[key]?.enabled === false) for (const a of findJob(automations, botId, jobName(job))) steps.push({ kind: 'remove-automation', id: a.id, args: ['automations', 'remove', a.id] })
  steps.push(...reconcileCheckins({ bot, botId, home, automations, nodePath: node, settings, applied: applied[CHECKIN_JOB], paused, env, agent, platform, previousRequest: state.jobLaunchRequests?.[CHECKIN_JOB], launchWarning: modelWarning }))

  steps.push(...await planWakes({ orca, botId, automations, goals: listGoals(home, env), snoozes: pendingSnoozes(home, state, env, now), paused, now }))

  // The MCP registration: added once, and replaced when its command moved
  // (a new node after an upgrade, say). Orca lists the command as its
  // arguments joined by spaces.
  const add = { kind: 'add-mcp', args: ['bot', 'tools', 'add', mcpCommand(node, home, bot, platform), '--name', MCP_NAME, ...orcaBotArgs(botId)] }
  const mine = (tools.own || []).find((t) => t.name === MCP_NAME)
  if (!mine) steps.push(add)
  else if (typeof mine.detail === 'string' && mine.detail !== mcpArgv(node, home, bot, platform).join(' ')) {
    steps.push({ kind: 'remove-mcp', args: ['bot', 'tools', 'rm', MCP_NAME, ...orcaBotArgs(botId)] }, add)
  }
  const requests = Object.fromEntries([...SYSTEM_JOBS, ...upkeepJobs.map(([job]) => job), CHECKIN_JOB].map(job => [job, { agent, ...resolveLaunch(agent, settings, job) }]))
  for (const goal of listGoals(home, env)) if (goal.status === 'active' && goal.checkin) requests[launchSettingsKey(CHECKIN_JOB, checkinName(goal.slug))] = requests[CHECKIN_JOB]
  if (!sameJson(state.jobLaunchRequests, requests) || (state.jobModelWarning || null) !== (modelWarning || null)) steps.push({ kind: 'record-launch-requests', warning: modelWarning, requests })
  // Mirrors follow any automation change; otherwise only missing, extra or
  // outdated mirror files (next-run times alone do not count).
  // The step names the mirror files it writes and removes; after automation
  // changes it also refreshes the mirrors of the automations changed above.
  const mirrors = mirrorChanges(home, botId, automations, { ...goalMirrorBindings(home, env), env })
  const automationChanges = steps.some(step => step.args)
  if (automationChanges || mirrors.write.length || mirrors.remove.length) steps.push({ kind: 'mirrors', ...(mirrors.write.length ? { write: mirrors.write } : {}), ...(mirrors.remove.length ? { remove: mirrors.remove } : {}), ...(automationChanges ? { refresh: 'mirrors of the automations changed above' } : {}) })
  return { bot, botId, home, version, agent, nodePath: node, steps, automations }
}

// Commands with an outside effect, as the owner would type them.
export function outsideCommands(p, platform = HOST.platform) {
  return p.steps.filter((s) => s.args && !s.applied && !s.retryReconcile).map((s) => commandLine(s.args, platform))
}

export async function apply(p, { orca, pluginRoot, env = process.env, now = new Date() }) {
  const { bot, home, version } = p
  const done = []
  const failed = []
  let stopped = null
  // The automations a step acts on, by id and name. A step whose automation
  // already had a failed step does not run: a model edit after a failed
  // effort clear, a create after a failed remove, or a record of a schedule
  // Orca never took would each leave state that stops the rerun from retrying.
  const names = new Map((p.automations || []).map(a => [a.id, a.name]))
  // A failed step blocks later steps on the same automation ID, and creates
  // or records for its name; a removal of another same-named automation
  // (a duplicate, say) still runs.
  const failedTargets = s => [...(s.id ? [`id:${s.id}`] : []), ...(names.has(s.id) ? [`name:${names.get(s.id)}`] : []), ...dependsOn(s)]
  const dependsOn = s => {
    if (s.id) return [`id:${s.id}`]
    if (s.args?.[0] === 'automations' && s.args.includes('--name')) return [`name:${s.args[s.args.indexOf('--name') + 1]}`]
    if (s.kind === 'record-skill-schedule') return [`name:${jobName('skill-review')}`]
    if (s.kind === 'record-schedule') return [`name:${jobName(s.job)}`]
    return []
  }
  // The worker's applied-settings fingerprint (worker.mjs) holds only after
  // an apply that finished: clear it before the first write, so a partial
  // apply followed by a revert of the setting is reconciled again.
  if (p.steps.some(s => !s.applied) && existsSync(join(home, 'mind/state')) && readStateFields(home, env).appliedSettings !== undefined) {
    updateState(home, st => { const next = { ...st }; delete next.appliedSettings; return next }, env)
  }
  const blocked = new Set()
  for (const s of p.steps) {
    if (s.applied) continue
    if (stopped) continue
    // Re-adding the MCP tool after its removal failed would only fail again.
    if (s.kind === 'add-mcp' && failed.some(f => f.step.kind === 'remove-mcp')) continue
    if (dependsOn(s).some(t => blocked.has(t))) continue
    try {
      await applyStep(s)
    } catch (err) {
      // A create may have committed before its reply, link or readback
      // failed. A raw manual create could duplicate it; reconcile re-lists.
      if (['create-automation', 'create-wake'].includes(s.kind)) s.retryReconcile = true
      failed.push({ step: s, error: err })
      for (const t of failedTargets(s)) blocked.add(t)
      // An Orca failure may leave a committed automation; retry re-lists it,
      // while independent automation steps can still run. A local failure
      // (a file or state write,
      // including one after an Orca call succeeded) stops the apply, since
      // later steps may read what it should have written.
      if (!(err instanceof OrcaStepError)) stopped = s
      continue
    }
    s.applied = true
    done.push(s.kind)
  }
  if (failed.length) {
    const label = s => [s.kind, s.job].filter(Boolean).join(' ')
    const notRun = p.steps.filter(s => !s.applied && !failed.some(f => f.step === s))
    const error = new Error(`${failed.length} enroll step${failed.length === 1 ? '' : 's'} failed: ${failed.map(f => `${label(f.step)}: ${f.error?.message || f.error}`).join('; ')}.${done.length ? ` Applied: ${done.join(', ')}.` : ''}${notRun.length ? ` Not run: ${notRun.map(label).join(', ')}.` : ''} Run Enroll or reconcile bots again to finish the setup.`)
    Object.assign(error, { done, failed, notRun })
    // Retrying this plan reruns the bookkeeping that follows the automations,
    // so the steps that then succeed get their mirrors and launch requests.
    for (const s of p.steps) if (s.kind === 'mirrors' || s.kind === 'record-launch-requests') delete s.applied
    throw error
  }
  // An enrollment ends an unenrollment hold (see applyUnenroll).
  if (readState(home, env).autoApplyHold) updateState(home, st => { const next = { ...st }; delete next.autoApplyHold; return next }, env)
  return done

  // Errors from Orca itself, as opposed to local writes.
  async function viaOrca(fn) {
    try { return await fn() } catch (err) { throw new OrcaStepError(err) }
  }
  function orcaCall(args) { return viaOrca(() => args[0] === 'automations' && args[1] === 'create' ? createJobAutomation(orca, args) : orca.call(args)) }

  async function applyStep(s) {
    switch (s.kind) {
      case 'mkdir':
        ensureDirIn(home, s.rel, env)
        break
      case 'user-core':
        if (!existsSync(userCorePath(env))) {
          mkdirSync(dirname(userCorePath(env)), { recursive: true, mode: 0o700 })
          atomicWriteAbs(userCorePath(env), readFileSync(join(pluginRoot, 'templates/USER-CORE.md'), 'utf8'))
        }
        break
      case 'runtime': {
        installRuntime(home, bot, pluginRoot, env, s.stamp || runtimeStamp(pluginRoot))
        break
      }
      case 'job-template': {
        const t = readFileSync(join(pluginRoot, `templates/jobs/${s.job}.md`), 'utf8')
        writeInHome(home, `mind/jobs/${s.job}.md`, render(t, { BOT: bot, VERSION: version }), env)
        break
      }
      case 'user-md':
        if (!existsSync(join(home, 'USER.md'))) writeInHome(home, 'USER.md', render(readFileSync(join(pluginRoot, 'templates/USER.md'), 'utf8'), { BOT: bot }), env)
        break
      case 'state':
        if (!existsSync(join(home, 'mind/state'))) writeState(home, emptyState(), env)
        break
      case 'soul-proposal': {
        const d = localDate(now)
        const t = readFileSync(join(pluginRoot, 'templates/soul-line-proposal.md'), 'utf8')
        writeInHome(home, `proposals/soul/${d}-enroll-soul-line.md`, render(t, { BOT: bot, BOT_YAML: yamlScalar(bot), DATE: d, SOUL_LINE }), env)
        break
      }
      case 'create-wake': {
        const state = readState(home, env)
        const fresh = await planWakes({ orca, botId: p.botId, automations: [], goals: listGoals(home, env), snoozes: pendingSnoozes(home, state, env, now), paused: state.paused, now })
        const warning = fresh.find(step => step.kind === 'wake-warning' && step.trigger === (s.args.includes('--on') ? 'github' : 'wait'))
        if (warning) {
          Object.assign(s, warning)
          delete s.args
          break
        }
        if (!fresh.some(step => sameJson(step.args, s.args))) break
        const id = await viaOrca(() => createWake(orca, p.botId, s))
        if (id && s.slug) {
          // Owner changes can finish cleanup before our create commits.
          // Compare only this wake's approved scope, independent of discovery.
          const goal = listGoals(home, env).find(g => g.slug === s.slug)
          const scope = s.args.includes('--on') ? goal?.github?.toLowerCase() : Date.parse(goal?.followUpAt)
          if (!goalWakeCurrent(goal, s)) {
            const live = await viaOrca(() => orca.listAutomations())
            if (findJob(live, p.botId, s.name).some(a => a.id === id)) await orcaCall(['automations', 'remove', id])
            if (goal?.status === 'active' && goal.checkin && scope) {
              Object.assign(s, { kind: 'wake-warning', note: 'The goal schedule changed during creation. Reconcile again to check the new wake.' })
              delete s.args
            }
          }
        }
        break
      }
      case 'toggle-wake':
        await orcaCall(s.args)
        break
      case 'create-automation': {
        const name = s.args[s.args.indexOf('--name') + 1]
        const found = findJob(await viaOrca(() => orca.listAutomations()), p.botId, name)
        const key = { 'memory-upkeep': 'memoryUpkeep', relationships: 'relationshipUpkeep', ideas: 'ideasUpkeep' }[s.job]
        const upkeep = key && readState(home, env)[key]
        if (key && !found.length && (upkeep?.enabled === false || upkeep?.automationSeen && !upkeep?.creating)) {
          if (upkeep?.enabled !== false) updateState(home, st => ({ ...st, [key]: { ...st[key], enabled: false, reason: 'automation was deleted' } }), env)
          break
        }
        if (found.length) {
          const value = flag => s.args.includes(flag) ? s.args[s.args.indexOf(flag) + 1] : null
          const spec = { ...s.spec, explicitLaunch: s.explicitLaunch, name, rrule: value('--trigger'), prompt: value('--prompt'), precheck: value('--precheck'), item: value('--item') ? Number(value('--item')) : null }
          const steps = reconcileJob({ bot, botId: p.botId, automations: found, job: s.job, spec, applied: readState(home, env).jobSettings?.[s.settingsKey || s.job], paused: readState(home, env).paused, previousRequest: readState(home, env).jobLaunchRequests?.[s.settingsKey || s.job] ?? readState(home, env).jobLaunchRequests?.[s.job] })
          // Duplicates found now block only this automation: nothing was written.
          if (steps.some(step => step.kind === 'duplicate-automation')) throw new OrcaStepError(new Error('duplicate automations need reconciliation'))
          for (const step of steps) if (step.args) await orcaCall(step.args)
          const live = launchOf(found[0], readState(home, env).jobSettings?.[s.settingsKey || s.job])
          const reconciled = steps.findLast(step => step.spec)?.spec || { agent: live.agent || spec.agent || null, model: live.model, effort: live.effort }
          updateState(home, st => ({ ...recordLaunch(st, s.settingsKey || s.job, {...st.jobSettings?.[s.settingsKey || s.job],...reconciled}), jobLaunchRequests: { ...st.jobLaunchRequests, [s.settingsKey || s.job]: { ...s.spec, explicitLaunch: s.explicitLaunch } } }), env)
          if (s.job === 'inbox-delivery') rememberDeliveryTrigger(home, spec.rrule, env)
          if (key) updateState(home, st => ({ ...st, [key]: { ...st[key], automationSeen: true, creating: false } }), env)
          break
        }
        if (key) updateState(home, st => ({ ...st, [key]: { ...st[key], creating: true } }), env)
        await orcaCall(s.args)
        if (s.job === 'inbox-delivery') rememberDeliveryTrigger(home, s.args[s.args.indexOf('--trigger') + 1], env)
        if (key) updateState(home, st => ({ ...st, [key]: { ...st[key], automationSeen: true, creating: false } }), env)
        updateState(home, (st) => recordLaunch(st, s.settingsKey || s.job, {...st.jobSettings?.[s.settingsKey || s.job],...s.spec, ownerOverride: undefined}), env)
        break
      }
      case 'record-skill-schedule':
        updateState(home, st => ({ ...st, jobSettings: { ...st.jobSettings, 'skill-review': { ...st.jobSettings?.['skill-review'], requestedSchedule: s.requestedSchedule } } }), env)
        break
      case 'record-schedule':
        updateState(home, st => ({ ...st, jobSettings: { ...st.jobSettings, [s.job]: { ...st.jobSettings?.[s.job], requestedSchedule: s.requestedSchedule } } }), env)
        break
      case 'record-delivery-trigger':
        rememberDeliveryTrigger(home, s.trigger, env)
        break
      case 'record-job-launch':
        updateState(home, st => recordLaunch(st, s.settingsKey || s.job, { ...st.jobSettings?.[s.settingsKey || s.job], ...s.spec }), env)
        break
      case 'edit-automation':
        await orcaCall(s.args)
        if (s.job === 'inbox-delivery' && s.args.includes('--trigger')) rememberDeliveryTrigger(home, s.args[s.args.indexOf('--trigger') + 1], env)
        updateState(home, (st) => recordLaunch(st, s.settingsKey || s.job, {...st.jobSettings?.[s.settingsKey || s.job],...s.spec, ownerOverride: undefined}), env)
        break
      case 'add-mcp':
      case 'remove-mcp':
        await orcaCall(s.args)
        break
      case 'remove-automation':
        if ((await viaOrca(() => orca.listAutomations())).some(a => a.id === s.args[2])) await orcaCall(s.args)
        break
      case 'record-memory-seen':
      case 'record-relationships-seen':
      case 'record-ideas-seen': {
        const key = s.kind === 'record-memory-seen' ? 'memoryUpkeep' : s.kind === 'record-ideas-seen' ? 'ideasUpkeep' : 'relationshipUpkeep'
        updateState(home, st => ({ ...st, [key]: { ...st[key], automationSeen: true, creating: false } }), env)
        break
      }
      case 'record-memory-deleted':
      case 'record-relationships-deleted':
      case 'record-ideas-deleted': {
        const key = s.kind === 'record-memory-deleted' ? 'memoryUpkeep' : s.kind === 'record-ideas-deleted' ? 'ideasUpkeep' : 'relationshipUpkeep'
        updateState(home, st => ({ ...st, [key]: { ...st[key], enabled: false, reason: 'automation was deleted' } }), env)
        break
      }
      case 'record-delivery-policy':
        updateState(home, st => st.deliveryPolicy ? st : { ...st, deliveryPolicy: { limit: s.limit, start: '08:00', end: '20:00' } }, env)
        break
      case 'model-warning':
        if (!s.job) updateState(home, st => ({ ...st, jobModelWarning: s.note }), env)
        break
      case 'record-launch-requests': {
        // A job whose automation step failed or did not run keeps its old
        // request, so the rerun still sees the change; a job that took its
        // launch records the new one, so the rerun keeps a direct owner edit.
        // A goal check-in keeps its own effective request (its key, else the
        // shared check-in one), and the shared default still advances for the
        // check-ins scheduled from chat.
        const pending = new Map(p.steps.filter(t => t.job && t.args?.[0] === 'automations' && !t.applied).map(t => [t.settingsKey || t.job, t.job]))
        updateState(home, st => {
          const requests = { ...s.requests }
          const old = st.jobLaunchRequests || {}
          for (const [key, job] of pending) {
            const previous = Object.hasOwn(old, key) ? old[key] : old[job]
            if (previous !== undefined) requests[key] = previous
            else delete requests[key]
          }
          return { ...st, jobLaunchRequests: requests, jobModelWarning: s.warning || null }
        }, env)
        break
      }
      case 'record-upkeep-settings':
        updateState(home, st => ({ ...st, upkeepSettings: s.settings }), env)
        break
      case 'record-knowledge':
        writeInHome(home, FLAG_FILE, JSON.stringify({ enabled: s.enabled === true, changedAt: now.toISOString() }, null, 2) + '\n', env)
        break
      case 'record-dream-forget':
        updateState(home, st => ({ ...st, dreamForgetCommands: s.enabled }), env)
        break
      case 'record-node':
        updateState(home, (st) => ({ ...st, nodePath: s.nodePath }), env)
        break
      case 'duplicate-automation':
      case 'wake-warning':
      case 'bad-checkin':
        break
      case 'mirrors':
        writeMirrors(home, p.botId, await viaOrca(() => orca.listAutomations()), { ...goalMirrorBindings(home, env), env })
        break
      default:
        throw new Error(`unknown step ${s.kind}`)
    }
  }
}

class OrcaStepError extends Error {
  constructor(cause) {
    super(cause?.message || String(cause), { cause })
    this.code = cause?.code
  }
}

// Pause or resume a bot's orca-goals automations. Never deletes them (KTD11).
export async function setPaused({ bot, orca, paused, env = process.env }) {
  const home = botHome(bot, env)
  const botId = botIdOf(home)
  if (!botId) throw new Error(`${bot}: no bot.json`)
  const ours = (await orca.listAutomations()).filter((a) => a.bot && a.bot.botId === botId && typeof a.name === 'string' && a.name.startsWith(jobName('').trim()))
  for (const a of ours) await orca.editAutomation(a.id, [paused ? '--disabled' : '--enabled'])
  updateState(home, (s) => ({ ...s, paused }), env)
  writeMirrors(home, botId, await orca.listAutomations(), { ...goalMirrorBindings(home, env), env })
  return ours.map((a) => a.id)
}

// Why Run now found no automation. A goal check-in exists only for an active
// goal with an item and a check-in schedule; reconcile never creates one
// otherwise, so "reconcile first" would send the owner in a circle.
function missingJobReason({ bot, home, job, goal, name, env }) {
  if (job === CHECKIN_JOB) {
    const g = listGoals(home, env).find(x => x.slug === goal)
    if (!g) return `${bot} has no goal ${goal}`
    if (g.status !== 'active') return `goal ${goal} is ${g.status}; only active goals have check-ins`
    if (!g.checkin) return `goal ${goal} has no check-in schedule, so it has no check-in to run; agree a schedule with the owner (goal_checkin_schedule) to create one`
  }
  if (readState(home, env).jobModelWarning) return `${bot} has no ${name} automation; clear the model hold first, then reconcile`
  return `${bot} has no ${name} automation; reconcile first`
}

export async function runNow({ bot, job, goal = null, orca, env = process.env, onWarning = console.warn }) {
  const home = botHome(bot, env)
  const botId = botIdOf(home)
  const name = job === CHECKIN_JOB ? checkinName(goal) : jobName(job)
  const a = findJob(await orca.listAutomations(), botId, name)[0]
  if (!a) throw new Error(missingJobReason({ bot, home, job, goal, name, env }))
  // Serialize plugin callers across processes before any precheck mutates inputs.
  const token = randomUUID()
  updateState(home, s => {
    const lease = s.manualDispatches?.[a.id]
    if (lease && lease.expires > Date.now()) throw new Error(`${name}: Run now is already preparing a run; inspect automation history before retrying`)
    return { ...s, manualDispatches: { ...s.manualDispatches, [a.id]: { token, expires: Date.now() + 120000 } } }
  }, env)
  const renew = () => updateState(home, s => {
    if (s.manualDispatches?.[a.id]?.token !== token || s.manualDispatches[a.id].expires <= Date.now()) throw new Error(`${name}: Run now lease expired; inspect automation history before retrying`)
    return { ...s, manualDispatches: { ...s.manualDispatches, [a.id]: { token, expires: Date.now() + 120000 } } }
  }, env)
  // Renew while awaiting history, precheck or dispatch; verify ownership again
  // immediately before dispatch so a stalled caller cannot use a reclaimed lease.
  const renewal = setInterval(() => { try { renew() } catch { /* The synchronous ownership checks retry transient failures. */ } }, 30000)
  renewal.unref?.()
  try {
    let runs
    try { runs = await orca.automationRuns?.(a.id) } catch { /* Older or unavailable history must not disable manual runs. */ }
    if (!Array.isArray(runs)) onWarning(`${name}: automation history unavailable; in-flight runs could not be checked. Run now will proceed and may overlap an existing run.`)
    const active = runs?.find(isLiveRun)
    if (active) throw new Error(`${name}: ${typeof active.trigger === 'string' && /^[a-z_-]{1,32}$/.test(active.trigger) ? `${active.trigger} ` : ''}run ${active.id} is already in flight`)
    // Run now bypasses Orca's precheck, so write the digest here first.
    renew()
    const r = await runPrecheck({ bot, job, goal, home, orca, env, force: true })
    // An empty delivery window is an expected outcome, not a failure.
    if (!r.run) throw Object.assign(new Error(`${name}: ${r.reason}`), r.nothingToDeliver ? { code: 'nothing_to_deliver', reason: r.reason } : {})
    pruneRunCorrelations(home, env)
    const pendingPath = runCorrelationPath(`pending:${a.id}:${r.precheck.id}`)
    const facts = readState(home, env).healthRuns?.[r.precheck.id] || { ...r.precheck, key: goal ? `${job} ${goal}` : job, inputs: r.inputs || runInputs(readState(home, env), job) }
    writeInHome(home, pendingPath, JSON.stringify({ automationId: a.id, precheck: r.precheck.id, at: Date.now() }), env)
    try {
      renew()
      const dispatched = await orca.runAutomation(a.id)
      if (dispatched?.run?.id) {
        let bound = false
        try { updateState(home, s => {
          bound = false
          if (!s.healthRuns?.[r.precheck.id]) return s
          bound = true
          return { ...s, healthRuns: { ...s.healthRuns, [r.precheck.id]: { ...s.healthRuns[r.precheck.id], automationRun: dispatched.run.id } } }
        }, env) } catch { bound = false }
        // State binding is sufficient; the independent receipt also survives eviction.
        try { writeInHome(home, runCorrelationPath(dispatched.run.id), JSON.stringify({ run: dispatched.run.id, key: goal ? `${job} ${goal}` : job, precheck: r.precheck.id, facts, at: Date.now() }), env) }
        catch { if (!bound) throw new Error(`${name}: run started, but its report correlation could not be saved; inspect automation history before retrying`) }
      }
      return a.id
    } finally {
      try { removeInHome(home, pendingPath, env) } catch { /* Expiry handles failed cleanup without masking dispatch. */ }
    }
  } finally {
    clearInterval(renewal)
    try { updateState(home, s => {
      if (s.manualDispatches?.[a.id]?.token !== token) return s
      const manualDispatches = { ...s.manualDispatches }; delete manualDispatches[a.id]
      return { ...s, manualDispatches }
    }, env) } catch { /* A failed cleanup expires; never mask an accepted dispatch. */ }
  }
}

// Unenroll (the uninstall path): remove the bot's orca-goals automations, its
// orca-goals MCP registration and the copied runtime (mind/bin, mind/lib,
// mind/templates, mind/VERSION). Everything the bot wrote stays: USER.md, dreams/, goals/,
// proposals/, cron.d/, mind/jobs, mind/digest, mind/reports, mind/state/.
export async function planUnenroll({ bot, orca, env = process.env }) {
  const home = botHome(bot, env)
  const botId = botIdOf(home)
  if (!botId) throw new Error(`${bot}: no bot.json at ${home}`)
  const steps = []
  for (const a of await orca.listAutomations()) {
    if (a.bot && a.bot.botId === botId && typeof a.name === 'string' && a.name.startsWith(jobName('').trim())) {
      steps.push({ kind: 'remove-automation', id: a.id, args: ['automations', 'remove', a.id] })
    }
  }
  const tools = await orca.botTools(botId)
  if ((tools.own || []).some((t) => t.name === MCP_NAME)) steps.push({ kind: 'remove-mcp', args: ['bot', 'tools', 'rm', MCP_NAME, ...orcaBotArgs(botId)] })
  for (const rel of ['mind/bin', 'mind/lib', 'mind/templates', 'mind/VERSION']) if (existsSync(join(home, rel))) steps.push({ kind: 'remove-runtime', rel })
  if (existsSync(join(home, 'cron.d'))) steps.push({ kind: 'mirrors' })
  return { bot, botId, home, steps }
}

export async function applyUnenroll(p, { orca, env = process.env }) {
  const done = []
  // The hold keeps the worker's automatic apply from enrolling the bot
  // again, however it was unenrolled (palette or headless script). It is
  // written before the first removal, so a cleanup that fails partway still
  // holds the bot. It ends when the worker sees the bot leave the Bots
  // selection, or on the next enrollment (Apply settings, or enroll.mjs
  // --apply).
  updateState(p.home, state => ({ ...state, dreamForgetCommands: false, autoApplyHold: { at: new Date().toISOString() }, ownerAway: {
    ...state.ownerAway, digest: { enabled: false, revision: (state.ownerAway?.digest?.revision ?? 0) + 1 },
  } }), env)
  for (const s of p.steps) {
    if (s.kind === 'remove-automation' || s.kind === 'remove-mcp') await orca.call(s.args)
    else if (s.kind === 'remove-runtime') removeInHome(p.home, s.rel, env)
    else if (s.kind === 'mirrors') writeMirrors(p.home, p.botId, await orca.listAutomations(), { ...goalMirrorBindings(p.home, env), env })
    s.applied = true
    done.push(s.kind)
  }
  updateState(p.home, state => {
    const clearSeen = entry => {
      const upkeep = { ...entry }
      delete upkeep.automationSeen; delete upkeep.creating
      if (upkeep.reason === 'automation was deleted') {
        if (upkeep.ownerEnabled !== false) delete upkeep.enabled
        delete upkeep.reason
      }
      return upkeep
    }
    return { ...state, memoryUpkeep: clearSeen(state.memoryUpkeep), memoryUpkeepError: null, relationshipUpkeep: clearSeen(state.relationshipUpkeep), relationshipUpkeepError: null, ideasUpkeep: clearSeen(state.ideasUpkeep), ideasUpkeepError: null }
  }, env)
  return done
}

// Default-on additive job upgrade: existing schedules stay owner-controlled.
export function reconcileMemoryUpkeep(opts) {
  return reconcileUpkeep('memory-upkeep', 'memoryUpkeep', opts)
}
export function reconcileRelationshipUpkeep(opts) {
  return reconcileUpkeep('relationships', 'relationshipUpkeep', opts)
}
async function reconcileUpkeep(job, key, { bot, orca, settings = {}, env = process.env, platform = HOST.platform }) {
  const home = botHome(bot, env)
  if (!existsSync(join(home, 'mind/VERSION'))) return false
  const state = readState(home, env); const botId = botIdOf(home)
  if (!botId) throw new Error('bot.json has no id')
  const upkeepSettings = Object.fromEntries(LAUNCH_SETTING_KEYS.map(key => [key, settings[key] ?? DEFAULTS[key]]))
  updateState(home, s => ({ ...s, upkeepSettings }), env)
  const found = findJob(await orca.listAutomations(), botId, jobName(job))
  if (state[key]?.enabled === false) {
    for (const a of found) await orca.call(['automations', 'remove', a.id])
    return found.length > 0
  }
  if (found.length) { updateState(home, s => ({ ...s, [key]: { ...s[key], automationSeen: true, creating: false } }), env); return false }
  if (state[key]?.automationSeen && !state[key]?.creating) { updateState(home, s => ({ ...s, [key]: { ...s[key], enabled: false, reason: 'automation was deleted' } }), env); return false }
  const warning = await rejectedAgentModel({ home, agent: botAgentOf(home) || 'claude', settings, orca, automations: await orca.listAutomations(), botId, env })
  if (warning) throw modelHoldError(warning)
  const spec = jobSpec(job, { bot, home, nodePath: state.nodePath || stableNode(settings.nodePath || '', { platform, env }), settings, agent: botAgentOf(home) || 'claude', platform })
  updateState(home, s => ({ ...s, [key]: { ...s[key], creating: true } }), env)
  await createJobAutomation(orca, createArgs(botId, spec, { disabled: state.paused === true }))
  // Record the launch so a later reconcile can tell it from an owner pin.
  updateState(home, s => ({ ...recordLaunch(s, job, { ...s.jobSettings?.[job], ...launchRecord(spec), ownerOverride: undefined }), [key]: { ...s[key], automationSeen: true, creating: false } }), env)
  return true
}

export async function reconcileIdeas(opts) {
  // A model hold on Ideas must not also hold the owner's delivery times.
  let changed = false, failure = null
  try { changed = await reconcileUpkeep('ideas', 'ideasUpkeep', opts) } catch (error) { failure = error }
  await reconcileDeliveryPreference(opts)
  if (failure) throw failure
  return changed
}
function rememberDeliveryTrigger(home, trigger, env) {
  if (typeof trigger !== 'string') return
  updateState(home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, trigger, pendingTrigger: s.deliveryPolicy?.pendingTrigger === trigger ? null : s.deliveryPolicy?.pendingTrigger } }), env)
}
export async function reconcileDeliveryPreference({ bot, orca, env = process.env }) {
  const home = botHome(bot, env)
  const trigger = readState(home, env).deliveryPolicy?.pendingTrigger
  if (!trigger) return
  const found = findJob(await orca.listAutomations(), botIdOf(home), jobName('inbox-delivery'))
  if (!found.length) throw new Error('Delivery preferences saved; press Apply settings in the Background mind panel to restore the delivery job')
  for (const job of found) if (job.rrule !== trigger) await orca.call(['automations', 'edit', job.id, '--trigger', trigger])
  rememberDeliveryTrigger(home, trigger, env)
}

// Activation updates launches for enrolled bots without restoring deleted jobs
// or changing schedules, prompts, pause state or goal links.
export async function reconcileLaunches({ bot, orca, settings = {}, env = process.env }) {
  const home = botHome(bot, env)
  if (!existsSync(join(home, 'mind/VERSION'))) return false
  const botId = botIdOf(home)
  const agent = agentOf(home, await orca.botTools(botId))
  const state = readState(home, env)
  const automations = await orca.listAutomations()
  seedLaunchSince({ home, automations, botId, env })
  const warning = await rejectedAgentModel({ home, agent, settings, orca, automations, botId, env, recordFailures: true })
  if (warning) {
    updateState(home, s => ({ ...s, jobModelWarning: warning }), env)
    throw modelHoldError(warning)
  }
  const requests = {}
  let changed = false
  for (const job of [...SYSTEM_JOBS, 'memory-upkeep', 'relationships', 'ideas', CHECKIN_JOB]) {
    const requested = { agent, ...resolveLaunch(agent, settings, job) }
    requests[job] = requested
    const prefix = `${jobName(CHECKIN_JOB)} `
    const found = automations.filter(a => a.bot?.botId === botId && (job === CHECKIN_JOB ? a.name?.startsWith(prefix) : a.name === jobName(job)))
    for (const a of found) {
      const spec = { ...requested, name: a.name, prompt: a.prompt, precheck: typeof a.precheck === 'object' ? a.precheck?.command ?? null : a.precheck ?? null, rrule: a.rrule }
      const settingsKey = launchSettingsKey(job, a.name)
      const baseline = job === CHECKIN_JOB ? state : readState(home, env)
      const steps = reconcileJob({ bot, botId, automations: [a], job, spec, applied: baseline.jobSettings?.[settingsKey] ?? baseline.jobSettings?.[job], paused: a.enabled === false, previousRequest: baseline.jobLaunchRequests?.[settingsKey] ?? baseline.jobLaunchRequests?.[job] })
      if (job === CHECKIN_JOB) requests[settingsKey] = requested
      for (const step of steps) if (['edit-automation', 'record-job-launch'].includes(step.kind)) {
        if (step.kind === 'edit-automation') await orca.call(step.args)
        updateState(home, s => recordLaunch(s, settingsKey, {...s.jobSettings?.[settingsKey],...step.spec, ownerOverride: step.kind === 'record-job-launch' && step.spec.ownerOverride === true || undefined}), env)
        if (step.kind === 'edit-automation') changed = true
      }
    }
  }
  updateState(home, s => ({ ...s, jobLaunchRequests: requests, jobModelWarning: null }), env)
  return changed
}
