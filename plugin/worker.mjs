// orca-goals plugin worker. It never thinks: it runs enrollment, reconcile,
// pause, resume, run-now and unenroll through the orca CLI (KD7, KTD1), answers the
// panel through orca.panels.handle and keeps the status bar count (R27, R28).
import { validSettings, validateBotListSettings } from './lib/settings-reply.mjs'
import { taskDetails } from './lib/task-details.mjs'
import { LAUNCH_SETTING_KEYS } from './lib/jobs.mjs'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeApply, knowledgeState, settingsFingerprint } from './lib/auto-apply.mjs'
import { DEFAULTS, apply, applyUnenroll, plan, planUnenroll, reconcileMemoryUpkeep, reconcileRelationshipUpkeep, reconcileIdeas, reconcileRuntime, reconcileLaunches, runtimeStamp, runNow, setPaused } from './lib/enroll.mjs'
import { writeMirrors } from './lib/mirror.mjs'
import { createOrca } from './lib/orca.mjs'
import { feedInteraction, feedPage } from './lib/feed.mjs'
import { knowledgeReview } from './lib/knowledge-review.mjs'
import { overview, statusFor } from './lib/overview.mjs'
import { goalMirrorBindings } from './lib/tools/goals.mjs'
import { botHome, botsRoot, isHomeEntry } from './lib/paths.mjs'
import { formatBotList, isBotName, parseBotList } from './lib/bot-names.mjs'
import { readJson, readText } from './lib/files.mjs'
import { botIdOf } from './lib/precheck.mjs'
import { readStateFields, updateState } from './lib/state.mjs'
import { repairProposals } from './lib/tools/proposals.mjs'
import { jobHealth } from './lib/health.mjs'
import { keyFromAutomationName } from './lib/reports.mjs'
import { cancelOverdueRuns } from './lib/run-status.mjs'
import { REMOTE_BUDGET_MS, hostsFrom, limitCalls, readRemoteHost } from './lib/hosts.mjs'

const pluginRoot = dirname(fileURLToPath(import.meta.url))
export const RUN_JOBS = ['dream', 'study', 'skill-review']
const STATUS_EVERY_MS = 15 * 60 * 1000
// Saved settings apply themselves: a short pause after a change, a check
// every minute for hosts without settings change events, and a ten-minute
// wait before retrying a bot whose apply failed with the same settings.
const AUTO_APPLY_DELAY_MS = 1500
const AUTO_APPLY_EVERY_MS = 60 * 1000
const AUTO_RETRY_MS = 10 * 60 * 1000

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
  if (!failed) validateBotListSettings(settings, (err, label, key) => {
    failed = true
    const message = `${label} setting: ${err.message}`
    orca.log(`settings.get failed: ${message}`)
    if (strict) throw key === 'dreamForgetBots' ? new Error(message) : err
    if (key === 'bots') settings.bots = '@enrolled'
  })
  // Without a valid settings reply, the read-only fallback has no opt-ins.
  if (failed) {
    delete settings.knowledgeBots
    delete settings.dreamForgetBots
  }
  if (settings.bots === '@enrolled') settings.bots = formatBotList(enrolledBots(env))
  return settings
}

// A home's physical path, so a symlinked or junction alias of a home is the
// same home.
function physical(path) {
  try { return realpathSync(path) } catch { return path }
}

// Each Bots entry with the home it resolves to, once per home: "Helper,
// helper" with one matching home is one bot. name is the name in bot.json,
// so the spelling in Bots never changes the plan or installed commands; an
// entry that resolves to no home is kept (with home null) to report its error.
export function resolveBots(bots, env = process.env) {
  const seen = new Set()
  const out = []
  for (const bot of bots) {
    let home = null
    try { home = botHome(bot, env) } catch {}
    const id = home === null ? `entry:${bot}` : `home:${physical(home)}`
    if (seen.has(id)) continue
    seen.add(id)
    let name = bot
    if (home !== null) {
      const own = readJson(join(home, 'bot.json'), null)?.name
      try { if (isBotName(own) && own !== bot && botHome(own, env) === home) name = own } catch {}
    }
    out.push({ bot, home, name })
  }
  return out
}

// Unenrolling before automatic apply existed removed mind/VERSION but wrote
// no hold. A home with state but no runtime marker and no applied settings,
// that this version has not seen outside the selection or tried to enroll
// (autoApplySeen), is one of those: automatic runs leave it alone too.
function legacyUnenrolled(home, state) {
  return existsSync(join(home, 'mind/state')) && !existsSync(join(home, 'mind/VERSION')) && !state.appliedSettings && !state.autoApplySeen
}

// Run fn for each enrolled bot; one bot's failure never stops the others.
async function eachBot(orca, fn, env) {
  // Commands write, so they never act on guessed defaults: an unreadable or
  // invalid settings reply changes nothing.
  let settings
  try { settings = await readSettings(orca, env, true) }
  catch (err) { return `Settings unavailable (${err && err.message}); nothing changed.` }
  const lines = []
  for (const { bot } of resolveBots(parseBots(settings.bots), env)) {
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
  // Activation has two parts. runtimeRefreshed refreshes each selected bot's
  // runtime files (fast, files only). The launch and upkeep refresh (upkeep
  // below) makes several orca CLI calls per bot, so it runs after saved
  // settings are applied: a worker stopped part way through activation (orca
  // plugin restart, say) has applied them already, and Orca may not start it
  // again until a command or the panel asks. Handlers wait for runtimeReady,
  // all of it; work in the apply queue waits for runtimeRefreshed only.
  const runtimeRefreshed = (async () => {
    orca.log(`worker started: ${expectedRuntime}`)
    let settings
    try { settings = await readSettings(orca, env, true) }
    catch { orca.log('activation: settings unavailable; no bots refreshed'); return false } // Never guess the selected bots for an automatic write.
    for (const bot of parseBots(settings.bots)) {
      try { reconcileRuntime({ bot, pluginRoot, env }) }
      catch (err) { runtimeErrors[bot] = err.message; orca.log(`runtime ${bot}: ${err.message}`) }
    }
    return true
  })()
  // Runs in the apply queue, so it never overlaps a reconcile, and reads
  // settings there, so it never reapplies values older than the last apply.
  async function upkeep() {
    let refreshed = 0, launchesChanged = 0, errors = 0, holds = 0
    let settings
    try { settings = await readSettings(orca, env, true) }
    catch { orca.log('activation: settings unavailable; launches not refreshed'); return false }
    for (const bot of parseBots(settings.bots)) {
      // Bots may have changed since runtimeRefreshed: validate and refresh
      // each one again (a no-op when current) before any write for it.
      try { reconcileRuntime({ bot, pluginRoot, env }); delete runtimeErrors[bot] }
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
  }
  function requireRuntime(bot) {
    if (!existsSync(join(botHome(bot, env), 'mind/VERSION'))) throw new Error(`${bot} is not enrolled; press Apply settings in the Background mind panel`)
    if (runtimeErrors[bot]) throw new Error(`runtime upgrade incomplete: ${runtimeErrors[bot]}; press Apply settings in the Background mind panel`)
    if (readText(join(botHome(bot, env), 'mind/VERSION'), '').trim() !== expectedRuntime) throw new Error('runtime is incompatible; press Apply settings in the Background mind panel')
  }
  const settingsOf = (s) => ({ ...Object.fromEntries(LAUNCH_SETTING_KEYS.map(key => [key, s[key]])), dreamTime: s.dreamTime, studyTime: s.studyTime, skillReviewDaily: s.skillReviewDaily, skillReviewDay: s.skillReviewDay, skillReviewTime: s.skillReviewTime, knowledgeBots: s.knowledgeBots, dreamForgetBots: s.dreamForgetBots })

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

  // Applying settings: the palette command, the panel's Apply settings
  // button and automatic runs all reconcile through one queue, so two
  // reconciles never overlap. An automatic run only touches bots whose saved
  // settings differ from what was last applied to them (lib/auto-apply.mjs).
  const now = deps.now || (() => Date.now())
  const autoDelayMs = deps.autoApplyDelayMs ?? AUTO_APPLY_DELAY_MS
  const autoFailures = Object.create(null)
  let applyQueue = Promise.resolve()
  let applying = 0
  let autoQueued = null
  let autoTimer = null
  let lastApply = null
  let stopped = false
  const stoppedError = () => Object.assign(new Error('Goals for Orca stopped; the request was cancelled'), { code: 'cancelled' })
  // Requests still waiting their turn when the worker stops are cancelled
  // (a stalled call ahead of them may never finish); they never run later.
  const queued = new Set()
  function exclusive(fn) {
    const entry = { cancelled: false }
    const cancelled = new Promise((resolve, reject) => { entry.cancel = () => { entry.cancelled = true; reject(stoppedError()) } })
    cancelled.catch(() => {})
    queued.add(entry)
    const run = applyQueue.then(async () => {
      queued.delete(entry)
      if (entry.cancelled) throw stoppedError()
      applying++
      try { return await fn() } finally { applying-- }
    })
    applyQueue = run.catch(() => {})
    return Promise.race([run, cancelled])
  }
  async function reconcileBot({ bot, name }, settings, fingerprint, started) {
    const home = botHome(name, env)
    const wasEnrolled = existsSync(join(home, 'mind/VERSION'))
    const p = await plan({ bot: name, orca: cli, pluginRoot, env, settings: settingsOf(settings) })
    // The plan validated this bot's identity: from here a failure is an
    // unfinished enrollment (see the caller's catch).
    started?.()
    const done = await apply(p, { orca: cli, pluginRoot, env })
    delete runtimeErrors[bot]
    // A model hold or a transient connector discovery failure skipped some
    // updates, so these settings are not fully applied yet: leave the
    // fingerprint unrecorded (clearing an earlier one, which may match these
    // same settings) and let the caller retry after the backoff.
    const held = p.steps.filter(x => x.kind === 'model-warning' || x.kind === 'wake-warning').map(x => x.note)
    updateState(home, s => {
      const next = { ...s, memoryUpkeepError: null, relationshipUpkeepError: null }
      if (held.length) delete next.appliedSettings
      else next.appliedSettings = fingerprint
      return next
    }, env)
    orca.log(`reconcile: steps=${done.length}, launches changed=${p.steps.filter(launchStep).length}, errors=0`)
    const notes = p.steps.filter((x) => x.note).map((x) => x.note)
    return {
      line: `${done.length} steps (${[...new Set(done)].join(', ')})${notes.length ? `; ${notes.join('; ')}` : ''}`,
      plain: describeApply(bot, p.steps, { wasEnrolled }),
      held: held.length ? held.join(' ') : null,
    }
  }
  // The panel shows the selection and any settings read error, so a change
  // to either refreshes an open panel even when no bot needed writes.
  let observed = null
  function observe(view) {
    const next = JSON.stringify(view)
    if (next === observed) return false
    observed = next
    return true
  }
  // An unenrollment hold (lib/enroll.mjs applyUnenroll, or a legacy
  // unenrollment) ends once the bot is seen outside the Bots selection, so
  // removing it and adding it back enrolls it again. Only homes with state
  // are read. Removing a bot also revokes its Dream command opt-in.
  function reconcileUnselectedHomes(homes, releaseHolds) {
    let entries
    try { entries = readdirSync(botsRoot(env), { withFileTypes: true }) }
    catch { return }
    // Compared as physical paths: an alias of a selected home is selected.
    const selected = new Set(homes.map(physical))
    for (const e of entries) {
      if (!isHomeEntry(botsRoot(env), e)) continue
      const home = join(botsRoot(env), e.name)
      if (selected.has(physical(home)) || !existsSync(join(home, 'mind/state'))) continue
      try {
        const state = readStateFields(home, env)
        if (state.dreamForgetCommands !== true && !(releaseHolds && (state.autoApplyHold || legacyUnenrolled(home, state)))) continue
        updateState(home, st => {
          const next = { ...st }
          if (releaseHolds && (st.autoApplyHold || legacyUnenrolled(home, st))) {
            next.autoApplySeen = true
            delete next.autoApplyHold
          }
          if (st.dreamForgetCommands === true) {
            next.dreamForgetCommands = false
            delete next.appliedSettings
          }
          return next
        }, env)
      } catch (err) { orca.log(`auto-apply: could not reconcile unselected home ${e.name}: ${err && err.message}`) }
    }
  }
  // Backoff is keyed by the saved settings alone, so a failure before any
  // bot lookup (an ambiguous name, unreadable state) waits like any other.
  const settingsKey = settings => JSON.stringify([settings.bots, settings.knowledgeBots ?? null, settings.dreamForgetBots ?? null, settingsFingerprint('', { ...settings, knowledgeBots: undefined }, { runtime: expectedRuntime, env })])
  // When an automatic run may try this bot again, or null if it may now.
  function retryAt(bot, key) {
    const failure = autoFailures[bot]
    if (!failure || failure.key !== key) return null
    const at = failure.at + AUTO_RETRY_MS
    return now() < at ? at : null
  }
  // Manual runs reconcile every bot in Bots; automatic runs only the bots
  // whose settings changed, never a held (unenrolled) bot, and retry a
  // failed bot after AUTO_RETRY_MS unless the settings change again.
  async function reconcileAll(manual) {
    await runtimeRefreshed
    let settings
    // Never act on guessed settings: an unreadable or malformed reply,
    // Knowledge bots included, changes nothing.
    try { settings = await readSettings(orca, env, true) }
    catch (err) {
      const error = `Settings unavailable (${err && err.message}); nothing changed.`
      if (manual) lastApply = { ok: false, at: now(), manual, summary: error }
      if (observe({ error: err && err.message })) orca.panels.post('mind.changed', { bot: '' })
      return { ok: false, error, lines: [], plain: [], attempted: 0 }
    }
    const resolved = resolveBots(parseBots(settings.bots), env)
    const selectionChanged = observe({ bots: resolved.map(x => x.bot) })
    // An entry that does not resolve (an ambiguous name, say) may still mean
    // a held bot, so no hold is released until every entry resolves.
    const selectedHomes = resolved.flatMap(x => x.home === null ? [] : [x.home])
    reconcileUnselectedHomes(selectedHomes, selectedHomes.length === resolved.length)
    const key = settingsKey(settings)
    const lines = [], plain = []
    let attempted = 0, failed = 0
    for (const one of resolved) {
      const { bot } = one
      let fingerprint = null
      let started = false
      try {
        if (!manual && retryAt(bot, key) !== null) continue
        if (one.home === null) botHome(bot, env)
        const home = one.home
        fingerprint = settingsFingerprint(one.name, settings, { runtime: expectedRuntime, env })
        if (!manual) {
          const state = existsSync(join(home, 'mind/state')) ? readStateFields(home, env) : {}
          if (state.autoApplyHold) continue
          if (legacyUnenrolled(home, state)) {
            updateState(home, st => ({ ...st, autoApplyHold: { at: new Date(now()).toISOString(), legacy: true } }), env)
            continue
          }
          if (existsSync(join(home, 'mind/VERSION')) && state.appliedSettings === fingerprint) continue
        }
        attempted++
        const r = await reconcileBot(one, settings, fingerprint, () => { started = true })
        if (r.held) autoFailures[bot] = { key, at: now(), held: r.held }
        else delete autoFailures[bot]
        lines.push(`${bot}: ${r.line}`)
        plain.push(r.plain)
      } catch (err) {
        attempted++
        failed++
        autoFailures[bot] = { key, at: now(), error: err && err.message }
        // This version tried to enroll it: a missing runtime marker is now
        // an unfinished enrollment, not a legacy unenrollment.
        try { if (started && one.home && existsSync(join(one.home, 'mind/state'))) updateState(one.home, st => ({ ...st, autoApplySeen: true }), env) } catch {}
        lines.push(`${bot}: failed: ${err && err.message}`)
        plain.push(`${bot}: could not apply: ${err && err.message}`)
        orca.log(`${bot}: ${err && err.stack}`)
      }
    }
    if (attempted || manual) {
      lastApply = { ok: failed === 0, at: now(), manual, summary: plain.join('\n') || 'No bots in the Bots setting.' }
    }
    if (attempted || selectionChanged) orca.panels.post('mind.changed', { bot: '' })
    if (attempted) void refreshStatus()
    return { ok: failed === 0, lines, plain, attempted }
  }
  const applySettings = () => exclusive(() => reconcileAll(true))
  // One queued automatic run covers every change saved before it starts.
  function autoApply() {
    if (stopped) return Promise.resolve(null)
    if (autoQueued) return autoQueued
    const run = exclusive(async () => {
      autoQueued = null
      if (stopped) return null
      try { return await reconcileAll(false) }
      catch (err) { orca.log(`auto-apply: ${err && err.message}`); return null }
    }).catch(() => null)
    autoQueued = run
    run.then(result => {
      // Activation upkeep waits for the first automatic run that read
      // settings, so a stalled upkeep call never delays saved settings.
      if (result && !result.error) queueUpkeep()
      if (!stopped) deps.onAutoApply?.(result)
    }, () => {})
    return run
  }
  // Settings changes arrive in bursts while the owner types; wait for a pause.
  function scheduleApply(delay = autoDelayMs) {
    if (stopped || deps.autoApply === false) return
    if (autoTimer) clearTimeout(autoTimer)
    autoTimer = setTimeout(() => { autoTimer = null; void autoApply() }, delay)
    if (autoTimer.unref) autoTimer.unref()
  }

  // Handlers wait for runtimeReady: activation upkeep finished, or the
  // startup apply could not read settings (they must not hang on retries).
  // Deactivation releases it too, so no request waits forever; a request
  // that changes anything and was still waiting is cancelled (whenReady).
  let markReady
  let ready = false
  const runtimeReady = new Promise(resolve => { markReady = resolve }).then(() => { ready = true })
  const readyWaiters = new Set()
  async function whenReady() {
    if (ready) return
    const waiter = { cancelled: false }
    readyWaiters.add(waiter)
    try { await runtimeReady } finally { readyWaiters.delete(waiter) }
    if (waiter.cancelled) throw stoppedError()
  }
  let upkeepQueued = false
  function queueUpkeep() {
    if (upkeepQueued) return
    upkeepQueued = true
    // A settings save waiting out its debounce runs before upkeep, not behind it.
    if (autoTimer && deps.autoApply !== false) { clearTimeout(autoTimer); autoTimer = null; void autoApply() }
    // A failed settings read leaves upkeep for the next successful apply.
    exclusive(async () => {
      if (stopped) return
      if ((await upkeep()) === false) { upkeepQueued = false; return }
      // Upkeep may add jobs or warnings an open panel already loaded without.
      if (!stopped) orca.panels.post('mind.changed', { bot: '' })
    })
      .catch(err => { orca.log(`activation: ${err && err.message}`) })
      .finally(markReady)
  }
  // The startup apply stays pending while settings cannot be read: it
  // retries with a doubling delay until the minute check takes over.
  function startupApply(delay = autoDelayMs) {
    void autoApply().then(r => {
      // After a successful read, queued upkeep releases handlers when done.
      if (r && !r.error) return
      markReady()
      if (stopped) return
      const every = deps.autoApplyEveryMs ?? AUTO_APPLY_EVERY_MS
      if (delay >= every) return
      const t = setTimeout(() => { if (!stopped) startupApply(Math.max(delay, 1) * 2) }, delay)
      if (t.unref) t.unref()
    })
  }
  void runtimeRefreshed.then(() => {
    // This run reads settings when it starts, so it covers any change saved
    // before now: a pending debounced check would only repeat it.
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = null }
    if (deps.autoApply === false) return queueUpkeep() // Tests of the upkeep pass alone.
    startupApply()
  })

  orca.commands.register('reconcile', async () => {
    const r = await applySettings()
    return r.error || r.lines.join('\n') || 'No bots in the orca-goals Bots setting.'
  })
  orca.panels.handle('mind.apply', async () => {
    const r = await applySettings()
    return { ok: r.ok, summary: r.error || r.plain.join('\n') || 'No bots in the Bots setting. Add bot names in Settings, Goals for Orca, Bots.' }
  })
  // Pause and resume share the apply queue: a reconcile plans from the
  // pause state, so neither may change it while one runs.
  orca.commands.register('pause', () => exclusive(() => eachBot(orca, async (bot) => `paused ${(await setPaused({ bot, orca: cli, env, paused: true })).length} automations`, env)))
  orca.commands.register('resume', () => exclusive(() => eachBot(orca, async (bot) => `resumed ${(await setPaused({ bot, orca: cli, env, paused: false })).length} automations`, env)))
  // Unenrolling holds the bot (applyUnenroll records it): automatic runs
  // leave it alone until it leaves the Bots selection, or the owner presses
  // Apply settings.
  orca.commands.register('unenroll', () => exclusive(() =>
    eachBot(orca, async (bot) => {
      await runtimeRefreshed
      const p = await planUnenroll({ bot, orca: cli, env })
      const removed = await applyUnenroll(p, { orca: cli, env })
      return `removed: ${removed.join(', ')}; the bot's own files are kept. Remove it from the Bots setting; to enroll it again, press Apply settings or remove it from Bots, save, and add it back`
    }, env),
  ))
  for (const job of RUN_JOBS) orca.commands.register(`${job}-now`, () => eachBot(orca, async (bot) => {
    await whenReady()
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
    const resolved = resolveBots(parseBots(settings.bots), env)
    const bots = resolved.map(x => x.bot)
    const nameOf = new Map(resolved.map(x => [x.bot, x.name]))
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
              writeMirrors(home, botId, automations, { ...goalMirrorBindings(home, env), env })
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
    // Setup state per bot: enrolled (from overview), Knowledge, and whether
    // its saved settings are applied yet. A pending bot is applied shortly.
    let pending = false
    for (const b of o.bots) {
      if (errors[b.bot]) b.mirrorError = errors[b.bot]
      if (runtimeErrors[b.bot]) b.runtimeError = runtimeErrors[b.bot]
      if (!b.ok) {
        // A bot whose home does not resolve still shows its failed apply
        // and when the automatic retry comes.
        const failure = autoFailures[b.bot]
        if (!settingsError && failure) {
          b.settingsPending = true
          b.applyError = failure.error ?? failure.held
          const retry = retryAt(b.bot, settingsKey(settings))
          if (retry !== null) b.applyRetryAt = retry
        }
        continue
      }
      try {
        const home = botHome(b.bot, env)
        b.knowledge = knowledgeState(home)
        const state = existsSync(join(home, 'mind/state')) ? readStateFields(home, env) : {}
        if (!settingsError) {
          b.settingsPending = !b.enrolled || state.appliedSettings !== settingsFingerprint(nameOf.get(b.bot) ?? b.bot, settings, { runtime: expectedRuntime, env })
          b.applyHeld = Boolean(state.autoApplyHold) || legacyUnenrolled(home, state)
          // A bot waiting out a failure's backoff is not applied now; the
          // panel shows when the automatic retry comes instead.
          const retry = b.settingsPending ? retryAt(b.bot, settingsKey(settings)) : null
          if (retry !== null) b.applyRetryAt = retry
          else if (b.settingsPending && !b.applyHeld) pending = true
        }
      } catch (err) { b.applyError = err.message }
      const failure = autoFailures[b.bot]
      if (failure && b.settingsPending) {
        if (failure.held) b.applyWaiting = failure.held
        else b.applyError = failure.error
      }
    }
    if (settingsError) o.settingsError = settingsError
    if (pending && !autoTimer && !autoQueued) scheduleApply()
    o.applying = applying > 0 || autoTimer !== null || autoQueued !== null
    o.lastApply = lastApply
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
  // The read-only Knowledge review (PR-E1), one request per view. The bot
  // must be in the Bots setting as read now: unreadable settings refuse with
  // a kind only, never falling back to every enrolled bot.
  // lib/knowledge-review.mjs opens nothing for a bot without Knowledge and
  // never writes.
  for (const view of ['records', 'record', 'sources']) {
    orca.panels.handle(`mind.knowledge.${view}`, async input => {
      await runtimeReady
      let bot
      try { bot = await settingsBot(orca, input?.bot, env, true) } catch (err) {
        if (err?.code === 'bad_bot') throw err
        return { state: 'error', kind: 'settings_unavailable' }
      }
      requireRuntime(bot)
      return knowledgeReview(botHome(bot, env), view, input, { env })
    })
  }
  orca.panels.handle('mind.feed.interact', async input => {
    await whenReady()
    const bot = await settingsBot(orca, input?.bot, env)
    requireRuntime(bot)
    return feedInteraction(botHome(bot, env), input, env)
  })
  orca.panels.handle('mind.run', async (input) => {
    await whenReady()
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
    const paused = input && input.paused === true
    // The selection is checked when the request reaches the front of the
    // queue, so a bot removed from Bots while a reconcile ran is left alone.
    const { bot, ids } = await exclusive(async () => {
      const bot = await settingsBot(orca, input && input.bot, env)
      return { bot, ids: await setPaused({ bot, orca: cli, paused, env }) }
    })
    const o = overview(parseBots((await readSettings(orca, env)).bots), { env })
    await refreshStatus(o)
    orca.panels.post('mind.changed', { bot })
    return { paused, automations: ids.length }
  })

  let watchingRuns = false
  async function watchRuns() {
    if (watchingRuns || stopped) return
    watchingRuns = true
    try {
      if (!await cli.supportsFlag?.(['automations', 'cancel-run'], 'run')) return
      const settings = await readSettings(orca, env, true)
      const botIds = new Set(resolveBots(parseBots(settings.bots), env).flatMap(({ bot, home }) => {
        if (!home || !existsSync(home)) {
          orca.log(`run watchdog: no bot home for ${bot}`)
          return []
        }
        const id = botIdOf(home)
        return id && existsSync(join(home, 'mind', 'VERSION')) ? [id] : []
      }))
      if (!botIds.size || stopped) return
      for (const automation of await cli.listAutomations()) {
        if (stopped) break
        if (!automation?.id || !botIds.has(automation.bot?.botId) || !keyFromAutomationName(automation.name)) continue
        try {
          await cancelOverdueRuns(cli, automation.id, await historyFor(automation.id), now(), () => !stopped)
        } catch (err) { orca.log(`run watchdog: ${err.message}`) }
      }
    } catch (err) { orca.log(`run watchdog: ${err.message}`) }
    finally { watchingRuns = false }
  }

  void refreshStatus()
  const timer = setInterval(() => {
    void refreshStatus()
    void watchRuns()
  }, STATUS_EVERY_MS)
  if (timer.unref) timer.unref()
  // Apply saved settings: straight after activation's runtime refresh and
  // before its upkeep (runtimeReady above), when Orca reports a settings
  // change (hosts that have the event), and on a short timer for hosts that
  // do not. Each check reads settings and state files only; it reconciles a
  // bot only when its settings changed.
  const applyTimer = setInterval(() => scheduleApply(0), deps.autoApplyEveryMs ?? AUTO_APPLY_EVERY_MS)
  if (applyTimer.unref) applyTimer.unref()
  let settingsWatch = null
  try { settingsWatch = orca.settings?.onDidChange?.(() => scheduleApply()) ?? null }
  catch (err) { orca.log(`settings change events unavailable: ${err && err.message}`) }
  activations.add(() => {
    stopped = true
    markReady()
    for (const waiter of readyWaiters) waiter.cancelled = true
    for (const entry of queued) entry.cancel()
    queued.clear()
    clearInterval(timer)
    clearInterval(applyTimer)
    if (autoTimer) clearTimeout(autoTimer)
    autoTimer = null
    try { settingsWatch?.dispose?.() } catch {}
  })
}

const activations = new Set()

export function deactivate() {
  for (const stop of activations) stop()
  activations.clear()
}
