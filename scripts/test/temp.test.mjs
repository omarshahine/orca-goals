import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { testTempDir } from '../../plugin/test/temp.mjs'
import { groupAlive, liveGroup, retained, retainRoots } from '../process-group.mjs'

test('process group verification ignores zombie-only groups', () => {
  assert.equal(liveGroup('42 Z\n42 Zs\n43 S', 42), false)
  assert.equal(liveGroup('42 Z\n42 S', 42), true)
})

test('a denied group probe still distinguishes live workers from a departed group', { skip: process.platform === 'win32' }, async t => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  const kill = process.kill
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === -child.pid && signal === 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
    return kill(pid, signal)
  })
  try {
    assert.equal(groupAlive(child.pid), true)
  } finally {
    child.kill('SIGKILL')
    await new Promise(resolve => child.once('close', resolve))
  }
  assert.equal(groupAlive(child.pid), false)
})

test('nested active roots protect their containing fixtures until the group stops', { skip: process.platform === 'win32' }, async () => {
  const root = testTempDir('orca-goals-suite-nested-')
  const middle = join(root, 'fixtures'), nested = join(middle, 'orca-goals-suite-inner')
  mkdirSync(nested, { recursive: true })
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  const release = retainRoots(nested, child.pid)
  try {
    assert.equal(retained(root), true)
    assert.equal(retained(middle), true)
  } finally {
    child.kill('SIGKILL')
    await new Promise(resolve => child.once('close', resolve))
    release()
  }
  assert.equal(retained(root), false)
  assert.equal(groupAlive(child.pid), false)
})

async function releaseDescendant(record) {
  assert.equal(existsSync(record), false)
  writeFileSync(record + '.release', '')
  const deadline = performance.now() + 8000
  while (!existsSync(record) && performance.now() < deadline) await delay(30)
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).fixtureAvailable, true)
}

test('a normal test exit that leaves a descendant retains the suite fixtures', { skip: process.platform === 'win32', timeout: 15000 }, async () => {
  const { existing, sibling, env } = setup('normal-retained')
  const record = join(sibling, 'normal-descendant.json')
  env.TEST_DESCENDANT_RECORD = record
  const child = spawn(process.execPath, [runner, fixture], { env })
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.stderr.on('data', data => { output += data })
  const status = await new Promise(resolve => child.once('close', resolve))
  try {
    assert.equal(status, 1, output)
    assert.match(output, /process group still exists after 5 seconds/)
    await releaseDescendant(record)
  } finally {
    if (existsSync(record + '.pid') && !existsSync(record)) {
      try { process.kill(Number(readFileSync(record + '.pid', 'utf8')), 'SIGKILL') } catch (err) { if (err.code !== 'ESRCH') throw err }
    }
  }
})

const runner = fileURLToPath(new URL('../run-tests.mjs', import.meta.url))
const fixture = fileURLToPath(new URL('./fixtures/temp-run.mjs', import.meta.url))

test('a nested runner reserves physical ancestors of a symlinked temp directory', { skip: process.platform === 'win32' }, async () => {
  const { existing, sibling, env } = setup('pass')
  const physical = join(existing, 'orca-goals-suite-physical'), temp = join(physical, 'fixtures'), alias = join(existing, 'temp-link')
  mkdirSync(temp, { recursive: true })
  symlinkSync(temp, alias, 'dir')
  Object.assign(env, { TMPDIR: alias, TMP: alias, TEMP: alias })
  const preload = join(sibling, 'physical-reservation.cjs'), record = join(sibling, 'physical-reservation.json')
  writeFileSync(preload, `const fs = require('node:fs'), cp = require('node:child_process');
const original = cp.spawn;
cp.spawn = (bin, args, options) => {
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ protected: fs.readdirSync(${JSON.stringify(physical)}).some(n => n.startsWith('.retained-workers-')) }));
  return original(bin, args, options);
};
require('node:module').syncBuiltinESMExports();
`)
  const child = spawn(process.execPath, ['--require', preload, runner, fixture], { env, stdio: 'ignore' })
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 0)
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).protected, true)
})

test('standalone cleanup works inside a directory named like a retained suite root', async () => {
  const parent = testTempDir('orca-goals-suite-debug-')
  const standalone = join(parent, 'standalone.test.mjs'), location = join(parent, 'location.json')
  const helper = new URL('../../plugin/test/temp.mjs', import.meta.url).href
  writeFileSync(standalone, `import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { testTempDir } from ${JSON.stringify(helper)};
test('standalone cleanup', () => { writeFileSync(${JSON.stringify(location)}, JSON.stringify({ root: testTempDir() })); });
`)
  const env = { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent }
  delete env.NODE_TEST_CONTEXT
  const child = spawn(process.execPath, ['--test', standalone], { env, stdio: 'ignore' })
  const status = await new Promise(resolve => child.once('close', resolve))
  assert.equal(status, 0)
  assert.equal(existsSync(JSON.parse(readFileSync(location, 'utf8')).root), false)
})

test('standalone teardown preserves a nested runner fixture while its descendant is alive', { skip: process.platform === 'win32', timeout: 15000 }, async () => {
  const parent = testTempDir('orca-goals-standalone-parent-')
  const standalone = join(parent, 'standalone.test.mjs'), record = join(parent, 'descendant.json'), location = join(parent, 'location.json')
  const helper = new URL('../../plugin/test/temp.mjs', import.meta.url).href
  writeFileSync(standalone, `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { testTempDir } from ${JSON.stringify(helper)};
test('standalone fixture owner', async () => {
  const root = testTempDir('orca-goals-parent-fixture-');
  writeFileSync(${JSON.stringify(location)}, JSON.stringify({ root }));
  const env = { ...process.env, TMPDIR: root, TMP: root, TEMP: root, TEST_TEMP_MODE: 'normal-retained', TEST_DESCENDANT_RECORD: ${JSON.stringify(record)} };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [${JSON.stringify(runner)}, ${JSON.stringify(fixture)}], { env, stdio: 'ignore' });
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 1);
});
`)
  const env = { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent }
  delete env.NODE_TEST_CONTEXT
  const child = spawn(process.execPath, ['--test', standalone], { env, stdio: 'ignore' })
  const status = await new Promise(resolve => child.once('close', resolve))
  const { root } = JSON.parse(readFileSync(location, 'utf8'))
  try {
    assert.equal(status, 0)
    assert.equal(existsSync(record), false, 'the descendant must still be running at standalone teardown')
    assert.ok(existsSync(root), 'standalone teardown must retain the parent fixtures')
    await releaseDescendant(record)
  } finally {
    if (existsSync(record + '.pid') && !existsSync(record)) try { process.kill(Number(readFileSync(record + '.pid', 'utf8')), 'SIGKILL') } catch (err) { if (err.code !== 'ESRCH') throw err }
    if (existsSync(record + '.pid')) {
      const pid = Number(readFileSync(record + '.pid', 'utf8')), deadline = Date.now() + 3000
      while (groupAlive(pid) && Date.now() < deadline) await delay(20)
    }
  }
})

test('containing fixtures are reserved before a detached child can start', { skip: process.platform === 'win32' }, async () => {
  const { existing, sibling, env } = setup('pass')
  const container = join(existing, 'orca-goals-suite-container')
  mkdirSync(container)
  Object.assign(env, { TMPDIR: container, TMP: container, TEMP: container })
  const preload = join(sibling, 'reservation.cjs'), record = join(sibling, 'reservation.json')
  writeFileSync(preload, `const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
const original = cp.spawn;
cp.spawn = (bin, args, options) => {
  const parent = path.dirname(options.env.TMPDIR);
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ protected: fs.readdirSync(parent).some(n => n.startsWith('.retained-workers-')) }));
  return original(bin, args, options);
};
require('node:module').syncBuiltinESMExports();
`)
  const child = spawn(process.execPath, ['--require', preload, runner, fixture], { env, stdio: 'ignore' })
  const status = await new Promise(resolve => child.once('close', resolve))
  assert.equal(status, 0)
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).protected, true)
})

for (const failAt of [1, 2]) {
  test(`marker reservation failure at write ${failAt} prevents detached workers from starting`, { skip: process.platform === 'win32', timeout: 10000 }, async () => {
    const { existing, sibling, env } = setup('wait')
    const container = join(existing, 'orca-goals-suite-container')
    mkdirSync(container)
    Object.assign(env, { TMPDIR: container, TMP: container, TEMP: container })
    const preload = join(sibling, 'marker-failure.cjs'), record = join(sibling, 'spawned.json')
    writeFileSync(preload, `const fs = require('node:fs'), cp = require('node:child_process');
const write = fs.writeFileSync, spawn = cp.spawn;
let markers = 0;
fs.writeFileSync = (path, ...args) => {
  if (String(path).includes('.retained-workers-') && ++markers === ${failAt}) throw Object.assign(new Error('synthetic marker setup failure'), { code: 'EACCES' });
  return write(path, ...args);
};
cp.spawn = (bin, args, options) => { const child = spawn(bin, args, { ...options, stdio: 'ignore' }); write(${JSON.stringify(record)}, JSON.stringify({ pid: child.pid, root: options.env.TMPDIR })); return child; };
require('node:module').syncBuiltinESMExports();
`)
    const child = spawn(process.execPath, ['--require', preload, runner, fixture], { env })
    let output = ''
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { output += data })
    const status = await new Promise(resolve => child.once('close', resolve))
    const spawned = existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : null
    try {
      assert.equal(status, 1, output)
      assert.match(output, /synthetic marker setup failure/)
      assert.equal(spawned, null, 'reservation must finish before spawn')
      assert.deepEqual(readdirSync(container), [], 'a pre-spawn failure cleans its own root')
    } finally {
      if (spawned) try { process.kill(-spawned.pid, 'SIGKILL') } catch (err) { if (err.code !== 'ESRCH') throw err }
      const deadline = performance.now() + 3000
      while (spawned && groupAlive(spawned.pid) && performance.now() < deadline) await delay(20)
    }
  })
}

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

async function interruptRun(t, env, signal, preload = null) {
  const child = spawn(process.execPath, [...(preload ? ['--require', preload] : []), runner, fixture], { env })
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
  return { result, output, ready }
}

for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`suite temp guard cleans up after ${signal}`, { skip: process.platform === 'win32' ? 'requires POSIX signal delivery' : false, timeout: 10000 }, async t => {
    const { existing, sibling, env } = setup('wait')
    const { result, output, ready } = await interruptRun(t, env, signal)
    assert.ok(ready, output)
    assert.deepEqual(result, { code: status, signal: null }, output)
    assertPreserved(existing, sibling)
  })
}

for (const mode of ['delayed-exit', 'retained-exit']) {
  test(`POSIX interruption ${mode === 'delayed-exit' ? 'waits for descendants before cleanup' : 'retains fixtures when descendants outlive the deadline'}`, { skip: process.platform === 'win32' ? 'requires POSIX process groups' : false, timeout: 30000 }, async t => {
    const { existing, sibling, env } = setup(mode)
    const record = join(sibling, 'descendant.json')
    env.TEST_DESCENDANT_RECORD = record
    t.after(() => {
      if (existsSync(record + '.pid') && !existsSync(record)) {
        try { process.kill(Number(readFileSync(record + '.pid', 'utf8')), 'SIGKILL') }
        catch (error) { if (error.code !== 'ESRCH') throw error }
      }
    })
    const { result, output, ready } = await interruptRun(t, env, 'SIGTERM')
    const wrapperFinished = Date.now()
    assert.ok(ready, output)
    if (mode === 'delayed-exit') {
      assert.deepEqual(result, { code: 143, signal: null }, output)
      const descendant = JSON.parse(readFileSync(record, 'utf8'))
      assert.equal(descendant.fixtureAvailable, true, 'fixtures remain available during descendant shutdown')
      assert.ok(descendant.finished <= wrapperFinished, 'descendant finishes before wrapper cleanup')
      assertPreserved(existing, sibling)
    } else {
      assert.equal(result.code, 1, output)
      assert.match(output, /process group still exists after 5 seconds; temporary root retained/)
      assert.equal(readdirSync(existing).filter(name => name.startsWith('orca-goals-suite-')).length, 1)
      await releaseDescendant(record)
      assert.equal(readFileSync(join(sibling, 'sentinel.txt'), 'utf8'), 'Keep this older fixture.')
    }
  })
}

test('suite temp guard expands directory inputs into explicit test files', () => {
  const { existing, sibling, env } = setup('pass')
  writeFileSync(join(sibling, 'fixture.test.mjs'), "import { test } from 'node:test'; test('synthetic directory entry', () => {});\n")
  const preload = join(sibling, 'explicit-files.cjs')
  writeFileSync(preload, `const cp = require('node:child_process'), fs = require('node:fs'), original = cp.spawn;
cp.spawn = (bin, args, options) => {
  if (args.some(arg => fs.existsSync(arg) && fs.statSync(arg).isDirectory())) throw new Error('Test directory passed as a module');
  return original(bin, args, options);
};
require('node:module').syncBuiltinESMExports();
`)
  const result = spawnSync(process.execPath, ['--require', preload, runner, sibling], { env, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /synthetic directory entry/)
  assertPreserved(existing, sibling)
})

test('bare node test discovery does not execute the suite wrapper', () => {
  const root = testTempDir('orca-goals-discovery-')
  mkdirSync(join(root, 'scripts'))
  cpSync(runner, join(root, 'scripts', basename(runner)))
  writeFileSync(join(root, 'fixture.test.mjs'), "import { test } from 'node:test'; test('synthetic bare discovery', () => {});\n")
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--test'], { cwd: root, env, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /synthetic bare discovery/)
  assert.match(result.stdout, /(?:tests 1|# tests 1)\b/)
  assert.doesNotMatch(result.stdout + result.stderr, /Temp directory guard/)
})

for (const failure of [false, true]) {
  test(`Windows interruption ${failure ? 'retains the root on tree-kill failure' : 'stops the whole test tree before cleanup'}`, { skip: process.platform === 'win32' ? 'requires POSIX signal simulation' : false, timeout: 10000 }, async t => {
    const { existing, sibling, env } = setup('wait')
    const preload = join(sibling, 'windows-tree.cjs'), record = join(sibling, 'taskkill.json')
    writeFileSync(preload, `const cp = require('node:child_process'); require('node:os'); require('node:path');
const spawn = cp.spawn, spawnSync = cp.spawnSync;
cp.spawn = (bin, args, options) => spawn(bin, args, { ...options, detached: true });
cp.spawnSync = (bin, args, options) => {
  if (bin !== 'taskkill') return spawnSync(bin, args, options);
  require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(args));
  process.kill(-Number(args[1]), 'SIGTERM');
  return { status: ${failure ? 1 : 0} };
};
Object.defineProperty(process, 'platform', { value: 'win32' });
require('node:module').syncBuiltinESMExports();
`)
    const { result, output, ready } = await interruptRun(t, env, 'SIGTERM', preload)
    assert.ok(ready, output)
    const args = JSON.parse(readFileSync(record, 'utf8'))
    assert.deepEqual([args[0], ...args.slice(2)], ['/PID', '/T', '/F'])
    assert.ok(Number(args[1]) > 0)
    if (failure) {
      assert.equal(result.code, 1, output)
      assert.match(output, /temporary root retained/)
      assert.equal(readdirSync(existing).filter(name => name.startsWith('orca-goals-suite-')).length, 1)
      assert.equal(readFileSync(join(sibling, 'sentinel.txt'), 'utf8'), 'Keep this older fixture.')
    } else {
      assert.deepEqual(result, { code: 143, signal: null }, output)
      assertPreserved(existing, sibling)
    }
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
