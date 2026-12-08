import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// An isolated temp root catches this run's leaks without touching older runs.
const root = mkdtempSync(join(tmpdir(), 'orca-goals-suite-'))
try {
  const paths = process.argv.slice(2)
  const result = spawnSync(process.execPath, ['--test', '--test-timeout=120000', ...(paths.length ? paths : ['plugin/test/', 'scripts/test/'])], {
    env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  const leaks = readdirSync(root).filter(name => name.startsWith('orca-goals-'))
  if (leaks.length) console.error(`Temp directory guard failed: ${leaks.length} orca-goals-* entries left after tests.`)
  else console.log('Temp directory guard passed: no orca-goals-* entries left after tests.')
  process.exitCode = leaks.length ? 1 : (result.status ?? 1)
} finally {
  rmSync(root, { recursive: true, force: true })
}
