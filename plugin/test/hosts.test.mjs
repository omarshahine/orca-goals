// Issue 1: the panel's host picker and its read-only view of a paired server.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hostsFrom, limitCalls, readRemoteHost } from '../lib/hosts.mjs'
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
    'bot item': args => (args.includes('Remotebot') ? { items: [{ number: 3, title: 'Example question' }, { title: 'no number' }] } : { items: [] }),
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
  let { call, calls } = remoteCall({ 'bot item': args => (args.includes('Remotebot') ? { items: many(21), counts: { needs_you: 34 } } : { items: [] }) })
  let r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  let bot = r.bots.find(b => b.bot === 'Remotebot')
  assert.ok(calls.some(a => a[1] === 'item' && a.includes('--limit') && a[a.indexOf('--limit') + 1] === '21'))
  assert.deepEqual([bot.needsYou.length, bot.needsYouTotal, bot.needsYouMore], [20, 34, false])
  ;({ call } = remoteCall({ 'bot item': args => (args.includes('Remotebot') ? { items: many(21) } : { items: [] }) }))
  r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  bot = r.bots.find(b => b.bot === 'Remotebot')
  assert.deepEqual([bot.needsYou.length, bot.needsYouTotal, bot.needsYouMore], [20, 20, true])
  ;({ call } = remoteCall({ 'bot item': args => (args.includes('Remotebot') ? { items: many(20) } : { items: [] }) }))
  r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  bot = r.bots.find(b => b.bot === 'Remotebot')
  assert.deepEqual([bot.needsYou.length, bot.needsYouTotal, bot.needsYouMore], [20, 20, false])
})

test('a remote refresh shares one small pool of CLI calls across every bot and job', async () => {
  let active = 0, peak = 0
  const automations = []
  const bots = Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, name: `Bot${i}` }))
  for (const b of bots) for (let j = 0; j < 10; j++) automations.push({ id: `${b.id}-${j}`, name: `orca-goals: job-${j}`, enabled: true, bot: { botId: b.id } })
  const call = async args => {
    active++; peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, 2))
    active--
    const key = args.slice(0, 2).join(' ')
    if (key === 'bot list') return { bots }
    if (key === 'automations list') return { automations }
    if (key === 'automations runs') return { runs: [] }
    return { items: [] }
  }
  const r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' })
  assert.equal(r.bots.reduce((n, b) => n + b.jobs.length, 0), 60)
  assert.ok(peak <= 4, `peak ${peak}`)
  assert.ok(peak > 1)
})

test('a stuck remote call times out on its own deadline and frees its slot', async () => {
  const limited = limitCalls(args => (args[0] === 'stuck' ? new Promise(() => {}) : Promise.resolve('ok')), { concurrency: 1, timeoutMs: 20 })
  await assert.rejects(limited(['stuck', 'call']), e => e.code === 'timeout')
  assert.equal(await limited(['next', 'call']), 'ok')
  const { call } = remoteCall({ 'automations runs': () => new Promise(() => {}) })
  const r = await readRemoteHost(call, { environment: 'example-server', name: 'Example Server' }, { timeoutMs: 20 })
  assert.match(r.bots.find(b => b.bot === 'Remotebot').jobs[0].historyError, /timeout/)
})
