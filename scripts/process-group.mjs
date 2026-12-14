import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const FIXTURE_REGISTRY = '.fixture-registry'
export const STANDALONE_FIXTURE = '.fixture-root-'
export const TEST_ROOT_ENV = 'ORCA_GOALS_SUITE_ROOT'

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
  catch (err) {
    if (err.code === 'ESRCH') return false
    // macOS can report EPERM as the last group member exits. Verify with
    // the process table rather than treating a denied probe as proof of exit.
    if (err.code !== 'EPERM') throw err
  }
  const result = spawnSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' })
  if (result.error || result.status !== 0) throw new Error('Could not verify test process group; temporary root retained.')
  return liveGroup(result.stdout, pgid)
}

export function retained(root) {
  root = realpathSync(root)
  let live = false
  for (const name of readdirSync(root).filter(n => n.startsWith('.retained-workers-'))) {
    const path = join(root, name)
    try {
      const value = readFileSync(path, 'utf8')
      // Pending reservations survive an interrupted spawn or association.
      // Empty/partial writes are conservative too, never a probe of group 0.
      if (!/^[1-9]\d*$/.test(value) || groupAlive(Number(value))) live = true
      else unlinkSync(path)
    } catch { live = true }
  }
  return live
}

// A nested runner uses a separate group. Its containing suite must retain
// the same fixtures if interrupted while the nested group is still alive.
export function reserveRoots(root) {
  const parents = []
  for (let path = realpathSync(root); ; path = dirname(path)) {
    parents.push(path)
    if (dirname(path) === path) break
  }
  const last = parents.findLastIndex(path => basename(path).startsWith('orca-goals-suite-') || existsSync(join(dirname(path), `${STANDALONE_FIXTURE}${basename(path)}`)))
  const name = `.retained-workers-${randomUUID()}`
  // Protect the outermost suite first. No detached process can exist until
  // every ancestor has a conservative reservation.
  const markers = parents.slice(0, last + 1).reverse().map(path => join(path, name))
  const written = []
  const release = () => { for (const path of written) { try { unlinkSync(path) } catch (err) { if (err.code !== 'ENOENT') throw err } } }
  try {
    for (const path of markers) { writeFileSync(path, 'pending', { flag: 'wx' }); written.push(path) }
  } catch (err) { release(); throw err }
  return {
    associate(pgid) {
      if (!Number.isSafeInteger(pgid) || pgid <= 0) throw new Error('Invalid test process group.')
      for (const path of markers) writeFileSync(path, String(pgid))
    },
    release,
  }
}

export function retainRoots(root, pgid) {
  const reservation = reserveRoots(root)
  reservation.associate(pgid)
  return reservation.release
}
