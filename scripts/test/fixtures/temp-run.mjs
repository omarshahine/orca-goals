import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeWorld, testTempDir } from '../../../plugin/test/helpers.mjs'

test('synthetic temp directory lifecycle', () => {
  fakeWorld()
  for (const prefix of ['orca-goals-outside-', 'orca-goals-fake-orca-', 'orca-goals-plugin-']) testTempDir(prefix)
  if (process.env.TEST_TEMP_MODE === 'leak') mkdtempSync(join(tmpdir(), 'orca-goals-leaked-'))
  if (process.env.TEST_TEMP_MODE === 'fail') assert.fail('synthetic test failure')
})
