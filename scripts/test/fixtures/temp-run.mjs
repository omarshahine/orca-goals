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
    const sentinel = join(testTempDir('orca-goals-descendant-'), 'sentinel.txt')
    writeFileSync(sentinel, 'Keep the descendant fixture.')
    const child = spawn(process.execPath, ['-e', `
const fs = require('node:fs');
const record = process.env.TEST_DESCENDANT_RECORD;
fs.writeFileSync(record + '.pid', String(process.pid));
function finish() {
  const fixture = process.env.TEST_DESCENDANT_FIXTURE;
  fs.writeFileSync(record + '.partial', JSON.stringify({ fixtureAvailable: fs.existsSync(fixture) && fs.readFileSync(fixture, 'utf8') === 'Keep the descendant fixture.', finished: Date.now() }));
  fs.renameSync(record + '.partial', record);
  process.exit(0);
}
let stopping = false;
process.on('SIGTERM', () => {
  if (stopping) return;
  stopping = true;
  if (process.env.TEST_TEMP_MODE === 'delayed-exit') setTimeout(finish, 300);
});
// Retained workers outlive teardown until the observing test releases them.
setInterval(() => {
  if ((stopping || process.env.TEST_TEMP_MODE === 'normal-retained') && fs.existsSync(record + '.release')) finish();
}, 25);
setTimeout(() => process.exit(1), 60000);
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
