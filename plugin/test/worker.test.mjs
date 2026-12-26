import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import activate, { deactivate, enrolledBots, parseBots } from '../worker.mjs'
import { BOT_ID, fakeHost, fakeOrca, fakeWorld } from './helpers.mjs'

test('concurrent panel requests cap history reads across all job rows', async () => {
  const w = fakeWorld()
  const automations = Array.from({ length: 12 }, (_, i) => ({ id: `test-${i}`, name: `orca-goals: goal-checkin goal-${i}`, bot: { botId: BOT_ID }, enabled: true }))
  const cli = fakeOrca({ automations })
  let active = 0
  let peak = 0
  let count = 0
  cli.automationRuns = async id => {
    count++
    active++
    peak = Math.max(peak, active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    if (id === 'test-0') throw new Error('history read failed')
    return []
  }
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli, env: w.env, autoApply: false })
  const views = await Promise.all([requests['mind.overview']({}), requests['mind.overview']({})])
  assert.equal(count, 15)
  await requests['mind.overview']({})
  assert.equal(count, 30, 'settled histories are refreshed immediately; only in-flight reads are shared')
  assert.ok(peak <= 3, `history concurrency reached ${peak}`)
  assert.ok(views.every(view => view.bots[0].jobs.length === 15))
  assert.ok(views.every(view => view.bots[0].jobs.find(job => job.id === 'test-0').historyError === 'history read failed'))
})

test('mind.run reports bad_job before checking a stale runtime', async () => {
  const w = fakeWorld()
  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli: fakeOrca(), env: w.env })
  deactivate()
  await assert.rejects(requests['mind.run']({ bot: w.bot, job: 'unknown' }), { code: 'bad_job' })
})

test('unenrolled bots get enrollment guidance rather than an upgrade error', async () => {
  const w = fakeWorld()
  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli: fakeOrca(), env: w.env })
  deactivate()
  const bot = (await requests['mind.overview']({ refreshMirrors: false })).bots[0]
  assert.equal(bot.enrolled, false)
  assert.equal(bot.runtimeCompatible, null)
  await assert.rejects(requests['mind.run']({ bot: w.bot, job: 'dream' }), /not enrolled/)
})

test('parseBots skips empty entries and rejects invalid ones', () => {
  assert.deepEqual(parseBots(' AlphaBot, BetaBot ,HelperBot,,'), ['AlphaBot', 'BetaBot', 'HelperBot'])
  assert.throws(() => parseBots('AlphaBot,line\nbreak'), /not a bot name/)
  assert.throws(() => parseBots(`AlphaBot,${'x'.repeat(65)}`), /not a bot name/)
})

test('the worker registers its commands and panel requests and reconciles each bot', async () => {
  const { bot } = fakeWorld()
  const { host, handlers, requests } = fakeHost({ bots: `${bot},Ghost` })
  const cli = fakeOrca()
  activate(host, { cli })
  deactivate()
  assert.deepEqual(Object.keys(handlers).sort(), ['dream-now', 'pause', 'reconcile', 'refresh-status', 'resume', 'skill-review-now', 'study-now', 'unenroll'])
  assert.deepEqual(Object.keys(requests).sort(), ['mind.apply', 'mind.feed.interact', 'mind.feed.read', 'mind.hosts', 'mind.knowledge.record', 'mind.knowledge.records', 'mind.knowledge.sources', 'mind.overview', 'mind.pause', 'mind.remote', 'mind.run', 'mind.task.details'])
  const out = await handlers.reconcile()
  assert.match(out, /Testbot: \d+ steps/)
  assert.match(out, /Ghost: failed/)
  assert.deepEqual(cli.state.automations.map((a) => a.name), ['orca-goals: dream', 'orca-goals: study', 'orca-goals: skill-review', 'orca-goals: inbox-delivery', 'orca-goals: memory-upkeep', 'orca-goals: relationships', 'orca-goals: ideas'])
})

test('upgrade defaults restore panel and command controls for enrolled bots only', async () => {
  const w = fakeWorld({ bot: 'LegacyBot' })
  const cli = fakeOrca()
  // Set up the enrollment marker and jobs using the previous explicit path.
  const first = fakeHost({ bots: w.bot })
  activate(first.host, { cli, env: w.env })
  deactivate()
  await first.handlers.reconcile()
  const other = join(w.env.ORCA_GOALS_BOTS_ROOT, 'unenrolledbot')
  mkdirSync(other)
  writeFileSync(join(other, 'bot.json'), JSON.stringify({ name: 'UnenrolledBot' }))
  assert.deepEqual(enrolledBots(w.env), [w.bot])

  for (const settings of [{}, { bots: '@enrolled' }]) {
    const upgraded = fakeHost(settings)
    activate(upgraded.host, { cli, env: w.env })
    deactivate()
    const view = await upgraded.requests['mind.overview']({ refreshMirrors: false })
    assert.deepEqual(view.bots.map((b) => b.bot), [w.bot])
    assert.match(await upgraded.handlers.pause(), /LegacyBot: paused 7 automations/)
    assert.ok(cli.state.automations.every((a) => !a.enabled))
    assert.match(await upgraded.handlers.resume(), /LegacyBot: resumed 7 automations/)
    assert.ok(cli.state.automations.every((a) => a.enabled))
    assert.match(await upgraded.handlers['dream-now'](), /LegacyBot: started/)
  }

  // A saved empty selection still disables controls; it is not the default.
  const empty = fakeHost({ bots: '' })
  activate(empty.host, { cli, env: w.env })
  deactivate()
  assert.deepEqual((await empty.requests['mind.overview']({ refreshMirrors: false })).bots, [])
  assert.match(await empty.handlers.pause(), /No bots/)

  const upgraded = fakeHost({})
  activate(upgraded.host, { cli, env: w.env })
  deactivate()
  assert.match(await upgraded.handlers.unenroll(), /LegacyBot: removed:/)
  assert.deepEqual(enrolledBots(w.env), [])
})

test('an activation upkeep CLI failure warns without blocking panel controls', async () => {
 const { readState, updateState } = await import('../lib/state.mjs')
 const { jobHealth } = await import('../lib/health.mjs')
 const w = fakeWorld(); mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'legacy-runtime')
 const cli = fakeOrca({ automations: [{ id: 'existing-dream', name: 'orca-goals: dream', bot: { botId: BOT_ID }, enabled: true }] })
 const call = cli.call
 cli.call = async args => { if (args[1] === 'create' && args.includes('orca-goals: memory-upkeep')) throw new Error('Synthetic startup CLI failure'); return call(args) }
 const { host, requests } = fakeHost({ bots: w.bot })
 activate(host, { cli, env: w.env, autoApply: false })
 const view = (await requests['mind.overview']({ refreshMirrors: false })).bots[0]
 assert.equal(view.runtimeCompatible, true); assert.match(view.memoryUpkeepWarning, /Synthetic startup CLI failure/)
 assert.equal(readState(w.home, w.env).memoryUpkeepError.includes('startup CLI'), true)
 updateState(w.home, s => ({ ...s, health: { ...s.health, 'memory-upkeep': { status: 'failed', reason: 'A real failed run' } } }), w.env)
 assert.equal(jobHealth(w.home, 'memory-upkeep', null, w.env).status, 'failed')
 assert.equal((await requests['mind.pause']({ bot: w.bot, paused: true })).paused, true)
 assert.equal((await requests['mind.pause']({ bot: w.bot, paused: false })).paused, false)
 assert.equal((await requests['mind.run']({ bot: w.bot, job: 'dream' })).started, 'existing-dream')
})

test('a relationship setup failure warns independently and leaves panel controls usable', async () => {
 const { jobHealth } = await import('../lib/health.mjs'); const { updateState } = await import('../lib/state.mjs')
 const w = fakeWorld(); mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'legacy-runtime')
 const cli = fakeOrca({ automations: [{ id: 'existing-dream', name: 'orca-goals: dream', bot: { botId: BOT_ID }, enabled: true }] })
 const call = cli.call
 cli.call = async args => { if (args[1] === 'create' && args.includes('orca-goals: relationships')) throw new Error('Synthetic relationship startup failure'); return call(args) }
 const { host, requests } = fakeHost({ bots: w.bot }); const logs = []; host.log = text => logs.push(text)
 activate(host, { cli, env: w.env, autoApply: false })
 const view = (await requests['mind.overview']({ refreshMirrors: false })).bots[0]
 assert.ok(logs.some(text => text.includes('Synthetic relationship startup failure')))
 assert.equal(view.runtimeCompatible, true); assert.match(view.relationshipUpkeepWarning, /Synthetic relationship/)
 assert.equal(jobHealth(w.home, 'relationships', null, w.env).status, 'source_failure')
 updateState(w.home, s => ({ ...s, health: { ...s.health, relationships: { status: 'unverified', reason: 'No verified output' } } }), w.env)
 assert.equal(jobHealth(w.home, 'relationships', null, w.env).status, 'unverified')
 assert.equal((await requests['mind.pause']({ bot: w.bot, paused: true })).paused, true)
 assert.equal((await requests['mind.pause']({ bot: w.bot, paused: false })).paused, false)
 assert.equal((await requests['mind.run']({ bot: w.bot, job: 'dream' })).started, 'existing-dream')
})

test('Feed reads wait for activation runtime reconciliation', async () => {
  const w = fakeWorld(); const cli = fakeOrca()
  mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'legacy')
  let release
  const pending = new Promise(resolve => { release = resolve })
  const list = cli.listAutomations
  cli.listAutomations = async () => { await pending; return list() }
  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli, env: w.env, autoApply: false })
  let finished = false
  const read = requests['mind.feed.read']({ bot: w.bot }).then(result => { finished = true; return result })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  release()
  const result = await read
  assert.equal(finished, true); assert.deepEqual(result.cards, [])
})

test('Task details handler enforces bot scope and exposes real history or explicit local-only fallback', async () => {
 const w = fakeWorld()
 mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'copied-runtime')
 const cli = fakeOrca({ automations: [{ id: 'detail-job', name: 'orca-goals: dream', bot: { botId: BOT_ID }, enabled: true, rrule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=0' }] })
 let history = null
 cli.automationRuns = async () => history
 const { host, requests } = fakeHost({ bots: w.bot })
 activate(host, { cli, env: w.env, autoApply: false })
 await requests['mind.overview']({ refreshMirrors: true })
 const local = await requests['mind.task.details']({ bot: w.bot, id: 'detail-job' })
 assert.equal(local.historyAvailable, false); assert.deepEqual(local.history, [])
 assert.match(local.historyLabel, /local contract evidence only/)
 history = [{ id: 'real-run', status: 'failed', startedAt: '2026-12-05T10:00:00Z', error: 'Visible failure' }]
 const remote = await requests['mind.task.details']({ bot: w.bot, id: 'detail-job' })
 assert.equal(remote.historyAvailable, true); assert.equal(remote.history[0].id, 'real-run'); assert.equal(remote.history[0].error, 'Visible failure')
 history = [{ id: 'external-run', status: 'running' }]
 const fresh = await requests['mind.task.details']({ bot: w.bot, id: 'detail-job' })
 assert.equal(fresh.history[0].id, 'external-run')
 await assert.rejects(requests['mind.task.details']({ bot: 'Not enrolled', id: 'detail-job' }), /not a bot/)
 await assert.rejects(requests['mind.task.details']({ bot: w.bot, id: 'other-job' }), /no plugin task/)
})

test('an upkeep automation-list failure is visible without disabling runtime controls',async()=>{
 const w=fakeWorld();mkdirSync(join(w.home,'mind'),{recursive:true});writeFileSync(join(w.home,'mind/VERSION'),'fixture-runtime')
 const cli=fakeOrca(),list=cli.listAutomations;let calls=0
 cli.listAutomations=async()=>{if(++calls===2)throw new Error('Synthetic upkeep listing failure');return list()}
 const {host,requests}=fakeHost({bots:w.bot});activate(host,{cli,env:w.env,autoApply:false})
 const view=(await requests['mind.overview']({refreshMirrors:false})).bots[0]
 assert.equal(view.runtimeCompatible,true);assert.match(view.memoryUpkeepWarning,/Synthetic upkeep listing failure/)
 await requests['mind.pause']({bot:w.bot})
})

test('a slow in-flight history remains shared beyond the former cache TTL', async () => {
 const w=fakeWorld();const cli=fakeOrca({automations:[{id:'slow',name:'orca-goals: dream',bot:{botId:BOT_ID}}]})
 let entered;const started=new Promise(resolve=>{entered=resolve});const releases=[];let calls=0
 cli.automationRuns=async id=>{if(id!=='slow')return [];calls++;entered();await new Promise(resolve=>releases.push(resolve));return []}
 mkdirSync(join(w.home,'mind'),{recursive:true});writeFileSync(join(w.home,'mind/VERSION'),'fixture')
 const {host,requests}=fakeHost({bots:w.bot});activate(host,{cli,env:w.env,autoApply:false})
 const first=requests['mind.overview']({});await started
 const realNow=Date.now;const time=realNow();Date.now=()=>time+6000
 let second
 try {second=requests['mind.overview']({});await new Promise(setImmediate);assert.equal(calls,1)}
 finally {Date.now=realNow;for(const release of releases)release();await Promise.all([first,second])}
})

for (const unavailable of ['unsupported', 'error']) test(`Run now exposes ${unavailable} history warnings in panel and command results`, async () => {
 const w = fakeWorld(); mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'legacy-runtime')
 const cli = fakeOrca({ automations: [{ id: 'existing-dream', name: 'orca-goals: dream', bot: { botId: BOT_ID }, enabled: true }] })
 cli.automationRuns = async () => { if (unavailable === 'unsupported') return null; throw new Error('History unavailable') }
 const { host, requests, handlers } = fakeHost({ bots: w.bot })
 activate(host, { cli, env: w.env, autoApply: false })
 const result = await requests['mind.run']({ bot: w.bot, job: 'dream' })
 assert.equal(result.started, 'existing-dream'); assert.match(result.warnings.join(' '), /in-flight runs could not be checked/)
 assert.match(await handlers['dream-now'](), /started existing-dream; .*in-flight runs could not be checked/)
})
