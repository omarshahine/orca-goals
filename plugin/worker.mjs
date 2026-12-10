// orca-goals plugin worker. It never thinks: it runs enrollment, reconcile,
// pause, resume, run-now and unenroll through the orca CLI (KD7, KTD1), answers the
// panel through orca.panels.handle and keeps the status bar count (R27, R28).
import { validSettings } from './lib/settings-reply.mjs'
import { taskDetails } from './lib/task-details.mjs'
import { LAUNCH_SETTING_KEYS } from './lib/jobs.mjs'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS, apply, applyUnenroll, plan, planUnenroll, reconcileMemoryUpkeep, reconcileRelationshipUpkeep, reconcileIdeas, reconcileRuntime, reconcileLaunches, runtimeStamp, runNow, setPaused } from './lib/enroll.mjs'
import { writeMirrors } from './lib/mirror.mjs'
import { createOrca } from './lib/orca.mjs'
import { feedInteraction, feedPage } from './lib/feed.mjs'
import { overview, statusFor } from './lib/overview.mjs'
import { goalItems } from './lib/tools/goals.mjs'
import { botHome, botsRoot, isHomeEntry } from './lib/paths.mjs'
import { formatBotList, isBotName, parseBotList } from './lib/bot-names.mjs'
import { readJson, readText } from './lib/files.mjs'
import { botIdOf } from './lib/precheck.mjs'
import { updateState } from './lib/state.mjs'
import { repairProposals } from './lib/tools/proposals.mjs'
import { jobHealth } from './lib/health.mjs'
import { REMOTE_BUDGET_MS, hostsFrom, limitCalls, readRemoteHost } from './lib/hosts.mjs'

const pluginRoot = dirname(fileURLToPath(import.meta.url))
export const RUN_JOBS = ['dream', 'study', 'skill-review']
const STATUS_EVERY_MS = 15 * 60 * 1000

// The Bots setting: comma-separated bot names (lib/bot-names.mjs).
export function parseBots(value) {
  return parseBotList(value)
}

// The default selects only homes already carrying this plugin's enrollment
// marker, preserving controls after an upgrade without hard-coded bot names.
export function enrolledBots(env = process.env) {
  let entries
  try {
    entries = readdirSync(botsRoot(env), { withFileTypes: true })
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
  return entries.filter((e) => isHomeEntry(botsRoot(env), e)).flatMap((e) => {
    const home = join(botsRoot(env), e.name)
    if (!existsSync(join(home, 'mind', 'VERSION'))) return []
    const name = readJson(join(home, 'bot.json'), {})?.name
    if (!isBotName(name)) return []
    return botHome(name, env) === home ? [name] : []
  }).sort()
}

async function readSettings(orca, env, strict = false) {
  let s = {}
  let failed = false
  try {
    // An invalid reply is a failed read: a strict (automatic) read stops, so
    // nothing is refreshed from guessed defaults.
    const got = validSettings(await orca.host.call('settings.get'))
    if (!got.ok) throw new Error(got.reason)
    s = got.value
  } catch (err) {
    failed = true
    orca.log(`settings.get failed: ${err && err.message}`)
    if (strict) throw err
  }
  const settings = { bots: '@enrolled', ...DEFAULTS, ...s }
  // A Bots value that is not text or does not parse is a failed read too: a
  // strict read stops, a read-only one falls back to the enrolled bots.
  if (!failed) {
    try {
      if (typeof settings.bots !== 'string') throw new Error(`bad bot list: ${settings.bots === null ? 'null' : Array.isArray(settings.bots) ? 'a list' : `a ${typeof settings.bots}`}, not text`)
      parseBotList(settings.bots)
    } catch (err) {
      failed = true
      orca.log(`settings.get failed: Bots setting: ${err.message}`)
      if (strict) throw err
      settings.bots = '@enrolled'
    }
  }
  // So is a supplied Knowledge bots list that is not text or does not parse:
  // an action never runs with an unreadable opt-in list.
  if (!failed && settings.knowledgeBots !== undefined) {
    try {
      if (typeof settings.knowledgeBots !== 'string') throw new Error(`bad bot list: a ${Array.isArray(settings.knowledgeBots) ? 'list' : typeof settings.knowledgeBots}, not text`)
      parseBotList(settings.knowledgeBots)
    } catch (err) {
      failed = true
      orca.log(`settings.get failed: Knowledge bots setting: ${err.message}`)
      if (strict) throw err
    }
  }
  // An unread or malformed settings reply is not an owner choice: leave knowledgeBots absent
  // so reconcile keeps each bot's recorded Knowledge flag.
  if (failed) delete settings.knowledgeBots
  if (settings.bots === '@enrolled') settings.bots = formatBotList(enrolledBots(env))
  return settings
}

// Run fn for each enrolled bot; one bot's failure never stops the others.
async function eachBot(orca, fn, env) {
  // Commands write, so they never act on guessed defaults: an unreadable or
  // invalid settings reply changes nothing.
  let settings
  try { settings = await readSettings(orca, env, true) }
  catch (err) { return `Settings unavailable (${err && err.message}); nothing changed.` }
  const lines = []
  for (const bot of parseBots(settings.bots)) {
    try {
      lines.push(`${bot}: ${await fn(bot, settings)}`)
    } catch (err) {
      lines.push(`${bot}: failed: ${err && err.message}`)
      orca.log(`${bot}: ${err && err.stack}`)
    }
  }
  return lines.join('\n') || 'No bots in the orca-goals Bots setting.'
}

// A panel request names one bot; it must be one in the Bots setting.
// Actions read settings strictly; read-only requests (task details, feed)
// keep the enrolled-bot fallback when settings are briefly unavailable.
async function settingsBot(orca, bot, env, strict = true) {
  const bots = parseBots((await readSettings(orca, env, strict)).bots)
  if (typeof bot !== 'string' || !bots.includes(bot)) {
    const err = new Error(`not a bot in the orca-goals Bots setting: ${bot}`)
    err.code = 'bad_bot'
    throw err
  }
  return bot
}

// A created job, or an edit that sets or clears its agent, model or effort;
// prompt-, precheck-, trigger- and pause-only edits are not launch changes.
function launchStep(step) {
  if (step.kind === 'create-automation') return true
  return step.kind === 'edit-automation' && ['--agent', '--model', '--effort'].some(flag => step.args?.includes(flag))
}

export default function activate(orca, deps = {}) {
  const cli = deps.cli || createOrca(undefined, { local: true })
  const env = deps.env || process.env
  // Orca's worker API logs at info only; a worker's stderr lands in
  // `orca plugin logs` above info, so held model updates stand out there.
  const warn = deps.warn || (line => { console.warn(`warning: ${line}`) })
  let historyReads = 0
  const historyWaiters = []
  const historyCache = new Map()
  function historyFor(id) {
    const cached = historyCache.get(id)
    if (cached) return cached.promise
    const entry = { promise: readHistory(id) }
    historyCache.set(id, entry)
    // Bound entries even when automations are repeatedly replaced.
    if (historyCache.size > 256) historyCache.delete(historyCache.keys().next().value)
    entry.promise.then(() => { if (historyCache.get(id) === entry) historyCache.delete(id) }, () => { if (historyCache.get(id) === entry) historyCache.delete(id) })
    return entry.promise
  }
  async function readHistory(id) {
    if (historyReads >= 3) await new Promise(resolve => historyWaiters.push(resolve))
    else historyReads++
    try { return await cli.automationRuns(id) }
    finally {
      const next = historyWaiters.shift()
      if (next) next()
      else historyReads--
    }
  }
  const expectedRuntime = runtimeStamp(pluginRoot)
  // Only homes carrying existing enrollment consent are eligible. This
  // updates plugin-owned files and adds default-on upkeep, preserving existing schedules and explicit off switches.
  // No prototype: a bot may be named constructor or __proto__.
  const runtimeErrors = Object.create(null)
  const runtimeReady = (async () => {
    let refreshed = 0, launchesChanged = 0, errors = 0, holds = 0
    let settings
    try { settings = await readSettings(orca, env, true) }
    catch { orca.log('activation: settings unavailable; no bots refreshed'); return } // Never guess the selected bots for an automatic write.
    for (const bot of parseBots(settings.bots)) {
      try {
        reconcileRuntime({ bot, pluginRoot, env })
      }
      catch (err) { errors++; runtimeErrors[bot] = err.message; orca.log(`runtime ${bot}: ${err.message}`); continue }
      const errorsBefore = errors
      if (!existsSync(join(botHome(bot, env), 'mind/VERSION'))) continue
      const activationHistory = new Map()
      const activationCli = { ...cli, automationRuns: id => {
        if (!activationHistory.has(id)) activationHistory.set(id, historyFor(id))
        return activationHistory.get(id)
      } }
      let launchError = null
      try { if (await reconcileLaunches({ bot, orca: activationCli, settings, env })) launchesChanged++ }
      catch (err) {
        if (err.code === 'model_hold') { holds++; launchError = `Job model update held: ${err.message}`; warn(`${bot}: ${launchError}`) }
        else { errors++; launchError = `Job model update failed: ${err.message}`; orca.log(launchError) }
      }
      try { updateState(botHome(bot, env), s => ({ ...s, jobModelWarning: launchError }), env) }
      catch (err) { orca.log(`Could not record model health: ${err.message}`) }
      let upkeepError = null
      try { await reconcileMemoryUpkeep({ bot, orca: activationCli, pluginRoot, settings, env }) }
      catch (err) {
        upkeepError = `Memory upkeep setup failed: ${err.message}`
        if (err.code === 'model_hold') warn(`${bot}: ${upkeepError}`)
        else { errors++; orca.log(upkeepError) }
      }
      try { updateState(botHome(bot, env), s => ({ ...s, memoryUpkeepError: upkeepError }), env) }
      catch (err) { orca.log(`Could not record upkeep health: ${err.message}`) }
      let ideasError = null
      try { await reconcileIdeas({ bot, orca: activationCli, settings, env }) }
      catch (error) {
        ideasError = `Ideas automation setup failed: ${error.message}`
        if (error.code === 'model_hold') warn(`${bot}: ${ideasError}`)
        else { errors++; orca.log(ideasError) }
      }
      try { updateState(botHome(bot, env), s => ({ ...s, ideasUpkeepError: ideasError }), env) }
      catch (error) { orca.log(`Ideas warning could not be recorded: ${error.message}`) }
      let relationshipError = null
      try { await reconcileRelationshipUpkeep({ bot, orca: activationCli, pluginRoot, settings, env }) }
      catch (error) {
        relationshipError = `Relationship automation setup failed: ${error.message}`
        if (error.code === 'model_hold') warn(`${bot}: ${relationshipError}`)
        else { errors++; orca.log(relationshipError) }
      }
      try { updateState(botHome(bot, env), s => ({ ...s, relationshipUpkeepError: relationshipError }), env) }
      catch (error) { orca.log(`Relationship warning could not be recorded: ${error.message}`) }

      // A bot whose launch or upkeep setup failed is counted in errors only.
      if (errors === errorsBefore && !launchError && !upkeepError && !ideasError && !relationshipError) refreshed++
    }
    orca.log(`activation: bots refreshed=${refreshed}, bots with launch changes=${launchesChanged}, errors=${errors}, model holds=${holds}; agentModels are provider-specific, verify IDs against the agent’s available models`)
  })()
  function requireRuntime(bot) {
    if (!existsSync(join(botHome(bot, env), 'mind/VERSION'))) throw new Error(`${bot} is not enrolled; run Enroll or reconcile bots`)
    if (runtimeErrors[bot]) throw new Error(`runtime upgrade incomplete: ${runtimeErrors[bot]}; run Enroll or reconcile bots`)
    if (readText(join(botHome(bot, env), 'mind/VERSION'), '').trim() !== expectedRuntime) throw new Error('runtime is incompatible; run Enroll or reconcile bots')
  }
  const settingsOf = (s) => ({ ...Object.fromEntries(LAUNCH_SETTING_KEYS.map(key => [key, s[key]])), dreamTime: s.dreamTime, studyTime: s.studyTime, skillReviewDaily: s.skillReviewDaily, skillReviewDay: s.skillReviewDay, skillReviewTime: s.skillReviewTime, knowledgeBots: s.knowledgeBots })

  // The status bar counts what awaits the owner across bots. Reading files only:
  // no orca CLI call, no writes.
  async function refreshStatus(o = null) {
    try {
      await runtimeReady
      const view = o || overview(parseBots((await readSettings(orca, env)).bots), { env })
      await orca.host.call('statusBar.update', statusFor(view))
    } catch (err) {
      orca.log(`status bar: ${err && err.message}`)
    }
  }

  orca.commands.register('reconcile', () =>
    eachBot(orca, async (bot, s) => {
      await runtimeReady
      const p = await plan({ bot, orca: cli, pluginRoot, env, settings: settingsOf(s) })
      const done = await apply(p, { orca: cli, pluginRoot, env })
      delete runtimeErrors[bot]
      updateState(botHome(bot, env), s => ({ ...s, memoryUpkeepError: null, relationshipUpkeepError: null }), env)
      orca.log(`reconcile: steps=${done.length}, launches changed=${p.steps.filter(launchStep).length}, errors=0`)
      const notes = p.steps.filter((x) => x.note).map((x) => x.note)
      return `${done.length} steps (${[...new Set(done)].join(', ')})${notes.length ? `; ${notes.join('; ')}` : ''}`
    }, env),
  )
  orca.commands.register('pause', () => eachBot(orca, async (bot) => `paused ${(await setPaused({ bot, orca: cli, env, paused: true })).length} automations`, env))
  orca.commands.register('resume', () => eachBot(orca, async (bot) => `resumed ${(await setPaused({ bot, orca: cli, env, paused: false })).length} automations`, env))
  orca.commands.register('unenroll', () =>
    eachBot(orca, async (bot) => {
      await runtimeReady
      const p = await planUnenroll({ bot, orca: cli, env })
      return `removed: ${(await applyUnenroll(p, { orca: cli, env })).join(', ')}; the bot's own files are kept`
    }, env),
  )
  for (const job of RUN_JOBS) orca.commands.register(`${job}-now`, () => eachBot(orca, async (bot) => {
    await runtimeReady
    requireRuntime(bot)
    historyCache.clear()
    const warnings = []
    const started = await runNow({ bot, job, orca: cli, env, onWarning: warning => warnings.push(warning) })
    return `started ${started}${warnings.length ? `; ${warnings.join("; ")}` : ""}`
  }, env))
  orca.commands.register('refresh-status', async () => {
    await refreshStatus()
    return 'refreshed'
  })

  // Panel: everything it shows, per bot. Opening the panel also refreshes the
  // cron.d mirrors of enrolled bots (KTD8), unless it asks not to.
  orca.panels.handle('mind.overview', async (input) => {
    await runtimeReady
    let settings, settingsError
    try { settings = await readSettings(orca, env, true) }
    catch (err) { settingsError = `settings unavailable: ${err.message}`; settings = { bots: formatBotList(enrolledBots(env)) } }
    const bots = parseBots(settings.bots)
    const errors = Object.create(null)
    if (settingsError) for (const b of bots) errors[b] = settingsError
    if (!settingsError && (!input || input.refreshMirrors !== false)) {
      let automations = null
      try {
        automations = await cli.listAutomations()
      } catch (err) {
        for (const b of bots) errors[b] = `could not read automations: ${err && err.message}`
      }
      if (automations) {
        for (const b of bots) {
          try {
            const home = botHome(b, env)
            const botId = botIdOf(home)
            if (botId && existsSync(join(home, 'mind', 'VERSION'))) {
              writeMirrors(home, botId, automations, { goalItems: goalItems(home, env), env })
              // Finish any proposal file a crash left behind its state record.
              repairProposals(home, env)
            }
          } catch (err) {
            errors[b] = `mirrors: ${err && err.message}`
          }
        }
      }
    }
    const o = overview(bots, { env, expectedRuntime })
    for (const b of o.bots) {
      if (errors[b.bot]) b.mirrorError = errors[b.bot]
      if (runtimeErrors[b.bot]) b.runtimeError = runtimeErrors[b.bot]
    }
    await Promise.all(o.bots.flatMap(b => (b.jobs || []).map(async job => {
      let latest = null
      if (job.ours && cli.automationRuns) {
        try { latest = (await historyFor(job.id))?.[0] || null }
        catch (err) { job.historyError = err.message }
      }
      if (job.ours) job.health = jobHealth(botHome(b.bot, env), job.key, latest, env)
    })))
    await refreshStatus(o)
    return o
  })

  // Hosts for the panel's host picker: this computer, named as Orca names it,
  // and this computer's paired Orca servers with their bots. The plugin API
  // does not say which chat is open (issue 1), so the owner picks. Every CLI
  // call here goes through one pool of processes shared with remote reads.
  // Discovery reads this computer (`cli` pins --environment local), and one
  // discovery runs at a time: overlapping requests share it.
  const remoteCall = deps.remoteCall || limitCalls(args => cli.call(args))
  const remoteBudgetMs = deps.remoteBudgetMs || REMOTE_BUDGET_MS
  // Discovery answers the panel's 30 s mind.hosts request.
  const discoveryBudgetMs = deps.discoveryBudgetMs || 25000
  let discovery = null
  let lastHosts = null
  function hosts() {
    if (discovery) return discovery
    const deadline = Date.now() + discoveryBudgetMs
    discovery = (async () => {
      // Each part must succeed: a failed pairing list would silently drop
      // servers with no bots, so the panel keeps its last list and says so.
      const [list, name, environments] = await Promise.all([
        remoteCall(['bot', 'list'], { deadline }),
        remoteCall(['host', 'name'], { deadline }).then(r => r?.machineName, () => null),
        remoteCall(['environment', 'list'], { deadline }).catch(err => { throw Object.assign(new Error(`could not read this computer's paired servers: ${err?.message || err}`), { code: err?.code || 'unavailable' }) }),
      ])
      lastHosts = hostsFrom(list, name, environments)
      return lastHosts
    })()
    discovery.then(() => { discovery = null }, () => { discovery = null })
    return discovery
  }
  orca.panels.handle('mind.hosts', () => hosts())

  // One paired server's orca-goals jobs, newest runs and items needing the
  // owner, read through Orca's CLI with --environment; never its files. At
  // most one read per host: a refresh while one runs, discovery included,
  // shares its answer. The read budget starts when the request arrives and
  // covers discovery too, so a busy pool cannot push it past the panel's
  // 120 s deadline.
  const remoteReads = new Map()
  orca.panels.handle('mind.remote', async input => {
    const environment = input?.environment
    if (typeof environment !== 'string' || !environment) throw Object.assign(new Error(`not a paired Orca server: ${environment}`), { code: 'bad_host' })
    const running = remoteReads.get(environment)
    if (running) return running
    const deadline = Date.now() + remoteBudgetMs
    const read = (async () => {
      const find = list => list?.paired.find(h => h.environment === environment) ?? null
      // A host the last discovery listed as reachable is read by its id
      // straight away; the read itself shows whether it still answers.
      let found = find(lastHosts)
      if (!found || found.reachable === false) {
        let timer
        const late = Symbol('late')
        try {
          const answer = await Promise.race([hosts(), new Promise(resolve => { timer = setTimeout(() => resolve(late), Math.max(0, deadline - Date.now())) })])
          if (answer === late) {
            if (!found) throw Object.assign(new Error('timeout: paired hosts were not listed within the refresh budget'), { code: 'timeout' })
          } else found = find(answer)
        } catch (err) {
          if (!found) throw err
        } finally { clearTimeout(timer) }
      }
      const host = found
      if (!host) throw Object.assign(new Error(`not a paired Orca server: ${environment}`), { code: 'bad_host' })
      if (host.reachable === false) throw Object.assign(new Error(`${host.name} is not reachable${host.error ? `: ${host.error}` : ''}`), { code: 'unavailable' })
      return readRemoteHost(remoteCall, host, { budgetMs: Math.max(0, deadline - Date.now()) })
    })()
    remoteReads.set(environment, read)
    try { return await read } finally { if (remoteReads.get(environment) === read) remoteReads.delete(environment) }
  })

  orca.panels.handle('mind.task.details', async input => {
    await runtimeReady
    const bot = await settingsBot(orca, input?.bot, env, false)
    requireRuntime(bot)
    return taskDetails(botHome(bot, env), input?.id, { env, history: cli.automationRuns ? readHistory : null })
  })

  orca.panels.handle('mind.feed.read', async input => { await runtimeReady; const bot = await settingsBot(orca, input?.bot, env, false); requireRuntime(bot); return feedPage(botHome(bot, env), input, env) })
  orca.panels.handle('mind.feed.interact', async input => {
    await runtimeReady
    const bot = await settingsBot(orca, input?.bot, env)
    requireRuntime(bot)
    return feedInteraction(botHome(bot, env), input, env)
  })
  orca.panels.handle('mind.run', async (input) => {
    await runtimeReady
    const bot = await settingsBot(orca, input && input.bot, env)
    const job = input && input.job
    if (!RUN_JOBS.includes(job)) throw Object.assign(new Error(`unknown job: ${job}`), { code: 'bad_job' })
    requireRuntime(bot)
    historyCache.clear()
    const warnings = []
    const started = await runNow({ bot, job, orca: cli, env, onWarning: warning => warnings.push(warning) })
    return { started, ...(warnings.length ? { warnings } : {}) }
  })

  orca.panels.handle('mind.pause', async (input) => {
    const bot = await settingsBot(orca, input && input.bot, env)
    const paused = input && input.paused === true
    const ids = await setPaused({ bot, orca: cli, paused, env })
    const o = overview(parseBots((await readSettings(orca, env)).bots), { env })
    await refreshStatus(o)
    orca.panels.post('mind.changed', { bot })
    return { paused, automations: ids.length }
  })

  void refreshStatus()
  const timer = setInterval(() => void refreshStatus(), STATUS_EVERY_MS)
  if (timer.unref) timer.unref()
  activeTimer = timer
}

let activeTimer = null

export function deactivate() {
  if (activeTimer) clearInterval(activeTimer)
  activeTimer = null
}
