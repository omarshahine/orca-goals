import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { testTempDir } from '../../plugin/test/temp.mjs'

const runner = fileURLToPath(new URL('../test.mjs', import.meta.url))
const fixture = fileURLToPath(new URL('./fixtures/temp-run.mjs', import.meta.url))

function setup(mode) {
  const existing = testTempDir('orca-goals-existing-')
  const sibling = join(existing, 'orca-goals-older')
  mkdirSync(sibling)
  writeFileSync(join(sibling, 'sentinel.txt'), 'Keep this older fixture.')
  const env = { ...process.env, TMPDIR: existing, TMP: existing, TEMP: existing, TEST_TEMP_MODE: mode }
  delete env.NODE_TEST_CONTEXT
  return { existing, sibling, env }
}

function assertPreserved(existing, sibling) {
  assert.ok(existsSync(existing), 'the runner must leave the temp parent alone')
  assert.deepEqual(readdirSync(existing), ['orca-goals-older'], 'the runner removes only its own suite root')
  assert.equal(readFileSync(join(sibling, 'sentinel.txt'), 'utf8'), 'Keep this older fixture.')
}

for (const mode of ['pass', 'fail', 'leak']) {
  test(`suite temp guard handles a ${mode}ing test run`, () => {
    const { existing, sibling, env } = setup(mode)
    const result = spawnSync(process.execPath, [runner, fixture], {
      env,
      encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.equal(result.status, mode === 'pass' ? 0 : 1, result.stdout + result.stderr)
    assert.match(result.stdout + result.stderr, mode === 'leak' ? /guard failed: 1 orca-goals-\* entries/ : /guard passed/)
    assertPreserved(existing, sibling)
  })
}

for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`suite temp guard cleans up after ${signal}`, { skip: process.platform === 'win32' ? 'requires POSIX signal delivery' : false, timeout: 10000 }, async t => {
    const { existing, sibling, env } = setup('wait')
    const child = spawn(process.execPath, [runner, fixture], { env })
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    })
    let output = '', ready = false
    child.stdout.on('data', data => {
      output += data
      if (!ready && output.includes('TEMP_FIXTURE_READY')) {
        ready = true
        child.kill(signal)
      }
    })
    child.stderr.on('data', data => { output += data })
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    assert.ok(ready, output)
    assert.deepEqual(result, { code: status, signal: null }, output)
    assertPreserved(existing, sibling)
  })
}

test('suite temp guard runs when Node does not support test-timeout', () => {
  const { existing, sibling, env } = setup('pass')
  const preload = join(sibling, 'node-options.cjs')
  writeFileSync(preload, `const cp = require('node:child_process');
for (const name of ['spawn', 'spawnSync']) {
  const original = cp[name];
  cp[name] = (bin, args, options) => {
    if (args.some(arg => arg.startsWith('--test-timeout'))) throw new Error('test-timeout unsupported');
    if (name === 'spawnSync' && args[0] === '--help') return { status: 0, stdout: '--test\\n' };
    return original(bin, args, options);
  };
}
require('node:module').syncBuiltinESMExports();
`)
  const result = spawnSync(process.execPath, ['--require', preload, runner, fixture], { env, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /synthetic temp directory lifecycle/)
  assertPreserved(existing, sibling)
})
