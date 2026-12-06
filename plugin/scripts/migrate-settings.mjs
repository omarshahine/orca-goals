#!/usr/bin/env node
// One-time identity migration, run by the owner before installing the Git
// plugin. Orca's settings:own API cannot read another qualified plugin key.
import { lstatSync, realpathSync, existsSync, readFileSync, mkdirSync, writeFileSync, linkSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

export function migrateSettings(userData, { apply = false } = {}) {
  const root = existsSync(userData) ? realpathSync(userData) : resolve(userData)
  const check=parts=>{
    let at=root
    for(const [index,part] of parts.entries()){
      at=join(at,part);let st
      try{st=lstatSync(at)}catch(e){if(e.code==='ENOENT')break;throw e}
      if(st.isSymbolicLink())throw new Error('refusing symlink settings or plugin directories')
      if(index<parts.length-1 ? !st.isDirectory() : !st.isFile())throw new Error('settings path must use regular files and directories')
    }
  }
  check(['plugins-data','local.orca-goals','settings.json'])
  check(['plugins-data','omarshahine.goals','settings.json'])
  const source = join(root, 'plugins-data', 'local.orca-goals', 'settings.json')
  const directory = join(root, 'plugins-data', 'omarshahine.goals')
  const target = join(directory, 'settings.json')
  // Read only this plugin's legacy settings, never Orca's general settings,
  // approval store, secrets or other plugins' data.
  let settings
  try { settings = JSON.parse(readFileSync(source, 'utf8')) }
  catch (err) {
    if (err.code === 'ENOENT') return { migrated: false, noLegacySettings: true, source, message: 'No legacy settings to copy; the Git plugin will use its defaults.' }
    throw err
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('legacy settings must be a JSON object')
  if (existsSync(target)) {
    const current = JSON.parse(readFileSync(target, 'utf8'))
    if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error('Git plugin settings must be a JSON object')
    if (!isDeepStrictEqual(current, settings)) throw new Error('Git plugin settings already exist and differ; refusing to overwrite them')
    return { migrated: false, alreadyPresent: true, keys: Object.keys(settings) }
  }
  if (!apply) return { migrated: false, source, target, keys: Object.keys(settings), next: 'Run again with --apply before installing the Git plugin.' }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  check(['plugins-data','omarshahine.goals','settings.json'])
  const temp = join(directory, `.migration-${randomUUID()}.json`)
  try {
    writeFileSync(temp, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    // Exclusive publication: never replace settings written concurrently.
    linkSync(temp, target)
  } finally { if (existsSync(temp)) unlinkSync(temp) }
  return { migrated: true, keys: Object.keys(settings) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { 'user-data': { type: 'string' }, apply: { type: 'boolean' } } })
    if (!values['user-data']) throw new Error('usage: migrate-settings.mjs --user-data <Orca user-data directory> [--apply]')
    process.stdout.write(JSON.stringify(migrateSettings(values['user-data'], { apply: values.apply }), null, 2) + '\n')
  } catch (err) { process.stderr.write(`${err.message}\n`); process.exitCode = 1 }
}
