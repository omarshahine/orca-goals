import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { retained } from '../../scripts/process-group.mjs'

export function testTempDir(prefix = 'orca-goals-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  after(() => { if (!retained(dir)) rmSync(dir, { recursive: true, force: true }) })
  return dir
}
