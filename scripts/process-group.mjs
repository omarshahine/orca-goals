import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

// Probe executable-independent process metadata only. Zombies cannot access
// fixtures, and may persist indefinitely under a non-reaping container init.
export function liveGroup(rows, pgid) {
  return rows.trim().split('\n').some(line => {
    const [group, state] = line.trim().split(/\s+/)
    return Number(group) === pgid && !state?.startsWith('Z')
  })
}

export function groupAlive(pgid) {
  try { process.kill(-pgid, 0) }
  catch (err) { if (err.code === 'ESRCH') return false; throw err }
  const result = spawnSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' })
  if (result.error || result.status !== 0) throw new Error('Could not verify test process group; temporary root retained.')
  return liveGroup(result.stdout, pgid)
}

export function retained(root) {
  let live = false
  for (const name of readdirSync(root).filter(n => n.startsWith('.retained-workers-'))) {
    const path = join(root, name)
    try {
      if (groupAlive(Number(readFileSync(path, 'utf8')))) live = true
      else unlinkSync(path)
    } catch { live = true }
  }
  return live
}

// A nested runner uses a separate group. Its containing suite must retain
// the same fixtures if interrupted while the nested group is still alive.
export function retainRoots(root, pgid) {
  const parents = []
  for (let path = root; ; path = dirname(path)) {
    parents.push(path)
    if (dirname(path) === path) break
  }
  const last = parents.findLastIndex(path => basename(path).startsWith('orca-goals-suite-'))
  const markers = parents.slice(0, last + 1).map(path => join(path, `.retained-workers-${pgid}`))
  for (const path of markers) writeFileSync(path, String(pgid))
  return () => { for (const path of markers) { try { unlinkSync(path) } catch (err) { if (err.code !== 'ENOENT') throw err } } }
}
