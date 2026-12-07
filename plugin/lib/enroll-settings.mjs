// Read only the plugin's saved settings. Only an absent default-profile file
// may use defaults; unreadable or malformed files must never be treated as empty.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathFor } from './platform.mjs'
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
  const keys = [...Object.keys(DEFAULTS), 'skillReviewDaily']
  const baseline = Object.fromEntries(keys.filter(key => Object.hasOwn(saved, key)).map(key => [key, saved[key]]))
  const settings = { ...baseline, ...overrides }
  const diff = Object.fromEntries(Object.entries(overrides).filter(([key, value]) => value !== (baseline[key] ?? DEFAULTS[key])).map(([key, value]) => [key, { before: baseline[key] ?? DEFAULTS[key], after: value }]))
  return { settings, diff, ...(warning ? { warning } : {}) }
}

export function previewStep(step) {
  const { kind, args, ...details } = step
  return `- ${kind}${Object.keys(details).length ? ` ${JSON.stringify(details)}` : ''}`
}
