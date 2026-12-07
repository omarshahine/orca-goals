// Coverage parts churn: each state update must write only what changed, a
// no-op must write nothing, a losing writer must not leave orphan copies,
// and unreferenced parts must be collected soon and on an idle bot.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fakeWorld } from './helpers.mjs'
import { maintainCoverage } from '../lib/coverage.mjs'
import { collectCoverageParts, readState, readVersioned, updateState } from '../lib/state.mjs'
import { fsOps } from '../lib/platform.mjs'

const partsDir = w => join(w.home, 'mind/coverage/state')
const listing = w => new Set(readdirSync(partsDir(w)))
const versionsOf = w => readdirSync(join(w.home, 'mind/state')).filter(n => /^\d{12}\.json$/.test(n)).length
const bytesOf = (w, names) => [...names].reduce((n, f) => n + statSync(join(partsDir(w), f)).size, 0)
const added = (w, before) => [...listing(w)].filter(f => !before.has(f))

function busyCoverage() {
  const offsets = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`source-${String(i).padStart(5, '0')}-${'x'.repeat(40)}`, i]))
  return {
    sources: { one: { length: 4 } },
    jobs: { dream: { offsets: offsets(3000) }, study: { offsets: offsets(3000) }, ideas: { offsets: {} } },
    batches: { first: { job: 'dream', chunks: Array.from({ length: 400 }, (_, i) => ({ id: `c${i}`, start: i })) }, second: { job: 'ideas', chunks: [] } },
    receipts: {},
  }
}

test('a receipt for one job rewrites only that job entry, not every job', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  const before = listing(w)
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, jobs: { ...s.coverage.jobs, ideas: { offsets: { one: 4 } } } } }), w.env)
  const fresh = added(w, before)
  // The ideas entry and the manifest. The two large job entries and both
  // batches are reused.
  assert.equal(fresh.length, 2)
  assert.ok(bytesOf(w, fresh) < 4096, `wrote ${bytesOf(w, fresh)} bytes for a one-entry change`)
  assert.deepEqual(readState(w.home, w.env).coverage.jobs.ideas, { offsets: { one: 4 } })
  assert.equal(Object.keys(readState(w.home, w.env).coverage.jobs.dream.offsets).length, 3000)
  // Entry order survives the split.
  assert.deepEqual(Object.keys(readState(w.home, w.env).coverage.jobs), ['dream', 'study', 'ideas'])
  assert.deepEqual(Object.keys(readState(w.home, w.env).coverage.batches), ['first', 'second'])
})

test('an update that changes nothing writes no version and no coverage part', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  const before = listing(w)
  const count = versionsOf(w)
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage } }), w.env)
  updateState(w.home, s => s, w.env)
  assert.equal(versionsOf(w), count)
  assert.deepEqual(added(w, before), [])
  // A real change still commits.
  updateState(w.home, s => ({ ...s, paused: true }), w.env)
  assert.equal(versionsOf(w), count + 1)
  assert.equal(readState(w.home, w.env).paused, true)
})

test('a writer that loses the race does not leave a second copy of its parts', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  const before = listing(w)
  let raced = false
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, jobs: { ...s.coverage.jobs, ideas: { offsets: { two: 9 } } } } }), w.env, {
    beforeCommit: attempt => { if (attempt === 0 && !raced) { raced = true; updateState(w.home, s => ({ ...s, paused: true }), w.env) } },
  })
  assert.equal(raced, true)
  const state = readState(w.home, w.env)
  assert.equal(state.paused, true)
  assert.deepEqual(state.coverage.jobs.ideas, { offsets: { two: 9 } })
  // One ideas entry and one manifest, however many tries it took.
  assert.equal(added(w, before).length, 2)
})

test('an idle bot collects aged unreferenced parts during maintenance without a state write', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  for (let i = 0; i < 4; i++) updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, jobs: { ...s.coverage.jobs, ideas: { offsets: { [`k${i}`]: i } } } } }), w.env)
  maintainCoverage(w.home, w.env)
  const orphan = join(partsDir(w), `${'a'.repeat(64)}.json`)
  writeFileSync(orphan, '{}')
  const old = new Date(Date.now() - 11 * 60000)
  for (const file of readdirSync(partsDir(w))) utimesSync(join(partsDir(w), file), old, old)
  const live = readVersioned(w.home, w.env)
  const count = versionsOf(w)
  maintainCoverage(w.home, w.env)
  assert.equal(existsSync(orphan), false)
  assert.equal(versionsOf(w), count, 'maintenance with nothing to change must not commit')
  // Everything the current state names is kept and still reads.
  assert.ok(existsSync(join(partsDir(w), `${live.coverageRoot}.json`)))
  assert.deepEqual(readState(w.home, w.env).coverage, live.state.coverage)
  // Fresh unreferenced parts wait out the grace (a writer may be about to commit them).
  const young = join(partsDir(w), `${'b'.repeat(64)}.json`)
  writeFileSync(young, '{}')
  collectCoverageParts(w.home, w.env, { force: true })
  assert.equal(existsSync(young), true)
})

test('a reader whose snapshot was collected under it reads the newer top', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: { sources: { one: 'first' }, transport: {} } }), w.env)
  const first = readVersioned(w.home, w.env)
  const readFile = fsOps.readFile
  let moved = false
  fsOps.readFile = (path, ...rest) => {
    const text = readFile(path, ...rest)
    if (!moved && String(path).endsWith(`${String(first.version).padStart(12, '0')}.json`)) {
      moved = true
      fsOps.readFile = readFile
      updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: { one: 'second' } } }), w.env)
      writeFileSync(join(partsDir(w), `${first.coverageRoot}.json`), '')
    }
    return text
  }
  try {
    assert.deepEqual(readState(w.home, w.env).coverage.sources, { one: 'second' })
  } finally {
    fsOps.readFile = readFile
  }
  assert.equal(moved, true)
})

test('one part that cannot be removed does not stop the collection pass', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  const old = new Date(Date.now() - 11 * 60000)
  // A directory with a part's name cannot be unlinked; it sorts first.
  const stuck = join(partsDir(w), `${'0'.repeat(64)}.json`)
  mkdirSync(stuck)
  const orphan = join(partsDir(w), `${'f'.repeat(64)}.json`)
  writeFileSync(orphan, '{}')
  for (const path of [stuck, orphan]) utimesSync(path, old, old)
  collectCoverageParts(w.home, w.env, { force: true })
  assert.equal(existsSync(orphan), false)
  // The directory may have been moved aside, but it could not be removed.
  assert.ok(existsSync(stuck) || existsSync(join(partsDir(w), `.gc-${'0'.repeat(64)}.json`)))
})

const age = (w, minutes = 11) => {
  const old = new Date(Date.now() - minutes * 60000)
  for (const file of readdirSync(partsDir(w))) utimesSync(join(partsDir(w), file), old, old)
}

test('the collector never removes a part a head committed during its pass names', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: { sources: { one: 'first' }, transport: {} } }), w.env)
  const first = readVersioned(w.home, w.env)
  for (let i = 0; i < 5; i++) updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: { one: `next ${i}` } } }), w.env)
  age(w)
  // Between the collector's first scan and its removal, a writer commits a
  // head that names parts the scan found unreferenced.
  const collected = collectCoverageParts(w.home, w.env, { force: true, hooks: { afterAside: () => {
    const top = readVersioned(w.home, w.env)
    const next = String(top.version + 1).padStart(12, '0')
    writeFileSync(join(w.home, 'mind/state', `${next}.json`), JSON.stringify({ id: 'late', baseId: top.id, state: { version: 3, coverageRef: first.coverageRoot } }))
  } } })
  assert.ok(collected > 0, 'the pass must collect something else')
  assert.deepEqual(readState(w.home, w.env).coverage.sources, { one: 'first' })
})

test('a collector takes nothing from a writer stalled past the grace before its link', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  // The writer stalls between its last check and link(): every part ages,
  // and a collector, which cannot see the uncommitted head, runs.
  let during
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, jobs: { ...s.coverage.jobs, ideas: { offsets: { late: 1 } } } } }), w.env, {
    beforeLink: () => {
      age(w)
      const before = [...listing(w)].filter(f => /^[a-f0-9]{64}\.json$/.test(f))
      assert.equal(collectCoverageParts(w.home, w.env, { force: true }), 0)
      during = { before, after: [...listing(w)].filter(f => /^[a-f0-9]{64}\.json$/.test(f)), aside: [...listing(w)].filter(f => f.startsWith('.gc-')) }
    },
  })
  // Nothing was set aside or removed while the writer was in flight, so its
  // head never depended on a restore after link().
  assert.deepEqual(during.after, during.before)
  assert.deepEqual(during.aside, [])
  assert.deepEqual(readState(w.home, w.env).coverage.jobs.ideas, { offsets: { late: 1 } })
  // Done writing, the writer no longer holds the collector off.
  assert.deepEqual([...listing(w)].filter(f => f.startsWith('.writer-')), [])
})

test('a writer in another live process holds the collector off; a dead one does not', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: { sources: { one: 'first' }, transport: {} } }), w.env)
  for (let i = 0; i < 4; i++) updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, transport: { revision: i } } }), w.env)
  // Learn this host's marker prefix from a writer of this process.
  let prefix
  updateState(w.home, s => ({ ...s, paused: true }), w.env, { beforeLink: () => { prefix = [...listing(w)].find(f => f.startsWith('.writer-')).split('-').slice(0, 2).join('-') } })
  age(w)
  const marker = pid => join(partsDir(w), `${prefix}-${pid}-abcdef`)
  // The parent process of this test is alive.
  writeFileSync(marker(process.ppid), '')
  assert.equal(collectCoverageParts(w.home, w.env, { force: true }), 0)
  assert.ok(existsSync(marker(process.ppid)))
  unlinkSync(marker(process.ppid))
  // A process that has exited: its marker is removed and the pass runs.
  const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString()
  writeFileSync(marker(gone), '')
  assert.ok(collectCoverageParts(w.home, w.env, { force: true }) > 0)
  assert.equal(existsSync(marker(gone)), false)
})

test('a version or manifest the collector cannot read keeps every part', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  for (const which of ['version', 'manifest']) {
    const w = fakeWorld()
    updateState(w.home, s => ({ ...s, coverage: { sources: { one: 'first' }, transport: {} } }), w.env)
    const first = readVersioned(w.home, w.env)
    updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: { one: 'second' } } }), w.env)
    updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, transport: { revision: 1 } } }), w.env)
    age(w)
    // Only the first version names its sources part and manifest.
    const file = which === 'version'
      ? join(w.home, 'mind/state', `${String(first.version).padStart(12, '0')}.json`)
      : join(partsDir(w), `${first.coverageRoot}.json`)
    const parts = [...listing(w)].filter(f => /^[a-f0-9]{64}\.json$/.test(f))
    chmodSync(file, 0)
    try {
      assert.equal(collectCoverageParts(w.home, w.env, { force: true }), 0, which)
    } finally {
      chmodSync(file, 0o644)
    }
    assert.deepEqual([...listing(w)].filter(f => /^[a-f0-9]{64}\.json$/.test(f)).sort(), parts.sort(), which)
    assert.deepEqual(readVersioned(w.home, w.env).state.coverage?.sources ?? readState(w.home, w.env).coverage.sources, { one: 'second' })
  }
})

test('a retry after a lost link reuses the parts the first try wrote', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  const before = listing(w)
  let calls = 0
  updateState(w.home, s => { calls++; return { ...s, coverage: { ...s.coverage, jobs: { ...s.coverage.jobs, ideas: { offsets: { reused: 3 } } } } } }, w.env, {
    beforeLink: attempt => { if (attempt === 0) updateState(w.home, s => ({ ...s, paused: true }), w.env) },
  })
  assert.equal(calls, 2)
  assert.equal(readState(w.home, w.env).paused, true)
  // One ideas entry and one manifest, though both tries published.
  assert.equal(added(w, before).length, 2)
})

test('a writer restores a reused part the collector set aside right before its link', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  const before = [...listing(w)]
  // A collector quarantines every older part after the writer's pre-link
  // freshen; most of them are entries the new head reuses unchanged.
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, jobs: { ...s.coverage.jobs, ideas: { offsets: { late: 1 } } } } }), w.env, {
    beforeLink: () => { for (const f of before) renameSync(join(partsDir(w), f), join(partsDir(w), `.gc-${f}`)) },
  })
  // Only the replaced ideas entry and the old manifest stay set aside.
  const aside = [...listing(w)].filter(f => f.startsWith('.gc-'))
  assert.equal(aside.length, 2)
  // Without the set-aside copies the head still reads in full, so every part
  // it reuses is back under its own name.
  for (const f of aside) unlinkSync(join(partsDir(w), f))
  const coverage = readState(w.home, w.env).coverage
  assert.equal(Object.keys(coverage.jobs.dream.offsets).length, 3000)
  assert.equal(coverage.batches.first.chunks.length, 400)
  assert.deepEqual(coverage.jobs.ideas, { offsets: { late: 1 } })
})

test('a committed update is never reported failed or applied twice when its restore step fails', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: busyCoverage() }), w.env)
  let calls = 0
  let result
  try {
    result = updateState(w.home, s => { calls++; return { ...s, coverage: { ...s.coverage, jobs: { ...s.coverage.jobs, ideas: { offsets: { locked: 1 } } } } } }, w.env, {
      beforeLink: () => {
        // Take the writer's fresh parts and make the folder unwritable, so the
        // restore after link() fails.
        const fresh = readdirSync(partsDir(w)).filter(f => statSync(join(partsDir(w), f)).mtimeMs > Date.now() - 2000)
        for (const f of fresh) writeFileSync(join(partsDir(w), f), '')
        for (const f of fresh) unlinkSync(join(partsDir(w), f))
        chmodSync(partsDir(w), 0o555)
      },
    })
  } finally {
    chmodSync(partsDir(w), 0o755)
  }
  assert.equal(calls, 1)
  assert.deepEqual(result.coverage.jobs.ideas, { offsets: { locked: 1 } })
})

test('a reader that finds a child part collected under it reads the newer top', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, coverage: { sources: { one: 'first' }, transport: {} } }), w.env)
  const first = readVersioned(w.home, w.env)
  const readFile = fsOps.readFile
  let moved = false
  fsOps.readFile = (path, ...rest) => {
    const text = readFile(path, ...rest)
    if (!moved && String(path).endsWith(`${String(first.version).padStart(12, '0')}.json`)) {
      moved = true
      fsOps.readFile = readFile
      updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, sources: { one: 'second' } } }), w.env)
      unlinkSync(join(partsDir(w), `${first.coverageParts.sources}.json`))
    }
    return text
  }
  try {
    assert.deepEqual(readState(w.home, w.env).coverage.sources, { one: 'second' })
  } finally {
    fsOps.readFile = readFile
  }
  assert.equal(moved, true)
})
