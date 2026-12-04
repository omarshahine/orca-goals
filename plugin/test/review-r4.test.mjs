// Regression tests for the round 4 review of PR #1.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readState, updateState, writeTemp } from '../lib/state.mjs'
import { fakeWorld } from './helpers.mjs'

const counter = (s) => ({ ...s, counter: (s.counter || 0) + 1 })
const ZERO = { ...process.env, ORCA_GOALS_STATE_PRUNE_AGE_MS: '0', ORCA_GOALS_STATE_TOMBSTONE_AGE_MS: '0' }
const files = (home) => readdirSync(join(home, 'mind/state'))
const versionFiles = (home) => files(home).filter((f) => /^\d{12}\.json$/.test(f))

test('P2: a committed writer that pauses while its successors are pruned never applies twice', () => {
  const { home } = fakeWorld()
  updateState(home, counter, ZERO) // version 1
  let calls = 0
  updateState(home, (s) => (calls++, counter(s)), ZERO, {
    afterCommit: (attempt) => {
      // A has committed version 2. Before A returns, B commits 15 versions and
      // prunes (zero ages), so A's successor version 3 is gone.
      if (attempt === 0) for (let i = 0; i < 15; i++) updateState(home, counter, ZERO)
    },
  })
  assert.equal(calls, 1, 'the transform ran once')
  assert.equal(readState(home).counter, 17)
})

test('P2: same race with the default ages: one apply, all updates kept', () => {
  const { home } = fakeWorld()
  updateState(home, counter)
  let calls = 0
  updateState(home, (s) => (calls++, counter(s)), process.env, {
    afterCommit: (attempt) => {
      if (attempt === 0) for (let i = 0; i < 15; i++) updateState(home, counter)
    },
  })
  assert.equal(calls, 1)
  assert.equal(readState(home).counter, 17)
})

test('P2: a pruned number stays taken as a tombstone, so a stale writer cannot reuse it', () => {
  const { home } = fakeWorld()
  const env = { ...process.env, ORCA_GOALS_STATE_PRUNE_AGE_MS: '0' } // tombstones kept a week
  updateState(home, counter, env) // version 1
  let calls = 0
  updateState(home, (s) => (calls++, counter(s)), env, {
    beforeCommit: (attempt) => {
      // A read version 1; B commits 15 more and tombstones the old ones.
      if (attempt === 0) for (let i = 0; i < 15; i++) updateState(home, counter, env)
    },
  })
  assert.ok(calls >= 2, 'A saw its base change and retried')
  assert.equal(readState(home).counter, 17)
  const tomb = versionFiles(home).filter((f) => readFileSync(join(home, 'mind/state', f), 'utf8') === '')
  assert.ok(tomb.includes('000000000001.json') && tomb.includes('000000000002.json'), 'low numbers are tombstones, not free')
})

test('P2: tombstones are deleted lowest first, only once a week old', () => {
  const { home } = fakeWorld()
  const env = { ...process.env, ORCA_GOALS_STATE_PRUNE_AGE_MS: '0' }
  for (let i = 0; i < 15; i++) updateState(home, counter, env)
  const dir = join(home, 'mind/state')
  const old = new Date(Date.now() - 8 * 24 * 3600000)
  // Age only tombstones 2 and 3: nothing may be deleted while 1 is young.
  for (const f of ['000000000002.json', '000000000003.json']) utimesSync(join(dir, f), old, old)
  updateState(home, counter, env)
  assert.ok(existsSync(join(dir, '000000000002.json')), 'not deleted past a younger lower tombstone')
  utimesSync(join(dir, '000000000001.json'), old, old)
  updateState(home, counter, env)
  for (const f of ['000000000001.json', '000000000002.json', '000000000003.json']) assert.equal(existsSync(join(dir, f)), false, f)
  assert.ok(existsSync(join(dir, '000000000004.json')), 'young tombstone 4 kept')
  assert.equal(readState(home).counter, 17)
})

test('P3: abandoned temp files are cleaned once old; fresh ones are left', () => {
  const { home } = fakeWorld()
  updateState(home, counter)
  const dir = join(home, 'mind/state')
  writeFileSync(join(dir, '.tmp-1-old'), '{"partial":')
  writeFileSync(join(dir, '.tmp-2-fresh'), '{"partial":')
  const old = new Date(Date.now() - 2 * 3600000)
  utimesSync(join(dir, '.tmp-1-old'), old, old)
  updateState(home, counter)
  assert.equal(existsSync(join(dir, '.tmp-1-old')), false)
  assert.ok(existsSync(join(dir, '.tmp-2-fresh')))
})

test('P3: a failed temp write removes its temp file', () => {
  const { home } = fakeWorld()
  const dir = join(home, 'mind/state')
  mkdirSync(dir, { recursive: true })
  assert.throws(
    () => writeTemp(dir, 'x', () => {
      throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })
    }),
    /ENOSPC/,
  )
  assert.deepEqual(files(home), [])
})

test('P3: a state that cannot be serialized leaves no temp file and no version', () => {
  const { home } = fakeWorld()
  updateState(home, counter)
  assert.throws(() => updateState(home, (s) => ({ ...s, bad: 1n })), /BigInt/)
  assert.deepEqual(files(home).filter((f) => f.startsWith('.tmp')), [])
  assert.equal(versionFiles(home).length, 1)
  assert.equal(readState(home).counter, 1)
})

// Round 5 review: the empty-base case.
test('R5: a first writer that read an empty folder cannot reuse a freed number 1', () => {
  const { home } = fakeWorld()
  let calls = 0
  updateState(home, (s) => (calls++, counter(s)), ZERO, {
    beforeCommit: (attempt) => {
      // A read an empty folder. B makes versions 1 to 15; with zero ages the
      // tombstone of version 1 is deleted, so number 1 is free again.
      if (attempt === 0) for (let i = 0; i < 15; i++) updateState(home, counter, ZERO)
    },
  })
  assert.equal(readState(home).counter, 16)
  assert.ok(calls >= 2, 'A retried from the current state')
  assert.equal(existsSync(join(home, 'mind/state/000000000001.json')), false, 'number 1 was not refilled')
})

test('R5: a stale writer never links at or below the newest number on disk', () => {
  const { home } = fakeWorld()
  updateState(home, counter, ZERO)
  updateState(home, counter, ZERO) // versions 1 and 2
  let calls = 0
  updateState(home, (s) => (calls++, counter(s)), ZERO, {
    beforeCommit: (attempt) => {
      if (attempt === 0) for (let i = 0; i < 30; i++) updateState(home, counter, ZERO)
    },
  })
  assert.equal(readState(home).counter, 33)
  assert.ok(calls >= 2)
})

test('R5: a corrupt newest version: the next commit goes above it and keeps the last good state', () => {
  const { home } = fakeWorld()
  updateState(home, counter)
  updateState(home, counter)
  writeFileSync(join(home, 'mind/state/000000000003.json'), '{"broken"')
  updateState(home, counter)
  assert.equal(readState(home).counter, 3)
  assert.ok(existsSync(join(home, 'mind/state/000000000004.json')))
})

test('R5: a folder whose newest files are all tombstones still reads and commits above them', () => {
  const { home } = fakeWorld()
  updateState(home, counter)
  updateState(home, counter)
  for (const f of versionFiles(home)) writeFileSync(join(home, 'mind/state', f), '')
  assert.equal(readState(home).counter, undefined, 'nothing readable: empty state')
  updateState(home, counter)
  assert.equal(readState(home).counter, 1)
  assert.ok(existsSync(join(home, 'mind/state/000000000003.json')), 'committed above the tombstones')
})
