// Regression tests for the round 2 and round 3 reviews of PR #1.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { atomicWriteAbs, recheckParent, writeInHome } from '../lib/files.mjs'
import { readState, readVersioned, updateState } from '../lib/state.mjs'
import { fakeWorld, SYMLINK_SKIP } from './helpers.mjs'

function runChildren(n, env) {
  const start = String(Date.now() + 600)
  const child = fileURLToPath(new URL('./fixtures/race-child.mjs', import.meta.url))
  return Promise.all(
    Array.from({ length: n }, () =>
      new Promise((resolve, reject) => {
        const c = spawn(process.execPath, [child], { env: { ...process.env, ...env, RACE_START: start } })
        let err = ''
        c.stderr.on('data', (d) => (err += d))
        c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err))))
      }),
    ),
  )
}

const counter = (s) => ({ ...s, counter: (s.counter || 0) + 1 })
const stateFiles = (home) => readdirSync(join(home, 'mind/state'))

// Round 3 replaced the state lock with versioned compare-and-swap commits.
// These tests force the interleavings deterministically with hooks.

test('R3: a writer that loses the race re-reads and keeps the other update', () => {
  const { home } = fakeWorld()
  let calls = 0
  updateState(home, (s) => (calls++, counter(s)), process.env, {
    beforeCommit: (attempt) => {
      if (attempt === 0) updateState(home, counter) // B commits first
    },
  })
  assert.equal(readState(home).counter, 2)
  assert.equal(calls, 2, 'A re-ran its change on the new version once')
})

test('R3: the next version built on my commit is a success, not a retry (no double apply)', () => {
  const { home } = fakeWorld()
  let calls = 0
  updateState(home, (s) => (calls++, counter(s)), process.env, {
    afterCommit: (attempt) => {
      if (attempt === 0) updateState(home, counter) // B builds on A's fresh commit
    },
  })
  assert.equal(readState(home).counter, 2)
  assert.equal(calls, 1)
})

test('R3: a writer paused past pruning cannot refill a freed slot and lose an update', () => {
  const { home } = fakeWorld()
  const env = { ...process.env, ORCA_GOALS_STATE_PRUNE_AGE_MS: '0' }
  updateState(home, counter, env) // version 1
  let calls = 0
  updateState(home, (s) => (calls++, counter(s)), env, {
    beforeCommit: (attempt) => {
      // While A sleeps on version 1, B commits 15 versions and prunes old ones.
      if (attempt === 0) for (let i = 0; i < 15; i++) updateState(home, counter, env)
    },
  })
  assert.equal(readState(home).counter, 17)
  assert.ok(calls >= 2, 'A retried')
  const nums = stateFiles(home).filter((f) => /^\d{12}\.json$/.test(f)).map((f) => Number(f.slice(0, 12)))
  assert.equal(Math.max(...nums), readVersioned(home).version)
})

test('R3: a crash mid-update leaves nothing that blocks or delays the next writer', () => {
  const { home } = fakeWorld()
  updateState(home, counter)
  // A crashed writer leaves only a temp file; there is no lock to go stale.
  writeFileSync(join(home, 'mind/state/.tmp-99999-deadbeef'), '{"partial":')
  const t0 = Date.now()
  updateState(home, counter)
  assert.ok(Date.now() - t0 < 1000)
  assert.equal(readState(home).counter, 2)
})

test('R3: a corrupt newest version falls back to the last good state', () => {
  const { home } = fakeWorld()
  updateState(home, counter)
  writeFileSync(join(home, 'mind/state/000000000002.json'), 'not json')
  assert.equal(readState(home).counter, 1)
  updateState(home, counter)
  assert.equal(readState(home).counter, 2)
})

test('R3: four processes, ten updates each: all forty kept', async () => {
  const { home, bot, env } = fakeWorld()
  mkdirSync(join(home, 'mind'), { recursive: true })
  await runChildren(4, { ...env, RACE_HOME: home, RACE_BOT: bot, RACE_MODE: 'incr', RACE_COUNT: '10' })
  assert.equal(readState(home).counter, 40)
  assert.deepEqual(stateFiles(home).filter((f) => f.startsWith('.tmp')), [])
})

test('P3: a parent folder swapped for a symlink before the rename aborts the write', { skip: SYMLINK_SKIP }, () => {
  const { home } = fakeWorld()
  writeInHome(home, 'goals/a/notes.md', 'v1\n')
  const outside = mkdtempSync(join(tmpdir(), 'orca-goals-outside-'))
  // Capture the identity of goals/a as writeInHome does, then swap it.
  const st = lstatSync(join(home, 'goals/a'))
  const identity = `${st.dev}:${st.ino}`
  renameSync(join(home, 'goals/a'), join(home, 'goals/a-moved'))
  symlinkSync(outside, join(home, 'goals/a'))
  assert.throws(() => atomicWriteAbs(join(home, 'goals/a/notes.md'), 'evil\n', recheckParent(home, 'goals/a/notes.md', process.env, identity)), /symlink|changed/)
  assert.equal(existsSync(join(outside, 'notes.md')), false)
  assert.deepEqual(readdirSync(outside), [], 'temp file removed too')
})

test('P3: a parent folder replaced by a different real folder aborts the write', () => {
  const { home } = fakeWorld()
  writeInHome(home, 'goals/b/notes.md', 'v1\n')
  const st = lstatSync(join(home, 'goals/b'))
  const identity = `${st.dev}:${st.ino}`
  renameSync(join(home, 'goals/b'), join(home, 'goals/b-moved'))
  mkdirSync(join(home, 'goals/b'))
  assert.throws(() => atomicWriteAbs(join(home, 'goals/b/notes.md'), 'x\n', recheckParent(home, 'goals/b/notes.md', process.env, identity)), /changed/)
})
