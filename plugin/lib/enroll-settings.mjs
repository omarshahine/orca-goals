// Read only the plugin's saved settings. Only an absent default-profile file
// may use defaults; unreadable or malformed files must never be treated as empty.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathFor } from './platform.mjs'
import { join } from 'node:path'
import { botHome, botIdIn } from './paths.mjs'
import { settingBotList, validateBotListSettings, validSettings } from './settings-reply.mjs'
import { DEFAULTS } from './jobs.mjs'

export function savedSettingsPath({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (platform !== 'darwin' && !env.ORCA_USER_DATA_PATH) throw new Error('Set ORCA_USER_DATA_PATH or use --settings <file> on this platform; the default profile location is unconfirmed')
  const p = pathFor(platform)
  const profile = env.ORCA_USER_DATA_PATH || (platform === 'darwin' ? p.join(home, 'Library', 'Application Support', 'orca') : platform === 'win32' ? env.APPDATA && p.join(env.APPDATA, 'orca') : p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'orca'))
  if (!profile) throw new Error('Cannot locate Orca settings; set ORCA_USER_DATA_PATH or use --settings <file>')
  return p.join(profile, 'plugins-data', 'omarshahine.goals', 'settings.json')
}

export function enrollmentSettings(file, overrides = {}, { allowMissing = false } = {}) {
  let saved, warning
  try { saved = JSON.parse(readFileSync(file, 'utf8')) }
  catch (error) {
    if (allowMissing && error.code === 'ENOENT') {
      saved = {}
      warning = `No saved plugin settings found at ${file}; using defaults.`
    } else throw new Error(`Cannot read saved plugin settings at ${file}; use --settings <file> with an exported settings object (a host using only defaults can pass a file containing {})`)
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Saved plugin settings must be a JSON object')
  const { bots = '@enrolled' } = saved
  const keys = [...Object.keys(DEFAULTS), 'skillReviewDaily']
  const baseline = Object.fromEntries(keys.filter(key => Object.hasOwn(saved, key)).map(key => [key, saved[key]]))
  const settings = { ...baseline, ...overrides }
  validateBotListSettings({ ...DEFAULTS, ...settings, bots })
  const diff = Object.fromEntries(Object.entries(overrides).filter(([key, value]) => value !== (baseline[key] ?? DEFAULTS[key])).map(([key, value]) => [key, { before: baseline[key] ?? DEFAULTS[key], after: value }]))
  return { settings, diff, ...(warning ? { warning } : {}) }
}

export function previewStep(step) {
  const { kind, args, ...details } = step
  return `- ${kind}${Object.keys(details).length ? ` ${JSON.stringify(details)}` : ''}`
}

// A recorded opt-in alone can survive a settings change or a stopped worker.
// Check the installed profile on every Dream context and report. An unknown
// profile or an unreadable settings file never authorizes a command.
export function dreamForgetEnabled(home, env, state) {
  if (state.dreamForgetCommands !== true) return false
  try {
    const saved = JSON.parse(readFileSync(savedSettingsPath({ env }), 'utf8'))
    if (!validSettings({ settings: saved }).ok) return false
    const settings = { bots: '@enrolled', ...DEFAULTS, ...saved }
    validateBotListSettings(settings)
    const { bots } = settings
    const botId = botIdIn(home)
    if (!botId) return false
    const selectsBot = name => {
      try { return botIdIn(botHome(name, env)) === botId }
      catch { return false }
    }
    const optedIn = settingBotList(settings.dreamForgetBots).some(selectsBot)
    const managed = bots === '@enrolled'
      ? existsSync(join(home, 'mind/VERSION'))
      : settingBotList(bots).some(selectsBot)
    return optedIn && managed
  } catch {
    return false
  }
}
