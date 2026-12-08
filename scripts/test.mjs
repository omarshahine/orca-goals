import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'

const help = spawnSync(process.execPath, ['--help'], { encoding: 'utf8' })
if (help.error) throw help.error
if (help.status !== 0) throw new Error('Could not check Node test-runner options.')
const timeout = help.stdout.includes('--test-timeout=') ? ['--test-timeout=120000'] : []

// An isolated temp root catches this run's leaks without touching older runs.
const root = mkdtempSync(join(tmpdir(), 'orca-goals-suite-'))
let interrupted
let child
const forwardSignal = signal => {
  interrupted ||= signal
  try {
    if (process.platform !== 'win32' && child?.pid) process.kill(-child.pid, signal)
    else child?.kill(signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}
const onInterrupt = () => forwardSignal('SIGINT')
const onTerminate = () => forwardSignal('SIGTERM')
process.on('SIGINT', onInterrupt)
process.on('SIGTERM', onTerminate)
try {
  const paths = process.argv.slice(2)
  child = spawn(process.execPath, ['--test', ...timeout, ...(paths.length ? paths : ['plugin/test/', 'scripts/test/'])], {
    env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
    stdio: 'inherit',
    // A separate process group lets interruption reach all test workers.
    detached: process.platform !== 'win32',
  })
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (status, signal) => resolve({ status, signal }))
  })
  const leaks = readdirSync(root).filter(name => name.startsWith('orca-goals-'))
  if (leaks.length) console.error(`Temp directory guard failed: ${leaks.length} orca-goals-* entries left after tests.`)
  else console.log('Temp directory guard passed: no orca-goals-* entries left after tests.')
  const signal = interrupted || result.signal
  process.exitCode = signal ? 128 + constants.signals[signal] : leaks.length ? 1 : (result.status ?? 1)
} finally {
  rmSync(root, { recursive: true, force: true })
  process.removeListener('SIGINT', onInterrupt)
  process.removeListener('SIGTERM', onTerminate)
}
