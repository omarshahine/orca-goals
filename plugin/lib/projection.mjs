// Markdown projections of the versioned state (LEADS.md, goals/<slug>/STATUS.md).
// The state in mind/state/ is the record; a projection is a readable copy.
//
// Each projection is stamped with the state version it was rendered from. A
// writer never installs a copy older than the one on disk, and after it
// installs its copy it checks the state again: if a newer version was
// committed meanwhile, it renders and installs again. So a slow writer whose
// old copy lands late is always followed by a fresh copy, and the last copy
// standing matches the newest state.
import { join } from 'node:path'
import { readText, writeInHome } from './files.mjs'
import { readVersioned } from './state.mjs'

const STAMP = /^<!-- orca-goals state version (\d+) -->/
const MAX_TRIES = 50

export function projectionVersion(home, rel) {
  const m = STAMP.exec(readText(join(home, rel), '') || '')
  return m ? Number(m[1]) : -1
}

// render(state) returns the markdown, or null to leave the file alone.
// hooks.beforeWrite(version) lets tests force interleavings.
export function publish(home, rel, render, env = process.env, hooks = {}) {
  for (let i = 0; i < MAX_TRIES; i++) {
    const { state, version } = readVersioned(home, env)
    if (projectionVersion(home, rel) > version) return false
    const body = render(state)
    if (body == null) return false
    if (hooks.beforeWrite) hooks.beforeWrite(version, i)
    writeInHome(home, rel, `<!-- orca-goals state version ${version} -->\n${body}`, env)
    if (readVersioned(home, env).version === version) return true
  }
  throw new Error(`${rel} kept changing while publishing`)
}
