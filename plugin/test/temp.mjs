import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after } from 'node:test'
import { FIXTURE_REGISTRY, retained } from '../../scripts/process-group.mjs'

export function testTempDir(prefix = 'orca-goals-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  if (basename(tmpdir()).startsWith('orca-goals-suite-')) {
    // The wrapper removes registered fixtures only after the process group
    // stops. Test teardown itself cannot prove that descendants have stopped.
    const registry = join(tmpdir(), FIXTURE_REGISTRY)
    mkdirSync(registry, { recursive: true })
    writeFileSync(join(registry, basename(dir)), '')
  } else after(() => { if (!retained(dir)) rmSync(dir, { recursive: true, force: true }) })
  return dir
}
