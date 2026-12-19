import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, outsideCommands, plan, runNow, runtimeStamp, setPaused, SOUL_LINE } from '../lib/enroll.mjs'
import { userCorePath } from '../lib/paths.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { fakeOrca, fakeWorld, orcaTriggerError, testTempDir } from './helpers.mjs'
import { SYSTEM_JOBS, jobSpec } from '../lib/jobs.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const R2 = ['AGENTS.md', 'CLAUDE.md', 'bot.json', 'SOUL.md', 'MEMORY.md', 'skills/example/SKILL.md']
const fingerprint = (home) => Object.fromEntries(R2.map((f) => [f, createHash('sha256').update(readFileSync(join(home, f))).digest('hex') + statSync(join(home, f)).mtimeMs]))

function syntheticAutomationCli(failStudy = false) {
  return `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2), file = process.argv[1] + '.state';
const rows = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
const flag = k => a[a.indexOf(k) + 1];
const fail = ${failStudy} && a[0] === 'automations' && a[1] === 'create' && a.includes('orca-goals: study');
let result = a[0] === 'bot' && a[1] === 'tools' ? { own: [] } : {};
if (a[0] === 'automations' && a[1] === 'list') result = { automations: rows };
if (!fail && a[0] === 'automations' && a[1] === 'create') {
  const automation = { id: 'auto-' + rows.length, name: flag('--name'), bot: { botId: flag('--bot') } };
  rows.push(automation); fs.writeFileSync(file, JSON.stringify(rows)); result = { automation };
}
process.stdout.write(JSON.stringify(fail ? { ok: false, error: { code: 'conflict', message: 'synthetic study failure' } } : { ok: true, result }));
`
}

async function enroll(bot, orca, opts = {}) {
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', ...opts })
  await apply(p, { orca, pluginRoot, now: new Date('2026-11-30T09:00:00') })
  return p
}

test('a dry plan changes nothing and lists the outside commands', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  const before = readdirSync(home).sort()
  // The command lines are the macOS ones (POSIX quoting), on any host.
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', platform: 'darwin' })
  assert.deepEqual(readdirSync(home).sort(), before)
  assert.equal(orca.calls.length, 0)
  const cmds = outsideCommands(p, 'darwin')
  assert.equal(cmds.length, 8)
  assert.match(cmds[0], /^orca automations create --name 'orca-goals: dream' --bot 00000000-0000-4000-8000-000000000001 --trigger 'FREQ=DAILY;BYHOUR=4;BYMINUTE=0' .*--runs-in new --results-to none --model claude-opus-5-5 --effort high$/)
  assert.match(cmds[1], /^orca automations create --name 'orca-goals: study' --bot 00000000-0000-4000-8000-000000000001 --trigger 'FREQ=DAILY;BYHOUR=4;BYMINUTE=30' .*--job study' --runs-in new --results-to none --model claude-opus-5-5 --effort high$/)
  assert.match(cmds[2], /^orca automations create --name 'orca-goals: skill-review' --bot 00000000-0000-4000-8000-000000000001 --trigger 'FREQ=DAILY;BYHOUR=5;BYMINUTE=0' .*--precheck '.*--job skill-review' --runs-in new --results-to none --model claude-opus-5-5 --effort high$/)
  assert.match(cmds[3], /--name 'orca-goals: inbox-delivery'.*--trigger '5 8,16 \* \* \*'/)
  // POSIX quoting of a Windows home path (a test on a Windows host) nests quotes.
  if (process.platform !== 'win32') assert.match(cmds[7], /^orca bot tools add '\/usr\/local\/bin\/node .*mind\/bin\/mcp\.mjs --bot Testbot --bot-id=00000000-0000-4000-8000-000000000001' --name orca-goals --bot 00000000-0000-4000-8000-000000000001$/)
  else assert.match(cmds[7], /^orca bot tools add .*mcp\.mjs.* --bot Testbot --bot-id=00000000-0000-4000-8000-000000000001' --name orca-goals --bot 00000000-0000-4000-8000-000000000001$/)
})

test('enroll builds the layout, runtime, templates and proposals without touching R2 files (F1)', async () => {
  const { home, bot } = fakeWorld()
  const before = fingerprint(home)
  const orca = fakeOrca()
  await enroll(bot, orca)
  for (const d of ['dreams/alignment', 'goals', 'cron.d', 'proposals/soul', 'mind/bin/precheck.mjs', 'mind/bin/mcp.mjs', 'mind/lib/tools/dream.mjs', 'mind/lib/tools/goals.mjs', 'mind/lib/tools/study.mjs', 'mind/templates/GOAL.md', 'mind/jobs/dream.md', 'mind/jobs/study.md', 'mind/jobs/goal-checkin.md', 'mind/state', 'USER.md']) {
    assert.ok(existsSync(join(home, d)), d)
  }
  const stamp = readFileSync(join(home, 'mind/VERSION'), 'utf8').trim()
  assert.equal(stamp, runtimeStamp(pluginRoot))
  assert.match(stamp, new RegExp(`^${JSON.parse(readFileSync(join(pluginRoot, 'orca-plugin.json'))).version.replace(/\./g, '\\.')}\\+[0-9a-f]{64}$`))
  assert.match(readFileSync(join(home, 'mind/jobs/dream.md'), 'utf8'), /You are Testbot/)
  assert.match(readFileSync(join(home, 'proposals/soul/2026-11-30-enroll-soul-line.md'), 'utf8'), new RegExp(SOUL_LINE.slice(0, 40).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')))
  assert.ok(existsSync(userCorePath()))
  assert.deepEqual(fingerprint(home), before)
  assert.equal(readdirSync(join(home, 'cron.d')).length, 7)
  assert.match(readFileSync(join(home, 'mind/jobs/skill-review.md'), 'utf8'), /You are Testbot/)
  const [a, b] = orca.state.automations
  assert.equal(a.precheck, `/usr/local/bin/node ${join(home, 'mind/bin/precheck.mjs')} --bot Testbot --bot-id=00000000-0000-4000-8000-000000000001 --job dream`)
  assert.equal(b.precheck, `/usr/local/bin/node ${join(home, 'mind/bin/precheck.mjs')} --bot Testbot --bot-id=00000000-0000-4000-8000-000000000001 --job study`)
  assert.deepEqual([b.name, b.model, b.effort, b.bot.runsIn, b.bot.resultsTo], ['orca-goals: study', 'claude-opus-5-5', 'high', 'new', 'none'])
})

test('enroll twice creates one automation per job and one MCP entry', async () => {
  const { bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  const p2 = await enroll(bot, orca)
  assert.deepEqual(orca.state.automations.map((a) => a.name), ['orca-goals: dream', 'orca-goals: study', 'orca-goals: skill-review', 'orca-goals: inbox-delivery', 'orca-goals: memory-upkeep', 'orca-goals: relationships', 'orca-goals: ideas'])
  assert.equal(orca.state.tools.own.length, 1)
  assert.deepEqual(outsideCommands(p2), [])
})

test('reconcile restores other jobs and prechecks while honoring deleted upkeep', async () => {
  const { bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  orca.state.automations[0].precheck = 'true'
  let p = await enroll(bot, orca)
  assert.equal(p.steps.find((s) => s.kind === 'edit-automation').args[3], '--precheck')
  orca.state.automations.length = 0
  p = await enroll(bot, orca)
  assert.equal(p.steps.filter((s) => s.kind === 'create-automation').length, 4)
  assert.equal(orca.state.automations.length, 4)
})

test('existing USER.md, USER-CORE.md and an applied SOUL line are kept', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  const user = readFileSync(join(home, 'USER.md'), 'utf8')
  const p = await enroll(bot, orca)
  assert.equal(readFileSync(join(home, 'USER.md'), 'utf8'), user)
  assert.ok(!p.steps.some((s) => ['user-md', 'user-core', 'soul-proposal', 'runtime'].includes(s.kind)))
})

function pluginCopy() {
  const root = testTempDir('orca-goals-plugin-')
  for (const f of ['orca-plugin.json', 'bin', 'lib', 'templates']) cpSync(join(pluginRoot, f), join(root, f), { recursive: true })
  return root
}

test('reconcile refreshes the runtime when a copied file changes but the version does not', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  const root = pluginCopy()
  const run = async () => {
    const p = await plan({ bot, orca, pluginRoot: root, nodePath: '/usr/local/bin/node' })
    await apply(p, { orca, pluginRoot: root, now: new Date('2026-11-30T09:00:00') })
    return p
  }
  await run()
  assert.ok(!(await run()).steps.some((s) => s.kind === 'runtime'), 'unchanged runtime plans no runtime step')
  appendFileSync(join(root, 'lib/approval.mjs'), '\n// review fix\n')
  const p = await run()
  assert.ok(p.steps.some((s) => s.kind === 'runtime'), 'changed file plans a runtime step')
  assert.equal(readFileSync(join(home, 'mind/lib/approval.mjs'), 'utf8'), readFileSync(join(root, 'lib/approval.mjs'), 'utf8'))
  assert.equal(readFileSync(join(home, 'mind/VERSION'), 'utf8').trim(), runtimeStamp(root))
  assert.ok(!(await run()).steps.some((s) => s.kind === 'runtime'))
  appendFileSync(join(root, 'templates/GOAL.md'), '\n')
  assert.ok((await run()).steps.some((s) => s.kind === 'runtime'), 'GOAL template change plans a runtime step')
})

test('a home stamped with the bare version (pre-0.3.1) gets a runtime step', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  writeFileSync(join(home, 'mind/VERSION'), JSON.parse(readFileSync(join(pluginRoot, 'orca-plugin.json'))).version + '\n')
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  assert.ok(p.steps.some((s) => s.kind === 'runtime'))
})

test('pause disables and resume enables, never deletes (KTD11)', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  assert.deepEqual(await setPaused({ bot, orca, paused: true }), ['auto-1', 'auto-2', 'auto-3', 'auto-4', 'auto-5', 'auto-6', 'auto-7'])
  assert.deepEqual(orca.state.automations.map((a) => a.enabled), [false, false, false, false, false, false, false])
  assert.equal(readState(home).paused, true)
  await setPaused({ bot, orca, paused: false })
  assert.deepEqual(orca.state.automations.map((a) => a.enabled), [true, true, true, true, true, true, true])
  assert.equal(orca.state.automations.length, 7)
})

test('run now writes the digest first, then runs the automation', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca({ chats: [] })
  await enroll(bot, orca)
  await runNow({ bot, job: 'dream', orca })
  assert.deepEqual(orca.calls.at(-1).slice(0, 2), ['automations', 'run'])
  assert.equal(readdirSync(join(home, 'mind/digest')).length, 1)
})

test('custom model, effort and time flow into the automation (R21)', async () => {
  const { bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca, { settings: { model: 'haiku', effort: 'low', dreamTime: '05:30', studyTime: '05:45', skillReviewDay: 'WE', skillReviewTime: '06:15' } })
  const [d, st, r] = orca.state.automations
  assert.deepEqual([d.model, d.effort, d.rrule], ['haiku', 'low', 'FREQ=DAILY;BYHOUR=5;BYMINUTE=30'])
  assert.deepEqual([st.name, st.model, st.effort, st.rrule], ['orca-goals: study', 'haiku', 'low', 'FREQ=DAILY;BYHOUR=5;BYMINUTE=45'])
  assert.deepEqual([r.name, r.model, r.effort, r.rrule], ['orca-goals: skill-review', 'haiku', 'low', 'FREQ=WEEKLY;BYDAY=WE;BYHOUR=6;BYMINUTE=15'])
})

test('stableNode prefers a fixed path over the versioned one', async () => {
  const { stableNode } = await import('../lib/enroll.mjs')
  // An explicit Node path wins; a missing one is refused.
  assert.equal(stableNode(process.execPath), process.execPath)
  assert.throws(() => stableNode('/nonexistent/node'), /Node path/)
  // Fixed install paths come before the running (possibly versioned) node.
  const exists = (p) => p === '/usr/local/bin/node' || p === '/opt/x/Cellar/node/26/bin/node'
  assert.equal(stableNode('', { platform: 'darwin', exists, execPath: '/opt/x/Cellar/node/26/bin/node', env: {} }), '/usr/local/bin/node')
  assert.equal(stableNode('', { platform: 'darwin', exists: (p) => p === '/opt/x/Cellar/node/26/bin/node', execPath: '/opt/x/Cellar/node/26/bin/node', env: {} }), '/opt/x/Cellar/node/26/bin/node')
})

test('applying a stale enrollment plan does not duplicate named bot jobs or print applied commands', async () => {
  const w = fakeWorld()
  const orca = fakeOrca()
  const p = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
  assert.equal(outsideCommands(p).length, 8)
  const stale = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
  await apply(p, { orca, pluginRoot, env: w.env })
  assert.deepEqual(outsideCommands(p), [])
  await apply(stale, { orca, pluginRoot, env: w.env })
  assert.deepEqual(outsideCommands(stale), [])
  await apply(p, { orca, pluginRoot, env: w.env })
  assert.equal(orca.state.automations.length, 7)
  assert.equal(orca.state.automations.filter(a => a.name === 'orca-goals: inbox-delivery').length, 1)
})

test('stale create plans reconcile job drift and stale removals are idempotent', async () => {
  const w = fakeWorld(); const orca = fakeOrca()
  const p = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
  const stale = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
  await apply(p, { orca, pluginRoot, env: w.env })
  const dream = orca.state.automations.find(a => a.name === 'orca-goals: dream')
  dream.prompt = 'Stale prompt'
  await apply(stale, { orca, pluginRoot, env: w.env })
  assert.notEqual(dream.prompt, 'Stale prompt')
  assert.ok(readState(w.home, w.env).jobSettings.dream)
  await apply({ ...p, steps: [{ kind: 'remove-automation', args: ['automations', 'remove', 'already-gone'] }] }, { orca, pluginRoot, env: w.env })
  assert.ok(!orca.calls.some(a => a[1] === 'remove' && a[2] === 'already-gone'))
})

test('a stale create reconciles changed launch requests and replaces a foreign item binding', async () => {
  const w = fakeWorld(); const orca = fakeOrca()
  const initial = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
  await apply(initial, { orca, pluginRoot, env: w.env })
  // Another writer creates the job while this differently configured create
  // plan is pending. Apply only that step, with no final request-record step.
  const empty = fakeOrca()
  const desired = await plan({ ...w, orca: empty, pluginRoot, nodePath: process.execPath, settings: { dreamModel: 'synthetic-model', dreamEffort: 'low' } })
  const step = desired.steps.find(s => s.kind === 'create-automation' && s.job === 'dream')
  step.args.push('--item', '42')
  const previous = orca.state.automations.find(a => a.name === 'orca-goals: dream')
  previous.item = 41
  const oldId = previous.id
  await apply({ ...desired, steps: [step] }, { orca, pluginRoot, env: w.env })
  const current = orca.state.automations.find(a => a.name === previous.name)
  assert.notEqual(current.id, oldId); assert.equal(current.item, 42)
  assert.equal(current.model, 'synthetic-model'); assert.equal(current.effort, 'low')
  assert.deepEqual(readState(w.home, w.env).jobLaunchRequests.dream, { ...step.spec, explicitLaunch: step.explicitLaunch })
  assert.ok(orca.calls.some(a => a[1] === 'remove' && a[2] === oldId))
})

test('an uncertain create is retried through reconcile rather than a duplicate manual command', async () => {
  const w = fakeWorld(); const orca = fakeOrca()
  const p = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
  p.steps = p.steps.filter(s => s.kind === 'create-automation' && s.job === 'dream')
  const call = orca.call
  const list = orca.listAutomations
  let unreadable = false
  orca.call = async args => {
    const result = await call(args)
    if (args[0] === 'automations' && args[1] === 'create') unreadable = true
    return result
  }
  orca.listAutomations = async () => {
    if (unreadable) throw new Error('synthetic verification outage')
    return list()
  }
  await assert.rejects(apply(p, { orca, pluginRoot, env: w.env }), /Run Enroll or reconcile bots again/)
  assert.deepEqual(outsideCommands(p), [])
  assert.equal(readState(w.home, w.env).jobSettings?.dream, undefined)
  unreadable = false
  await apply(p, { orca, pluginRoot, env: w.env })
  assert.equal(orca.state.automations.length, 1)
})

test('stale creates save reconciled owner pins, separately from the requested launch', async () => {
  for (const drift of [false, true]) {
    const w = fakeWorld(); const orca = fakeOrca()
    const initial = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
    const stale = await plan({ ...w, orca, pluginRoot, nodePath: process.execPath })
    await apply(initial, { orca, pluginRoot, env: w.env })
    const live = orca.state.automations.find(a => a.name === 'orca-goals: dream')
    live.model = 'synthetic-owner-pin'; live.effort = 'low'
    if (drift) live.prompt = 'Outdated prompt'
    const step = stale.steps.find(s => s.kind === 'create-automation' && s.job === 'dream')
    await apply({ ...stale, steps: [step] }, { orca, pluginRoot, env: w.env })
    const state = readState(w.home, w.env)
    assert.equal(state.jobSettings.dream.model, live.model)
    assert.equal(state.jobSettings.dream.effort, live.effort)
    assert.deepEqual(state.jobLaunchRequests.dream, { ...step.spec, explicitLaunch: step.explicitLaunch })
    assert.notEqual(state.jobSettings.dream.model, step.spec.model)
    if (drift) assert.notEqual(live.prompt, 'Outdated prompt')
  }
})

test('enroll --apply prints applied steps without outside commands to run again', { skip: process.platform === 'win32' ? 'POSIX synthetic CLI' : false }, async () => {
  const { chmodSync } = await import('node:fs')
  const { spawnSync } = await import('node:child_process')
  const w = fakeWorld()
  const fake = join(w.root, 'fake-orca')
  writeFileSync(fake, syntheticAutomationCli())
  chmodSync(fake, 0o755)
  const settingsFile = join(w.root, 'settings.json')
  writeFileSync(settingsFile, '{}')
  const script = fileURLToPath(new URL('../scripts/enroll.mjs', import.meta.url))
  const r = spawnSync(process.execPath, [script, '--settings', settingsFile, '--bot', w.bot, '--node', process.execPath, '--apply'], { env: { ...process.env, ...w.env, ORCA_GOALS_ORCA_BIN: fake }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /applied:.*create-automation/)
  assert.doesNotMatch(r.stdout, /Outside commands:|orca automations create/)
  assert.ok(existsSync(join(w.home, 'mind/GOAL-CAPTURE.md')))
})

test('a partially failed enroll --apply prints remaining commands without repeating completed ones', { skip: process.platform === 'win32' ? 'POSIX synthetic CLI' : false }, async () => {
  const { chmodSync } = await import('node:fs')
  const { spawnSync } = await import('node:child_process')
  const w = fakeWorld()
  const fake = join(w.root, 'fake-orca')
  writeFileSync(fake, syntheticAutomationCli(true))
  chmodSync(fake, 0o755)
  const settingsFile = join(w.root, 'settings.json')
  writeFileSync(settingsFile, '{}')
  const script = fileURLToPath(new URL('../scripts/enroll.mjs', import.meta.url))
  const r = spawnSync(process.execPath, [script, '--settings', settingsFile, '--bot', w.bot, '--node', process.execPath, '--apply'], { env: { ...process.env, ...w.env, ORCA_GOALS_ORCA_BIN: fake }, encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /synthetic study failure/)
  // Creation failures are retried by reconciliation, never a raw create.
  assert.doesNotMatch(r.stdout, /Outside commands:/)
  assert.match(r.stderr, /Run Enroll or reconcile bots again/)
})

test('inbox delivery asks Orca for a trigger it accepts: one RRULE time for limit 1, cron for limit 2', () => {
  const { home, bot } = fakeWorld()
  const trigger = settings => jobSpec('inbox-delivery', { bot, home, nodePath: '/usr/local/bin/node', settings }).rrule
  assert.equal(trigger({ ordinaryDeliveryLimit: 1 }), 'FREQ=DAILY;BYHOUR=8;BYMINUTE=5')
  assert.equal(trigger({ ordinaryDeliveryLimit: 2 }), '5 8,16 * * *')
  // A list trigger an earlier version recorded is never requested again.
  assert.equal(trigger({ ordinaryDeliveryLimit: 2, ordinaryDeliveryTrigger: 'FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5' }), '5 8,16 * * *')
  // The recorded cadence wins over the allowance: both times stay.
  assert.equal(trigger({ ordinaryDeliveryLimit: 1, ordinaryDeliveryTrigger: 'FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5' }), '5 8,16 * * *')
  assert.equal(trigger({ ordinaryDeliveryLimit: 2, ordinaryDeliveryTrigger: 'FREQ=HOURLY;BYMINUTE=37' }), 'FREQ=HOURLY;BYMINUTE=37')
  // Every job the plugin installs, on every schedule setting, passes Orca's check.
  for (const settings of [{}, { ordinaryDeliveryLimit: 1 }, { ordinaryDeliveryLimit: 2 }, { skillReviewDay: 'DAILY' }, { skillReviewDay: 'WE', skillReviewTime: '06:15' }]) {
    for (const job of [...SYSTEM_JOBS, 'memory-upkeep', 'relationships', 'ideas']) {
      const t = jobSpec(job, { bot, home, nodePath: '/usr/local/bin/node', settings }).rrule
      assert.equal(orcaTriggerError(t), null, `${job}: ${t}`)
    }
  }
  assert.match(orcaTriggerError('FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5'), /Invalid automation trigger/)
})

test('a new bot enrolls fully against an Orca that rejects BYHOUR lists, and the next reconcile is quiet', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  assert.equal(readState(home).deliveryPolicy.limit, 2)
  const delivery = orca.state.automations.find(a => a.name === 'orca-goals: inbox-delivery')
  assert.equal(delivery.rrule, '5 8,16 * * *')
  assert.equal(readState(home).deliveryPolicy.trigger, '5 8,16 * * *')
  assert.equal(orca.state.automations.length, 7)
  assert.ok(orca.state.tools.own.some(t => t.name === 'orca-goals'))
  const again = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  assert.deepEqual(outsideCommands(again), [])
})

test('reconcile keeps an installed delivery trigger, including the list form an older Orca accepted', async () => {
  for (const installed of ['FREQ=DAILY;BYHOUR=8;BYMINUTE=5', 'FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5', '5 8,16 * * *']) {
    const { home, bot } = fakeWorld()
    const orca = fakeOrca()
    await enroll(bot, orca)
    orca.state.automations.find(a => a.name === 'orca-goals: inbox-delivery').rrule = installed
    await enroll(bot, orca)
    const calls = orca.calls.length
    const p = await enroll(bot, orca)
    assert.ok(!p.steps.some(s => s.job === 'inbox-delivery' && s.args), installed)
    assert.equal(orca.calls.length, calls)
    assert.equal(orca.state.automations.find(a => a.name === 'orca-goals: inbox-delivery').rrule, installed)
    assert.equal(readState(home).deliveryPolicy.trigger, installed)
  }
})

test('a failed step mid-apply still runs the independent steps, names what failed, and a rerun finishes the setup', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  orca.state.failOn = args => args[1] === 'create' && args.includes('orca-goals: inbox-delivery')
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  const err = await apply(p, { orca, pluginRoot, now: new Date('2026-11-30T09:00:00') }).then(() => null, e => e)
  assert.ok(err, 'apply reports the failure')
  assert.match(err.message, /1 enroll step failed: create-automation inbox-delivery: fake orca: failed automations create/)
  assert.match(err.message, /Run Enroll or reconcile bots again to finish the setup/)
  assert.deepEqual(err.failed.map(f => f.step.job), ['inbox-delivery'])
  assert.deepEqual(err.notRun, [])
  assert.equal(readState(home).jobLaunchRequests['inbox-delivery'], undefined)
  assert.ok(readState(home).jobLaunchRequests.dream)
  assert.deepEqual(orca.state.automations.map(a => a.name).sort(), ['orca-goals: dream', 'orca-goals: ideas', 'orca-goals: memory-upkeep', 'orca-goals: relationships', 'orca-goals: skill-review', 'orca-goals: study'])
  assert.ok(orca.state.tools.own.some(t => t.name === 'orca-goals'))
  assert.equal(readState(home).deliveryPolicy.trigger, undefined)
  assert.deepEqual(outsideCommands(p), [])

  orca.state.failOn = null
  const rerun = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  assert.deepEqual(rerun.steps.filter(s => s.args).map(s => [s.kind, s.job]), [['create-automation', 'inbox-delivery']])
  await apply(rerun, { orca, pluginRoot })
  assert.equal(orca.state.automations.find(a => a.name === 'orca-goals: inbox-delivery').rrule, '5 8,16 * * *')
  assert.deepEqual(outsideCommands(await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })), [])
})

test('a failed file step stops the apply and lists the steps that did not run', async () => {
  const { bot } = fakeWorld()
  const orca = fakeOrca()
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  const template = p.steps.findIndex(s => s.kind === 'job-template')
  p.steps[template] = { kind: 'job-template', job: 'missing-template' }
  const err = await apply(p, { orca, pluginRoot }).then(() => null, e => e)
  assert.match(err.message, /job-template missing-template: ENOENT/)
  assert.ok(err.notRun.some(s => s.kind === 'create-automation'))
  assert.equal(orca.state.automations.length, 0)
})

test('a rejected skill-review time edit is not recorded, so the rerun retries it', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  const skill = orca.state.automations.find(a => a.name === 'orca-goals: skill-review')
  const settings = { skillReviewTime: '06:15', skillReviewDay: 'DAILY' }
  orca.state.failOn = args => args[1] === 'edit' && args[2] === skill.id
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings })
  assert.ok(p.steps.some(s => s.kind === 'record-skill-schedule'))
  const err = await apply(p, { orca, pluginRoot }).then(() => null, e => e)
  assert.match(err.message, /edit-automation skill-review: fake orca: failed/)
  assert.ok(err.notRun.some(s => s.kind === 'record-skill-schedule'))
  assert.notEqual(readState(home).jobSettings['skill-review'].requestedSchedule, 'FREQ=DAILY;BYHOUR=6;BYMINUTE=15')
  orca.state.failOn = null
  await apply(await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings }), { orca, pluginRoot })
  assert.equal(orca.state.automations.find(a => a.id === skill.id).rrule, 'FREQ=DAILY;BYHOUR=6;BYMINUTE=15')
  assert.equal(readState(home).jobSettings['skill-review'].requestedSchedule, 'FREQ=DAILY;BYHOUR=6;BYMINUTE=15')
})

test('a failed effort clear skips the model edit for that job only, and the rerun clears it', async () => {
  const { home, bot } = fakeWorld()
  writeFileSync(join(home, 'bot.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', name: bot, agent: 'copilot' }))
  const orca = fakeOrca({ tools: { agent: 'copilot', own: [] } })
  const run = async (agentModels) => apply(await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { agentModels } }), { orca, pluginRoot })
  await run('copilot=gpt-6.1-sol:high')
  const dream = orca.state.automations.find(a => a.name === 'orca-goals: dream')
  const study = orca.state.automations.find(a => a.name === 'orca-goals: study')
  orca.state.failOn = args => args[1] === 'edit' && args[2] === dream.id && args.includes('--agent')
  const err = await run('copilot=gpt-6.1-sol').then(() => null, e => e)
  assert.match(err.message, /1 enroll step failed: edit-automation dream/)
  assert.ok(!orca.calls.some(c => c[1] === 'edit' && c[2] === dream.id && c.includes('--model')))
  assert.ok(err.notRun.some(s => s.id === dream.id && s.args.includes('--model')))
  assert.equal(orca.state.automations.find(a => a.id === dream.id).effort, 'high')
  assert.equal(readState(home).jobSettings.dream.effort, 'high')
  assert.deepEqual([orca.state.automations.find(a => a.id === study.id).effort, readState(home).jobSettings.study.effort], [null, null])
  // Only the job that took its launch records the new request.
  assert.deepEqual([readState(home).jobLaunchRequests.dream.effort, readState(home).jobLaunchRequests.study.effort], ['high', null])
  // The owner then sets study's model directly in Orca; the rerun keeps it.
  orca.state.automations.find(a => a.id === study.id).model = 'gpt-6.2-astra'
  orca.state.failOn = null
  const before = orca.calls.length
  await run('copilot=gpt-6.1-sol')
  assert.deepEqual([orca.state.automations.find(a => a.id === dream.id).model, orca.state.automations.find(a => a.id === dream.id).effort], ['gpt-6.1-sol', null])
  assert.equal(orca.state.automations.find(a => a.id === study.id).model, 'gpt-6.2-astra')
  assert.ok(!orca.calls.slice(before).some(c => c[1] === 'edit' && c[2] === study.id))
  assert.deepEqual((await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { agentModels: 'copilot=gpt-6.1-sol' } })).steps.filter(s => s.args), [])
})

test('a state write that fails after Orca created a job stops the apply', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  const call = orca.call
  orca.call = async args => {
    const result = await call(args)
    // Break the state after Orca took the dream job, so the step's own write fails.
    if (args[1] === 'create' && args.includes('orca-goals: dream')) updateState(home, s => ({ ...s, version: 99 }))
    return result
  }
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  const err = await apply(p, { orca, pluginRoot }).then(() => null, e => e)
  assert.match(err.message, /1 enroll step failed: create-automation dream: unsupported orca-goals state schema 99/)
  assert.deepEqual(orca.state.automations.map(a => a.name), ['orca-goals: dream'])
  assert.ok(!orca.state.tools.own.length)
  assert.ok(err.notRun.some(s => s.kind === 'add-mcp'))
})

test('a missing delivery job recorded with the legacy twice-daily RRULE comes back twice daily, whatever the allowance', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  updateState(home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, limit: 1, trigger: 'FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5' } }))
  orca.state.automations = orca.state.automations.filter(a => a.name !== 'orca-goals: inbox-delivery')
  await enroll(bot, orca)
  assert.equal(orca.state.automations.find(a => a.name === 'orca-goals: inbox-delivery').rrule, '5 8,16 * * *')
  assert.equal(readState(home).deliveryPolicy.trigger, '5 8,16 * * *')
})

test('a failed removal does not block removing another automation with the same name', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  const first = orca.state.automations.find(a => a.name === 'orca-goals: memory-upkeep')
  orca.state.automations.push({ ...structuredClone(first), id: 'auto-duplicate' })
  updateState(home, s => ({ ...s, memoryUpkeep: { ...s.memoryUpkeep, enabled: false } }))
  orca.state.failOn = args => args[1] === 'remove' && args[2] === first.id
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  assert.deepEqual(p.steps.filter(s => s.kind === 'remove-automation').map(s => s.id), [first.id, 'auto-duplicate'])
  const err = await apply(p, { orca, pluginRoot }).then(() => null, e => e)
  assert.match(err.message, /1 enroll step failed: remove-automation/)
  assert.deepEqual(orca.state.automations.filter(a => a.name === 'orca-goals: memory-upkeep').map(a => a.id), [first.id])
  orca.state.failOn = null
  await enroll(bot, orca)
  assert.equal(orca.state.automations.filter(a => a.name === 'orca-goals: memory-upkeep').length, 0)
})

test('duplicates found during apply block only that automation', async () => {
  const { bot } = fakeWorld()
  const orca = fakeOrca()
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  // Two study jobs appear between the plan and the apply.
  const twin = { name: 'orca-goals: study', bot: { botId: '00000000-0000-4000-8000-000000000001' }, rrule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=30', enabled: true }
  orca.state.automations.push({ ...twin, id: 'auto-twin-1' }, { ...twin, id: 'auto-twin-2' })
  const err = await apply(p, { orca, pluginRoot }).then(() => null, e => e)
  assert.match(err.message, /1 enroll step failed: create-automation study: duplicate automations need reconciliation/)
  // Study's schedule is not recorded, since Orca never took it.
  assert.deepEqual(err.notRun, [{ kind: 'record-schedule', job: 'study', requestedSchedule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=30' }])
  assert.ok(orca.state.automations.some(a => a.name === 'orca-goals: dream'))
  assert.ok(orca.state.automations.some(a => a.name === 'orca-goals: inbox-delivery'))
  assert.ok(orca.state.tools.own.some(t => t.name === 'orca-goals'))
})

test('a failed MCP removal keeps the old registration, and the rerun replaces it', async () => {
  const { bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  const mine = orca.state.tools.own.find(t => t.name === 'orca-goals')
  mine.detail = '/old/node /old/mcp.mjs'
  orca.state.failOn = args => args[0] === 'bot' && args[2] === 'rm'
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  assert.deepEqual(p.steps.filter(s => s.kind.endsWith('-mcp')).map(s => s.kind), ['remove-mcp', 'add-mcp'])
  const err = await apply(p, { orca, pluginRoot }).then(() => null, e => e)
  assert.match(err.message, /1 enroll step failed: remove-mcp/)
  assert.ok(err.notRun.some(s => s.kind === 'add-mcp'))
  assert.ok(!orca.calls.slice(orca.calls.findLastIndex(c => c[2] === 'rm')).some(c => c[0] === 'bot' && c[2] === 'add'))
  assert.deepEqual(orca.state.tools.own.filter(t => t.name === 'orca-goals').map(t => t.detail), ['/old/node /old/mcp.mjs'])
  orca.state.failOn = null
  await enroll(bot, orca)
  const now = orca.state.tools.own.filter(t => t.name === 'orca-goals')
  assert.equal(now.length, 1)
  assert.ok(now[0].detail.includes(join('mind', 'bin', 'mcp.mjs')))
})

test('retrying the same plan after a failed create refreshes the mirrors and launch requests', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  orca.state.failOn = args => args[1] === 'create' && args.includes('orca-goals: inbox-delivery')
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  await assert.rejects(apply(p, { orca, pluginRoot }), /create-automation inbox-delivery/)
  assert.equal(readState(home).jobLaunchRequests['inbox-delivery'], undefined)
  orca.state.failOn = null
  const done = await apply(p, { orca, pluginRoot })
  assert.ok(done.includes('create-automation') && done.includes('mirrors') && done.includes('record-launch-requests'))
  assert.ok(readState(home).jobLaunchRequests['inbox-delivery'])
  assert.deepEqual((await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })).steps, [])
})

test('independent create and check-in edit failures retain requests while successful jobs advance', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca()
  for (const [slug, item] of [['alpha', 11], ['beta', 12]]) {
    cpSync(join(pluginRoot, 'templates/GOAL.md'), join(home, 'goals', slug, 'GOAL.md'), { recursive: true })
    updateState(home, s => ({ ...s, goals: { ...s.goals, [slug]: { status: 'active', item, checkin: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0' } } }))
  }
  const run = async agentModels => apply(await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { agentModels } }), { orca, pluginRoot })
  await run('claude=sonnet:low')
  const alpha = orca.state.automations.find(a => a.name === 'orca-goals: goal-checkin alpha')
  assert.ok(alpha && orca.state.automations.some(a => a.name === 'orca-goals: goal-checkin beta'))
  const before = readState(home).jobLaunchRequests
  // An unrelated create and edit fail in the same apply. Neither failed job
  // may inherit the successful jobs' new launch request.
  orca.state.automations = orca.state.automations.filter(a => a.name !== 'orca-goals: inbox-delivery')
  orca.state.failOn = args => args[1] === 'edit' && args[2] === alpha.id || args[1] === 'create' && args.includes('orca-goals: inbox-delivery')
  const err = await run('claude=haiku:low').then(() => null, e => e)
  assert.ok(err)
  assert.deepEqual(err.failed.map(f => f.step.job).sort(), ['goal-checkin', 'inbox-delivery'])
  const requests = readState(home).jobLaunchRequests
  assert.equal(requests['goal-checkin'].model, 'haiku')
  assert.equal(requests['goal-checkin beta'].model, 'haiku')
  assert.deepEqual(requests['goal-checkin alpha'], before['goal-checkin alpha'] ?? before['goal-checkin'])
  assert.equal(requests['goal-checkin alpha'].model, 'sonnet')
  assert.deepEqual(requests['inbox-delivery'], before['inbox-delivery'])
  assert.equal(requests.dream.model, 'haiku')
  orca.state.failOn = null
  await run('claude=haiku:low')
  assert.equal(orca.state.automations.find(a => a.id === alpha.id).model, 'haiku')
  assert.equal(readState(home).jobLaunchRequests['inbox-delivery'].model, 'haiku')
  assert.deepEqual((await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { agentModels: 'claude=haiku:low' } })).steps, [])
})

for (const [reason, change] of [
  ['pause', { status: 'paused' }],
  ['close', { status: 'closed' }],
  ['deadline removal', { followUpAt: null }],
  ['deadline change', { followUpAt: '2026-12-03T12:00:00Z' }],
  ['watch removal', { github: null }],
  ['watch change', { github: 'example/project#2' }],
]) test(`a goal ${reason} during wake creation leaves no stale automation`, async () => {
  const w = fakeWorld()
  const orca = fakeOrca()
  const now = new Date('2026-12-01T12:00:00Z')
  const goal = { status: 'active', checkin: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', followUpAt: '2026-12-02T12:00:00Z' }
  if ('github' in change) {
    delete goal.followUpAt
    goal.github = 'example/project#1'
  }
  cpSync(join(pluginRoot, 'templates/GOAL.md'), join(w.home, 'goals/example/GOAL.md'), { recursive: true })
  updateState(w.home, s => ({ ...s, goals: { example: goal } }), w.env)
  orca.commandSchema = async () => ({ commands: [{ command: 'automations create', usage: '--once --by' }] })
  const options = { ...w, orca, pluginRoot, now, nodePath: process.execPath }
  const call = orca.call
  orca.call = async args => {
    if (args[1] === 'trigger-options') return { connected: ['github'], events: { github: ['review', 'pr_pushed', 'pr_merged'] } }
    if (args[1] === 'create' && args.includes(step.name)) {
      updateState(w.home, s => ({ ...s, goals: { example: { ...goal, ...change } } }), w.env)
      orca.state.automations.push({ id: 'foreign', name: step.name, bot: { botId: 'another' } })
    }
    return call(args)
  }
  const preview = await plan(options)
  const step = preview.steps.find(s => s.kind === 'create-wake')
  await apply({ ...preview, steps: [step] }, options)
  assert.deepEqual(orca.state.automations.map(a => a.id), ['foreign'])
  if (change.github || change.followUpAt) assert.equal(step.kind, 'wake-warning')
})
