// orca-goals plugin worker. It never thinks: it runs enrollment, reconcile,
// pause, resume, run-now and unenroll through the orca CLI (KD7, KTD1), answers the
// panel through orca.panels.handle and keeps the status bar count (R27, R28).
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS, apply, applyUnenroll, plan, planUnenroll, runNow, setPaused } from './lib/enroll.mjs'
import { writeMirrors } from './lib/mirror.mjs'
import { createOrca } from './lib/orca.mjs'
import { overview, statusFor } from './lib/overview.mjs'
import { goalItems } from './lib/tools/goals.mjs'
import { botHome, botsRoot } from './lib/paths.mjs'
import { readJson } from './lib/files.mjs'
import { botIdOf } from './lib/precheck.mjs'
import { repairProposals } from './lib/tools/proposals.mjs'

const pluginRoot = dirname(fileURLToPath(import.meta.url))
export const RUN_JOBS = ['dream', 'study', 'skill-review']
const STATUS_EVERY_MS = 15 * 60 * 1000

export function parseBots(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s))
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
  return entries.filter((e) => e.isDirectory()).flatMap((e) => {
    const home = join(botsRoot(env), e.name)
    if (!existsSync(join(home, 'mind', 'VERSION'))) return []
    const name = readJson(join(home, 'bot.json'), {})?.name
    if (typeof name !== 'string' || parseBots(name).length !== 1 || name !== parseBots(name)[0]) return []
    return botHome(name, env) === home ? [name] : []
  }).sort()
}

async function readSettings(orca, env) {
  let s = {}
  try {
    s = (await orca.host.call('settings.get')).settings || {}
  } catch (err) {
    orca.log(`settings.get failed: ${err && err.message}`)
  }
  const settings = { bots: '@enrolled', ...DEFAULTS, ...s }
  if (settings.bots === '@enrolled') settings.bots = enrolledBots(env).join(',')
  return settings
}

// Run fn for each enrolled bot; one bot's failure never stops the others.
async function eachBot(orca, fn, env) {
  const settings = await readSettings(orca, env)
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
async function settingsBot(orca, bot, env) {
  const bots = parseBots((await readSettings(orca, env)).bots)
  if (typeof bot !== 'string' || !bots.includes(bot)) {
    const err = new Error(`not a bot in the orca-goals Bots setting: ${bot}`)
    err.code = 'bad_bot'
    throw err
  }
  return bot
}

export default function activate(orca, deps = {}) {
  const cli = deps.cli || createOrca()
  const env = deps.env || process.env
  const settingsOf = (s) => ({ model: s.model, effort: s.effort, agentModels: s.agentModels, nodePath: s.nodePath, dreamTime: s.dreamTime, studyTime: s.studyTime, skillReviewDay: s.skillReviewDay, skillReviewTime: s.skillReviewTime })

  // The status bar counts what awaits the owner across bots. Reading files only:
  // no orca CLI call, no writes.
  async function refreshStatus(o = null) {
    try {
      const view = o || overview(parseBots((await readSettings(orca, env)).bots), { env })
      await orca.host.call('statusBar.update', statusFor(view))
    } catch (err) {
      orca.log(`status bar: ${err && err.message}`)
    }
  }

  orca.commands.register('reconcile', () =>
    eachBot(orca, async (bot, s) => {
      const p = await plan({ bot, orca: cli, pluginRoot, env, settings: settingsOf(s) })
      const done = await apply(p, { orca: cli, pluginRoot })
      const notes = p.steps.filter((x) => x.note).map((x) => x.note)
      return `${done.length} steps (${[...new Set(done)].join(', ')})${notes.length ? `; ${notes.join('; ')}` : ''}`
    }, env),
  )
  orca.commands.register('pause', () => eachBot(orca, async (bot) => `paused ${(await setPaused({ bot, orca: cli, env, paused: true })).length} automations`, env))
  orca.commands.register('resume', () => eachBot(orca, async (bot) => `resumed ${(await setPaused({ bot, orca: cli, env, paused: false })).length} automations`, env))
  orca.commands.register('unenroll', () =>
    eachBot(orca, async (bot) => {
      const p = await planUnenroll({ bot, orca: cli, env })
      return `removed: ${(await applyUnenroll(p, { orca: cli })).join(', ')}; the bot's own files are kept`
    }, env),
  )
  orca.commands.register('dream-now', () => eachBot(orca, async (bot) => `started ${await runNow({ bot, job: 'dream', orca: cli, env })}`, env))
  orca.commands.register('study-now', () => eachBot(orca, async (bot) => `started ${await runNow({ bot, job: 'study', orca: cli, env })}`, env))
  orca.commands.register('skill-review-now', () => eachBot(orca, async (bot) => `started ${await runNow({ bot, job: 'skill-review', orca: cli, env })}`, env))
  orca.commands.register('refresh-status', async () => {
    await refreshStatus()
    return 'refreshed'
  })

  // Panel: everything it shows, per bot. Opening the panel also refreshes the
  // cron.d mirrors of enrolled bots (KTD8), unless it asks not to.
  orca.panels.handle('mind.overview', async (input) => {
    const bots = parseBots((await readSettings(orca, env)).bots)
    const errors = {}
    if (!input || input.refreshMirrors !== false) {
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
    const o = overview(bots, { env })
    for (const b of o.bots) if (errors[b.bot]) b.mirrorError = errors[b.bot]
    await refreshStatus(o)
    return o
  })

  orca.panels.handle('mind.run', async (input) => {
    const bot = await settingsBot(orca, input && input.bot, env)
    const job = input && input.job
    if (!RUN_JOBS.includes(job)) throw Object.assign(new Error(`unknown job: ${job}`), { code: 'bad_job' })
    return { started: await runNow({ bot, job, orca: cli, env }) }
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
