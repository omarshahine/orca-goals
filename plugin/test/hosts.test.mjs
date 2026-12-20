// Issue 1: the panel's host picker and its read-only view of a paired server.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hostsFrom, limitCalls, readRemoteHost } from '../lib/hosts.mjs'
import { createOrca, pinLocal } from '../lib/orca.mjs'
import { readFileSync } from 'node:fs'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost, fakeWorld } from './helpers.mjs'

const botList = {
  bots: [
    { id: 'b1', name: 'Localbot', agent: 'claude' },
    { id: 'b2', name: 'Remotebot', agent: 'codex', server: { name: 'Example Server', on: 'example-server' } },
    { id: 'b3', name: 'Otherbot', agent: 'claude', server: { name: 'Example Server', on: 'example-server' } },
  ],
  unreachable: [{ name: 'Offline Server', on: 'offline-server', error: 'connection refused' }],
}

test('hosts: this computer by its Orca name, paired servers by their --environment selector', () => {
  const h = hostsFrom(botList, 'Example Laptop')
  assert.deepEqual(h.local, { name: 'Example Laptop', bots: ['Localbot'] })
  assert.deepEqual(h.paired, [
    { environment: 'example-server', name: 'Example Server', bots: ['Otherbot', 'Remotebot'], reachable: true },
    { environment: 'offline-server', name: 'Offline Server', bots: [], reachable: false, error: 'connection refused' },
  ])
  assert.equal(hostsFrom({}, null).local.name, 'this computer')
})

function remoteCall(overrides = {}) {
  const calls = []
  const answers = {
    'bot list': { bots: [{ id: 'r1', name: 'Remotebot', agent: 'codex', paused: false }, { id: 'r2', name: 'Plainbot', paused: true }, { id: 'x', name: 'Laptopbot', server: { name: 'Laptop', on: 'laptop' } }] },
    'automations list': { automations: [
      { id: 'a1', name: 'orca-goals: dream', enabled: true, nextRunAt: 1000, bot: { botId: 'r1' } },
      { id: 'a2', name: 'orca-goals: relationships', enabled: false, nextRunAt: null, bot: { botId: 'r1' } },
      { id: 'a3', name: 'orca-goals nightly update', enabled: true, bot: { botId: 'r1' } },
      { id: 'a4', name: 'Unrelated job', enabled: true, bot: { botId: 'r1' } },
      { id: 'a5', name: 'orca-goals: dream', enabled: true, bot: { botId: 'someone-else' } },
    ] },
    'automations runs': args => (args.includes('a1') ? { runs: [{ status: 'completed', finishedAt: 900, outputSnapshot: { content: `  ${'x'.repeat(2000)}  ` } }] } : { runs: [] }),
    'bot item': args => (args.includes('r1') ? { items: [{ number: 3, title: 'Example question' }, { title: 'no number' }] } : { items: [] }),
    ...overrides,
  }
  const call = async args => {
    calls.push(args)
    const answer = answers[args.slice(0, 2).join(' ')]
    if (answer instanceof Error) throw answer
    return typeof answer === 'function' ? answer(args) : structuredClone(answer)
  }
  return { call, calls }
}

test('a paired server is read only through Orca CLI calls with --environment, never written', async () => {
  const { call, calls } = remoteCall()
  const r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  assert.ok(calls.every(args => args.at(-2) === '--environment' && args.at(-1) === 'example-server'))
  assert.ok(calls.every(args => ['bot list', 'automations list', 'automations runs', 'bot item'].includes(args.slice(0, 2).join(' '))))
  assert.ok(calls.filter(a => a[0] === 'bot' && a[1] === 'item').every(a => a[2] === 'list'))
  assert.deepEqual(r.bots.map(b => b.bot), ['Plainbot', 'Remotebot'])
  const [plain, remote] = r.bots
  assert.deepEqual([plain.enrolled, plain.paused, plain.jobs], [false, true, []])
  assert.deepEqual(remote.jobs.map(j => [j.name, j.enabled, j.nextRun]), [['dream', true, 1000], ['relationships', false, null]])
  assert.equal(remote.jobs[0].lastRun.status, 'completed')
  assert.equal(remote.jobs[0].lastRun.at, 900)
  assert.equal(remote.jobs[0].lastRun.summary.length, 1200)
  assert.equal(remote.jobs[1].lastRun, null)
  assert.deepEqual(remote.needsYou, [{ number: 3, title: 'Example question' }])
})

test('a failed history or item read is reported per bot without hiding the rest', async () => {
  const { call } = remoteCall({ 'automations runs': new Error('timeout: no answer'), 'bot item': new Error('unavailable: server busy') })
  const r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  const remote = r.bots.find(b => b.bot === 'Remotebot')
  assert.equal(remote.jobs.length, 2)
  assert.match(remote.jobs[0].historyError, /timeout/)
  assert.match(remote.itemsError, /unavailable/)
})

test('worker: mind.hosts lists hosts; mind.remote refuses anything but a reachable paired server', async () => {
  const w = fakeWorld()
  const { host, requests } = fakeHost({ bots: '' })
  const calls = []
  const remote = remoteCall()
  const cli = {
    call: async args => {
      calls.push(args)
      if (args[0] === 'host') return { machineName: 'Example Laptop', platform: 'darwin' }
      if (args.includes('--environment')) return remote.call(args)
      if (args[0] === 'bot' && args[1] === 'list') return structuredClone(botList)
      if (args[0] === 'environment') return { environments: [] }
      throw new Error(`unexpected ${args.join(' ')}`)
    },
    listAutomations: async () => [],
  }
  activate(host, { cli, env: w.env })
  try {
    const hosts = await requests['mind.hosts']()
    assert.equal(hosts.local.name, 'Example Laptop')
    assert.deepEqual(hosts.paired.map(h => h.environment), ['example-server', 'offline-server'])
    await assert.rejects(requests['mind.remote']({ environment: 'made-up' }), e => e.code === 'bad_host')
    await assert.rejects(requests['mind.remote']({ environment: 'offline-server' }), e => e.code === 'unavailable' && /connection refused/.test(e.message))
    await assert.rejects(requests['mind.remote']({}), e => e.code === 'bad_host')
    const r = await requests['mind.remote']({ environment: 'example-server' })
    assert.equal(r.name, 'Example Server')
    assert.ok(calls.some(a => a.includes('--environment') && a.includes('example-server')))
    assert.ok(!calls.some(a => a.includes('offline-server') || a.includes('made-up')))
  } finally { deactivate() }
})

test('items: Orca\'s per-status count is the total; without it a full page reads as 20+', async () => {
  const many = n => Array.from({ length: n }, (_, i) => ({ number: i + 1, title: `Item ${i + 1}` }))
  let { call, calls } = remoteCall({ 'bot item': args => (args.includes('r1') ? { items: many(21), counts: { needs_you: 34 } } : { items: [] }) })
  let r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  let bot = r.bots.find(b => b.bot === 'Remotebot')
  assert.ok(calls.some(a => a[1] === 'item' && a.includes('--limit') && a[a.indexOf('--limit') + 1] === '21'))
  assert.deepEqual([bot.needsYou.length, bot.needsYouTotal, bot.needsYouMore], [20, 34, false])
  ;({ call } = remoteCall({ 'bot item': args => (args.includes('r1') ? { items: many(21) } : { items: [] }) }))
  r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  bot = r.bots.find(b => b.bot === 'Remotebot')
  assert.deepEqual([bot.needsYou.length, bot.needsYouTotal, bot.needsYouMore], [20, 20, true])
  ;({ call } = remoteCall({ 'bot item': args => (args.includes('r1') ? { items: many(20) } : { items: [] }) }))
  r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  bot = r.bots.find(b => b.bot === 'Remotebot')
  assert.deepEqual([bot.needsYou.length, bot.needsYouTotal, bot.needsYouMore], [20, 20, false])
})

function busyServer({ bots = 6, jobsPerBot = 10, delay = 2, tally } = {}) {
  const automations = []
  const list = Array.from({ length: bots }, (_, i) => ({ id: `r${i}`, name: `Bot${i}` }))
  for (const b of list) for (let j = 0; j < jobsPerBot; j++) automations.push({ id: `${b.id}-${j}`, name: `orca-goals: job-${j}`, enabled: true, bot: { botId: b.id } })
  return async args => {
    tally.active++; tally.started++; tally.peak = Math.max(tally.peak, tally.active)
    await new Promise(resolve => setTimeout(resolve, typeof delay === 'function' ? delay(args) : delay))
    tally.active--
    const key = args.slice(0, 2).join(' ')
    if (key === 'bot list') return { bots: list }
    if (key === 'automations list') return { automations }
    if (key === 'automations runs') return { runs: [{ status: 'completed', finishedAt: 1 }] }
    return { items: [] }
  }
}

test('overlapping refreshes of several hosts share one pool of four CLI calls', async () => {
  const tally = { active: 0, peak: 0, started: 0 }
  const pool = limitCalls(busyServer({ tally }))
  const reads = await Promise.all(['one', 'two', 'three'].map(environment => readRemoteHost(pool, { environment, name: environment })))
  for (const r of reads) assert.equal(r.bots.reduce((n, b) => n + b.jobs.length, 0), 60)
  assert.ok(tally.peak <= 4, `peak ${tally.peak}`)
  assert.ok(tally.peak > 1)
})

test('a slow remote call times out for the caller and frees its slot when it settles', async () => {
  const limited = limitCalls(args => (args[0] === 'stuck' ? new Promise(resolve => setTimeout(resolve, 50)) : Promise.resolve('ok')), { concurrency: 1, timeoutMs: 20 })
  await assert.rejects(limited(['stuck', 'call']), e => e.code === 'timeout')
  assert.equal(await limited(['next', 'call']), 'ok')
})

test('a queued call whose deadline has passed is skipped without starting a process', async () => {
  let started = 0
  const limited = limitCalls(async () => { started++; await new Promise(resolve => setTimeout(resolve, 30)); return 'ok' }, { concurrency: 1 })
  const first = limited(['a', 'b'])
  await assert.rejects(limited(['c', 'd'], { deadline: Date.now() + 5 }), e => e.code === 'timeout')
  assert.equal(await first, 'ok')
  assert.equal(started, 1)
})

test('a slow host returns what arrived within the budget and marks the rest timed out', async () => {
  const tally = { active: 0, peak: 0, started: 0 }
  // History reads are slow; items are fast. 60 histories at 4 at a time cannot finish in 300 ms.
  const pool = limitCalls(busyServer({ tally, delay: args => (args[1] === 'runs' ? 40 : 1) }))
  const started = Date.now()
  const r = await readRemoteHost(pool, { environment: 'slow', name: 'Slow' }, { budgetMs: 300 })
  assert.ok(Date.now() - started < 3000, 'answered near the budget')
  const jobs = r.bots.flatMap(b => b.jobs)
  assert.equal(jobs.length, 60)
  const done = jobs.filter(j => j.lastRun), late = jobs.filter(j => !j.lastRun)
  assert.ok(done.length > 0, 'keeps the runs that arrived')
  assert.ok(late.length > 0)
  assert.ok(late.every(j => /timeout/.test(j.historyError)))
  assert.ok(done.every(j => j.historyError === undefined))
  assert.ok(r.bots.every(b => b.itemsError === undefined))
  // Calls still queued after the budget are skipped, not started later.
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.ok(tally.started < 2 + 6 + 60, `started ${tally.started}`)
})

test('a failed automations list shows jobs unavailable and still reads each bot\'s items', async () => {
  const { call } = remoteCall({ 'automations list': new Error('unavailable: scheduler busy') })
  const r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  const bot = r.bots.find(b => b.bot === 'Remotebot')
  assert.match(bot.jobsError, /scheduler busy/)
  assert.deepEqual(bot.jobs, [])
  assert.deepEqual(bot.needsYou, [{ number: 3, title: 'Example question' }])
  assert.equal(bot.itemsError, undefined)
})

test('worker: overlapping refreshes of one host share a single read', async () => {
  const w = fakeWorld()
  const { host, requests } = fakeHost({ bots: '' })
  let botLists = 0
  const remote = remoteCall()
  const cli = {
    call: async args => {
      if (args[0] === 'host') return { machineName: 'Example Laptop' }
      if (args.includes('--environment')) {
        if (args[0] === 'bot' && args[1] === 'list') { botLists++; await new Promise(resolve => setTimeout(resolve, 20)) }
        return remote.call(args)
      }
      return structuredClone(botList)
    },
    listAutomations: async () => [],
  }
  activate(host, { cli, env: w.env })
  try {
    const [a, b] = await Promise.all([requests['mind.remote']({ environment: 'example-server' }), requests['mind.remote']({ environment: 'example-server' })])
    assert.equal(botLists, 1)
    assert.deepEqual(a, b)
    await requests['mind.remote']({ environment: 'example-server' })
    assert.equal(botLists, 2, 'a later refresh reads again')
  } finally { deactivate() }
})

test('local CLI calls are pinned to this computer, whatever ORCA_ENVIRONMENT says', async () => {
  const seen = []
  const runner = async args => { seen.push(args); return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }) } }
  const local = createOrca(runner, { local: true })
  await local.call(['bot', 'list'])
  await local.call(['host', 'name'])
  await local.call(['bot', 'list', '--environment', 'example-server'])
  await local.call(['environment', 'list'])
  assert.deepEqual(seen, [
    ['bot', 'list', '--environment', 'local', '--json'],
    ['host', 'name', '--environment', 'local', '--json'],
    ['bot', 'list', '--environment', 'example-server', '--json'],
    ['environment', 'list', '--json'],
  ])
  seen.length = 0
  await createOrca(runner).call(['bot', 'list'])
  assert.deepEqual(seen, [['bot', 'list', '--json']], 'bot-side callers keep their own CLI context')
  assert.deepEqual(pinLocal(['automations', 'list']), ['automations', 'list', '--environment', 'local'])
  // The worker and the owner's local scripts read this computer's bot homes.
  const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')
  assert.match(read('../worker.mjs'), /createOrca\(undefined, \{ local: true \}\)/)
  assert.match(read('../scripts/enroll.mjs'), /createOrca\(undefined, \{ local: true \}\)/)
  assert.match(read('../scripts/run-now.mjs'), /createOrca\(undefined, \{ local: true \}\)/)
})

test('owner identity follows the local item client and is unavailable on an ambient pairing', async (t) => {
  const previous = process.env.ORCA_ENVIRONMENT
  process.env.ORCA_ENVIRONMENT = 'example-server'
  t.after(() => {
    if (previous === undefined) delete process.env.ORCA_ENVIRONMENT
    else process.env.ORCA_ENVIRONMENT = previous
  })
  const seen = []
  const status = { state: 'signed-in', userId: 'account-owner' }
  const runner = async args => {
    seen.push(args)
    return { code: 0, stdout: JSON.stringify({ ok: true, result: status }) }
  }
  assert.equal(await createOrca(runner).call(['auth', 'status']), null)
  assert.deepEqual(await createOrca(runner, { local: true }).call(['auth', 'status']), status)
  process.env.ORCA_ENVIRONMENT = 'local'
  const ambientLocal = createOrca(runner)
  await ambientLocal.call(['bot', 'item', 'show', '1'])
  assert.deepEqual(await ambientLocal.call(['auth', 'status']), status)
  assert.deepEqual(seen, [
    ['auth', 'status', '--json'],
    ['bot', 'item', 'show', '1', '--environment', 'local', '--json'],
    ['auth', 'status', '--json'],
  ])
})

test('hosts: saved pairings seed the list, so a reachable server with no bots still shows', () => {
  const environments = { environments: [{ id: 'id-example', name: 'Example Server' }, { id: 'id-empty', name: 'Empty Server' }] }
  const h = hostsFrom(botList, 'Example Laptop', environments)
  assert.deepEqual(h.paired, [
    { environment: 'id-empty', name: 'Empty Server', bots: [], reachable: true },
    { environment: 'example-server', name: 'Example Server', bots: ['Otherbot', 'Remotebot'], reachable: true },
    { environment: 'offline-server', name: 'Offline Server', bots: [], reachable: false, error: 'connection refused' },
  ].sort((a, b) => a.name.localeCompare(b.name)).map(x => x.name === 'Example Server' ? { ...x, environment: 'id-example' } : x))
  // A server Orca names by id matches its saved pairing too.
  const byId = hostsFrom({ bots: [{ name: 'Remotebot', server: { name: 'Example Server', on: 'id-example' } }] }, 'Laptop', environments)
  assert.deepEqual(byId.paired.find(p => p.environment === 'id-example').bots, ['Remotebot'])
  assert.equal(byId.paired.length, 2)
})

test('worker: host discovery reads this computer once per overlap and goes through the shared pool', async () => {
  const w = fakeWorld()
  const { host, requests } = fakeHost({ bots: '' })
  const counts = {}
  let active = 0, peak = 0
  const cli = {
    call: async args => {
      const key = args.filter(a => a !== '--environment').slice(0, 2).join(' ') + (args.includes('--environment') ? ' remote' : '')
      counts[key] = (counts[key] || 0) + 1
      active++; peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
      if (args[0] === 'host') return { machineName: 'Example Laptop' }
      if (args[0] === 'environment') return { environments: [{ id: 'id-empty', name: 'Empty Server' }] }
      if (args.includes('--environment')) return args[1] === 'list' && args[0] === 'bot' ? { bots: [] } : { automations: [] }
      return structuredClone(botList)
    },
    listAutomations: async () => [],
  }
  activate(host, { cli, env: w.env })
  try {
    const answers = await Promise.all([requests['mind.hosts'](), requests['mind.hosts'](), requests['mind.remote']({ environment: 'id-empty' }), requests['mind.remote']({ environment: 'id-empty' })])
    assert.equal(counts['bot list'], 1, 'one discovery for overlapping requests')
    assert.equal(counts['host name'], 1)
    assert.equal(counts['bot list remote'], 1, 'one read of the host for overlapping refreshes')
    assert.ok(peak <= 4, `peak ${peak}`)
    assert.ok(answers[0].paired.some(p => p.environment === 'id-empty' && p.bots.length === 0))
    assert.deepEqual(answers[2].bots, [])
  } finally { deactivate() }
})

test('hosts: an outage or bot row named only by a shared display name is not pinned on either pairing', () => {
  const environments = { environments: [{ id: 'id-a', name: 'Twin' }, { id: 'id-b', name: 'Twin' }, { id: 'id-c', name: 'Solo' }] }
  const list = {
    bots: [{ name: 'Ambiguousbot', server: { name: 'Twin', on: 'Twin' } }, { name: 'Bbot', server: { name: 'Twin', on: 'id-b' } }, { name: 'Solobot', server: { name: 'Solo', on: 'Solo' } }],
    unreachable: [{ name: 'Twin', on: 'Twin', error: 'down' }, { name: 'Solo', error: 'down too' }],
  }
  const h = hostsFrom(list, 'Laptop', environments)
  const by = id => h.paired.find(p => p.environment === id)
  assert.equal(h.paired.length, 3)
  assert.deepEqual([by('id-a').reachable, by('id-a').bots], [true, []])
  assert.deepEqual([by('id-b').reachable, by('id-b').bots], [true, ['Bbot']])
  assert.deepEqual([by('id-c').reachable, by('id-c').bots, by('id-c').error], [false, ['Solobot'], 'down too'])
  // An outage named by stable id applies to that pairing only.
  const byId = hostsFrom({ bots: [], unreachable: [{ name: 'Twin', on: 'id-b', error: 'down' }] }, 'Laptop', environments)
  assert.deepEqual(byId.paired.filter(p => p.reachable === false).map(p => p.environment), ['id-b'])
})

function discoveryWorld({ environmentList = () => ({ environments: [{ id: 'id-example', name: 'Example Server' }] }), localDelay = () => 0 } = {}) {
  const w = fakeWorld()
  const { host, requests } = fakeHost({ bots: '' })
  const remote = remoteCall()
  const cli = {
    call: async args => {
      if (args.includes('--environment')) return remote.call(args)
      await new Promise(resolve => setTimeout(resolve, localDelay(args)))
      if (args[0] === 'host') return { machineName: 'Example Laptop' }
      if (args[0] === 'environment') return environmentList()
      return { bots: [{ id: 'b1', name: 'Localbot' }] }
    },
    listAutomations: async () => [],
  }
  return { w, host, requests, cli }
}

test('worker: a failed pairing list fails discovery instead of silently dropping servers with no bots', async () => {
  let fail = false
  const { w, host, requests, cli } = discoveryWorld({ environmentList: () => { if (fail) throw new Error('unavailable: settings locked'); return { environments: [{ id: 'id-example', name: 'Example Server' }] } } })
  activate(host, { cli, env: w.env })
  try {
    const first = await requests['mind.hosts']()
    assert.deepEqual(first.paired.map(p => [p.environment, p.bots]), [['id-example', []]])
    fail = true
    await assert.rejects(requests['mind.hosts'](), e => /paired servers: unavailable: settings locked/.test(e.message))
    // A host from the last discovery is still read by its id.
    const r = await requests['mind.remote']({ environment: 'id-example' })
    assert.equal(r.environment, 'id-example')
  } finally { deactivate() }
})

test('worker: the read budget starts when a refresh arrives and covers a slow discovery', async () => {
  let slow = false
  const { w, host, requests, cli } = discoveryWorld({ localDelay: () => (slow ? 400 : 0) })
  activate(host, { cli, env: w.env, remoteBudgetMs: 120, discoveryBudgetMs: 5000 })
  try {
    slow = true
    let started = Date.now()
    await assert.rejects(requests['mind.remote']({ environment: 'id-example' }), e => e.code === 'timeout')
    assert.ok(Date.now() - started < 350, `no host known: answered in ${Date.now() - started} ms`)
    slow = false
    await requests['mind.hosts']()
    slow = true
    started = Date.now()
    const r = await requests['mind.remote']({ environment: 'id-example' })
    assert.ok(Date.now() - started < 350, `known host: answered in ${Date.now() - started} ms`)
    assert.equal(r.environment, 'id-example')
    assert.deepEqual(r.bots.map(b => b.bot), ['Plainbot', 'Remotebot'])
  } finally { deactivate(); await new Promise(resolve => setTimeout(resolve, 450)) }
})

test('hosts: two pairings with one display name get distinct names and no false "no bots"', () => {
  const environments = { environments: [{ id: 'aaaaaaaa-1111', name: 'Twin' }, { id: 'bbbbbbbb-2222', name: 'Twin' }, { id: 'cccccccc-3333', name: 'Solo' }] }
  const h = hostsFrom({ bots: [{ name: 'Ambiguousbot', server: { name: 'Twin', on: 'Twin' } }, { name: 'Solobot', server: { name: 'Solo', on: 'Solo' } }] }, 'Laptop', environments)
  const by = id => h.paired.find(p => p.environment === id)
  assert.equal(by('aaaaaaaa-1111').name, 'Twin (aaaaaaaa)')
  assert.equal(by('bbbbbbbb-2222').name, 'Twin (bbbbbbbb)')
  assert.equal(by('cccccccc-3333').name, 'Solo')
  assert.equal(by('aaaaaaaa-1111').botsUnknown, true)
  assert.equal(by('bbbbbbbb-2222').botsUnknown, true)
  assert.equal(by('cccccccc-3333').botsUnknown, undefined)
  // Without an ambiguous row the twins' empty lists stand.
  const quiet = hostsFrom({ bots: [] }, 'Laptop', environments)
  assert.ok(quiet.paired.every(p => p.botsUnknown === undefined))
  assert.equal(new Set(quiet.paired.map(p => p.name)).size, 3)
})

test('a successful item answer without an items list reads as unavailable, not an empty inbox', async () => {
  for (const answer of [{}, { counts: { needs_you: 0 } }, { items: null }]) {
    const { call } = remoteCall({ 'bot item': () => structuredClone(answer) })
    const r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
    const bot = r.bots.find(b => b.bot === 'Remotebot')
    assert.match(bot.itemsError, /no items/, JSON.stringify(answer))
    assert.deepEqual(bot.needsYou, [])
  }
})

test('a remote bot row without an ID gets an unreadable inbox, never a name-based query', async () => {
  const { call, calls } = remoteCall({ 'bot list': { bots: [{ id: 'r1', name: 'Remotebot' }, { name: 'remotebot' }] } })
  const r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  const noId = r.bots.find(b => b.bot === 'remotebot')
  assert.match(noId.itemsError, /no ID/)
  assert.deepEqual(noId.needsYou, [])
  assert.deepEqual(r.bots.find(b => b.bot === 'Remotebot').needsYou, [{ number: 3, title: 'Example question' }])
  const items = calls.filter(a => a[0] === 'bot' && a[1] === 'item')
  assert.equal(items.length, 1)
  assert.equal(items[0][items[0].indexOf('--bot') + 1], 'r1')
})
