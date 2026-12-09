import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after } from 'node:test'
import { FIXTURE_REGISTRY, STANDALONE_FIXTURE, TEST_ROOT_ENV, retained } from '../../scripts/process-group.mjs'

export function testTempDir(prefix = 'orca-goals-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  if (process.env[TEST_ROOT_ENV] === tmpdir()) {
    // The wrapper collects these only after all reserved groups stop.
    const registry = join(tmpdir(), FIXTURE_REGISTRY)
    mkdirSync(registry, { recursive: true })
    writeFileSync(join(registry, basename(dir)), '')
  } else {
    // A unique sibling marker lets nested runners reserve standalone
    // parents without a shared directory that concurrent teardown can remove.
    const registration = join(tmpdir(), `${STANDALONE_FIXTURE}${basename(dir)}`)
    writeFileSync(registration, '')
    after(() => {
      if (existsSync(dir) && retained(dir)) return
      rmSync(dir, { recursive: true, force: true })
      try { unlinkSync(registration) } catch (err) { if (err.code !== 'ENOENT') throw err }
    })
  }
  return dir
}
