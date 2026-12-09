import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after } from 'node:test'
import { FIXTURE_REGISTRY, STANDALONE_FIXTURE, TEST_ROOT_ENV, retained } from '../../scripts/process-group.mjs'

export function testTempDir(prefix = 'orca-goals-test-') {
  const parent = realpathSync(tmpdir())
  const dir = realpathSync(mkdtempSync(join(parent, prefix)))
  const owner = process.env[TEST_ROOT_ENV]
  if (owner && existsSync(owner) && realpathSync(owner) === parent) {
    // The wrapper collects these only after all reserved groups stop.
    const registry = join(parent, FIXTURE_REGISTRY)
    mkdirSync(registry, { recursive: true })
    writeFileSync(join(registry, basename(dir)), '')
  } else {
    // A unique sibling marker lets nested runners reserve standalone
    // parents without a shared directory that concurrent teardown can remove.
    const registration = join(parent, `${STANDALONE_FIXTURE}${basename(dir)}`)
    writeFileSync(registration, '')
    after(() => {
      if (existsSync(dir) && retained(dir)) return
      rmSync(dir, { recursive: true, force: true })
      try { unlinkSync(registration) } catch (err) { if (err.code !== 'ENOENT') throw err }
    })
  }
  return dir
}
