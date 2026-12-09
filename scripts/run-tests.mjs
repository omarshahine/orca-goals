import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { FIXTURE_REGISTRY, TEST_ROOT_ENV, groupAlive, retained, reserveRoots } from './process-group.mjs'

const help = spawnSync(process.execPath, ['--help'], { encoding: 'utf8' })
if (help.error) throw help.error
if (help.status !== 0) throw new Error('Could not check Node test-runner options.')
const timeout = help.stdout.includes('--test-timeout=') ? ['--test-timeout=120000'] : []

function testFiles(path) {
  if (!statSync(path).isDirectory()) return [path]
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
    const file = join(path, entry.name)
    return entry.isDirectory() ? testFiles(file) : entry.isFile() && /\.test\.[cm]?js$/.test(entry.name) ? [file] : []
  })
}
const paths = process.argv.slice(2)
const files = [...new Set((paths.length ? paths : ['plugin/test/', 'scripts/test/']).flatMap(testFiles))].sort()
if (!files.length) throw new Error('No test files found.')

// An isolated temp root catches this run's leaks without touching older runs.
const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'orca-goals-suite-')))
let interrupted
let child
let interruptError
let releaseRoots = () => {}
const forwardSignal = signal => {
  interrupted ||= signal
  try {
    if (!child?.pid) return
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      if (result.error || result.status !== 0) throw new Error('Could not stop the test process tree; temporary root retained.', { cause: result.error })
    } else process.kill(-child.pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') {
      interruptError = error
      child?.kill(signal)
    }
  }
}
const onInterrupt = () => forwardSignal('SIGINT')
const onTerminate = () => forwardSignal('SIGTERM')
process.on('SIGINT', onInterrupt)
process.on('SIGTERM', onTerminate)
try {
  const reservation = process.platform === 'win32' ? null : reserveRoots(root)
  if (reservation) releaseRoots = reservation.release
  child = spawn(process.execPath, ['--test', ...timeout, ...files], {
    env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root, [TEST_ROOT_ENV]: root },
    stdio: 'inherit',
    // A separate process group lets interruption reach all test workers.
    detached: process.platform !== 'win32',
  })
  if (reservation && child.pid) {
    try { reservation.associate(child.pid) }
    catch (error) {
      // Setup failed after spawn. Never unwind into fixture cleanup while
      // workers may still use the root, even when no marker was written.
      interruptError = error
      forwardSignal('SIGTERM')
    }
  }
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (status, signal) => resolve({ status, signal }))
  })
  if (process.platform !== 'win32' && child.pid && !interruptError) {
    const deadline = performance.now() + 5000
    while (true) {
      try {
        if (!groupAlive(child.pid)) break
      } catch (error) {
        if (error.code === 'ESRCH') break
        interruptError = error
        break
      }
      if (performance.now() >= deadline) {
        interruptError = new Error('Test process group still exists after 5 seconds; temporary root retained.')
        break
      }
      await delay(50)
    }
  }
  if (interruptError) throw interruptError
  if (retained(root)) {
    interruptError = new Error('Nested test workers may still be using their fixtures; temporary root retained.')
    throw interruptError
  }
  cleanFixtures(root)
  const leaks = readdirSync(root).filter(name => name.startsWith('orca-goals-'))
  if (leaks.length) console.error(`Temp directory guard failed: ${leaks.length} orca-goals-* entries left after tests.`)
  else console.log('Temp directory guard passed: no orca-goals-* entries left after tests.')
  const signal = interrupted || result.signal
  process.exitCode = signal ? 128 + constants.signals[signal] : leaks.length ? 1 : (result.status ?? 1)
} finally {
  if (!interruptError) releaseRoots()
  if (interruptError || retained(root)) {
    process.exitCode = 1
    console.error('Temporary test directory retained because its workers could not be stopped safely.')
  } else rmSync(root, { recursive: true, force: true })
  process.removeListener('SIGINT', onInterrupt)
  process.removeListener('SIGTERM', onTerminate)
}

// Unregistered directories remain visible to the leak guard. Registrations
// live outside the fixtures so helpers preserve their directory contents.
function cleanFixtures(dir) {
  const registry = join(dir, FIXTURE_REGISTRY)
  if (!existsSync(registry)) return
  for (const entry of readdirSync(registry, { withFileTypes: true })) if (entry.isFile()) rmSync(join(dir, entry.name), { recursive: true, force: true })
}
