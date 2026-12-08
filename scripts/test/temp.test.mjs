import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { testTempDir } from '../../plugin/test/temp.mjs'

const runner = fileURLToPath(new URL('../test.mjs', import.meta.url))
const fixture = fileURLToPath(new URL('./fixtures/temp-run.mjs', import.meta.url))

for (const mode of ['pass', 'fail', 'leak']) {
  test(`suite temp guard handles a ${mode}ing test run`, () => {
    const existing = testTempDir('orca-goals-existing-')
    const env = { ...process.env, TMPDIR: existing, TMP: existing, TEMP: existing, TEST_TEMP_MODE: mode }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, [runner, fixture], {
      env,
      encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.equal(result.status, mode === 'pass' ? 0 : 1, result.stdout + result.stderr)
    assert.match(result.stdout + result.stderr, mode === 'leak' ? /guard failed: 1 orca-goals-\* entries/ : /guard passed/)
    assert.ok(existsSync(existing), 'the runner must leave pre-existing directories alone')
    assert.deepEqual(readdirSync(existing), [], 'the runner removes only its own suite root, including after failure')
  })
}
