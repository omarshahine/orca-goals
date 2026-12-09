import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { fakeWorld, testTempDir } from '../../../plugin/test/helpers.mjs'

test('synthetic temp directory lifecycle', async () => {
  fakeWorld()
  for (const prefix of ['orca-goals-outside-', 'orca-goals-fake-orca-', 'orca-goals-plugin-']) testTempDir(prefix)
  if (process.env.TEST_TEMP_MODE === 'leak') mkdtempSync(join(tmpdir(), 'orca-goals-leaked-'))
  if (process.env.TEST_TEMP_MODE === 'fail') assert.fail('synthetic test failure')
  if (['delayed-exit', 'retained-exit', 'normal-retained'].includes(process.env.TEST_TEMP_MODE)) {
    const sentinel = process.env.TEST_TEMP_MODE === 'normal-retained' ? join(tmpdir(), 'sentinel.txt') : join(testTempDir('orca-goals-descendant-'), 'sentinel.txt')
    writeFileSync(sentinel, 'Keep the descendant fixture.')
    const child = spawn(process.execPath, ['-e', `
const fs = require('node:fs');
const record = process.env.TEST_DESCENDANT_RECORD;
fs.writeFileSync(record + '.pid', String(process.pid));
process.on('SIGTERM', () => setTimeout(() => {
  const fixture = process.env.TEST_DESCENDANT_FIXTURE;
  fs.writeFileSync(record, JSON.stringify({ fixtureAvailable: fs.existsSync(fixture) && fs.readFileSync(fixture, 'utf8') === 'Keep the descendant fixture.', finished: Date.now() }));
  process.exit(0);
}, ${process.env.TEST_TEMP_MODE === 'delayed-exit' ? 300 : 6500}));
setInterval(() => {}, 1000);
if (process.env.TEST_TEMP_MODE === 'normal-retained') setTimeout(() => {
  fs.writeFileSync(record, JSON.stringify({ fixtureAvailable: fs.existsSync(process.env.TEST_DESCENDANT_FIXTURE) }));
  process.exit(0);
}, 6500);
process.send('ready');
`], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env, TEST_DESCENDANT_FIXTURE: sentinel } })
    await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('message', resolve)
    })
    child.disconnect()
    if (process.env.TEST_TEMP_MODE === 'normal-retained') child.unref()
  }
  if (['wait', 'delayed-exit', 'retained-exit'].includes(process.env.TEST_TEMP_MODE)) {
    console.log('TEMP_FIXTURE_READY')
    await new Promise(resolve => setTimeout(resolve, 30000))
  }
})
