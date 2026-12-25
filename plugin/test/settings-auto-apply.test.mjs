// Saving a setting is enough: the worker applies Bots and Knowledge bots on
// its own, never acts on a malformed value and never runs two reconciles at
// once. Everything here is synthetic.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import activate, { deactivate } from '../worker.mjs'
import { applyUnenroll, planUnenroll } from '../lib/enroll.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { botHome } from '../lib/paths.mjs'
import { OTHER_ID, fakeHost, fakeOrca, fakeWorld, linkHome } from './helpers.mjs'

const flagFile = (home) => join(home, 'mind', 'knowledge.json')
const enrolled = (home) => existsSync(join(home, 'mind', 'VERSION'))

test('linked homes use Windows junctions and POSIX directory symlinks', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    let args
    linkHome('target', 'link', { platform, symlink: (...values) => { args = values } })
    assert.deepEqual(args, ['target', 'link', platform === 'win32' ? 'junction' : 'dir'])
  }
})

// A host with Orca's settings change event, a CLI that records how many
// calls are in flight at once and in what order, a count of finished
// reconciles, and a clock the backoff test can move.
function world(settings, cliOptions) {
  const w = fakeWorld()
  const h = fakeHost(settings)
  let listener = null
  h.host.settings = { onDidChange: (fn) => { listener = fn; return { dispose() { listener = null } } } }
  const cli = fakeOrca(cliOptions)
  let active = 0
  let reconciles = 0
  const track = { maxActive: 0 }
  const events = []
  let onList = null
  let upkept
  const upkeep = new Promise((resolve) => { upkept = resolve })
  h.host.log = (line) => {
    if (String(line).startsWith('reconcile: ')) { reconciles++; events.push('reconcile-end') }
    if (String(line).startsWith('activation: bots refreshed')) upkept()
  }
  const editAutomation = cli.editAutomation
  cli.editAutomation = async (...args) => { events.push('edit'); return editAutomation.apply(cli, args) }
  const listAutomations = cli.listAutomations
  cli.listAutomations = async (...args) => {
    events.push('list')
    onList?.()
    active++
    track.maxActive = Math.max(track.maxActive, active)
    try {
      await new Promise((r) => setTimeout(r, 20))
      return await listAutomations.apply(cli, args)
    } finally { active-- }
  }
  const results = []
  let wake = null
  let clock = 0
  const start = (extra = {}) => activate(h.host, {
    cli,
    env: w.env,
    autoApplyDelayMs: 10,
    autoApplyEveryMs: 3600000,
    onAutoApply: (r) => { results.push(r); wake?.() },
    now: () => Date.now() + clock,
    ...extra,
  })
  const nextAuto = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no automatic apply ran')), 5000)
    wake = () => { clearTimeout(t); wake = null; resolve(results.at(-1)) }
  })
  const listed = () => new Promise((resolve) => { onList = () => { onList = null; resolve() } })
  return {
    ...w, ...h, cli, track, events, results, start, nextAuto, listed,
    // Activation upkeep finished (it posts mind.changed when it does).
    upkept: () => upkeep.then(() => new Promise((resolve) => setImmediate(resolve))),
    advance: (ms) => { clock += ms },
    change: () => listener?.(),
    get reconciles() { return reconciles },
  }
}

test('saving Bots enrolls the bot and saving Knowledge bots writes its flag, with no other step', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.ok, true)
  assert.ok(enrolled(w.home))
  assert.match(r.plain.join('\n'), /Testbot: enrolled/)

  settings.knowledgeBots = w.bot
  w.change()
  r = await w.nextAuto()
  assert.equal(JSON.parse(readFileSync(flagFile(w.home), 'utf8')).enabled, true)
  assert.match(r.plain.join('\n'), /Knowledge turned on/)

  // Nothing changed since: the timer check reads state and skips the bot.
  const before = w.reconciles
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.equal(w.reconciles, before)
  const view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].knowledge, 'on')
  assert.equal(view.bots[0].settingsPending, false)
})

test('a malformed Knowledge bots value writes nothing and calls nothing', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  settings.knowledgeBots = 42
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.ok, false)
  assert.match(r.error, /nothing changed/)
  assert.equal(w.reconciles, 0)
  assert.ok(!enrolled(w.home))
  assert.ok(!existsSync(flagFile(w.home)))
  const view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.match(view.settingsError, /settings/i)
  const manual = await w.requests['mind.apply']()
  assert.equal(manual.ok, false)
  assert.match(manual.summary, /nothing changed/)
  assert.ok(!existsSync(flagFile(w.home)))
})

test('bursts of changes and Apply settings never run two reconciles at once', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  settings.knowledgeBots = w.bot
  for (let i = 0; i < 5; i++) w.change()
  const auto = w.nextAuto()
  const manual = w.requests['mind.apply']()
  const [a, m] = await Promise.all([auto, manual])
  assert.equal(w.track.maxActive, 1)
  assert.equal(m.ok, true)
  // The debounced burst ran at most one automatic reconcile, and the manual
  // apply ran its own before or after it, never beside it.
  assert.ok(a.attempted <= 1)
  assert.ok(w.reconciles <= 2)
  assert.equal(JSON.parse(readFileSync(flagFile(w.home), 'utf8')).enabled, true)
})

const changedPosts = (w) => w.posts.filter((p) => p.event === 'mind.changed').length

// Orca can stop a worker part way through activation (a plugin restart
// straight after an install), and it does not start a stopped worker again
// until a command or the panel needs it. Saved settings must apply before the
// slow per-bot upkeep, so a stall there cannot keep Knowledge off.
test('activation applies saved settings before its per-bot upkeep', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  settings.bots = w.bot
  const log = w.host.log
  const upkept = new Promise((resolve) => {
    w.host.log = (line) => { log(line); if (String(line).startsWith('activation: bots refreshed')) resolve() }
  })
  w.start()
  await w.nextAuto()
  await upkept
  assert.ok(enrolled(w.home))
  deactivate()
  w.host.log = log

  settings.knowledgeBots = w.bot
  const botTools = w.cli.botTools
  let calls = 0
  w.cli.botTools = async (...args) => (++calls === 1 ? botTools.apply(w.cli, args) : new Promise(() => {}))
  w.start()
  const r = await w.nextAuto()
  assert.equal(r.ok, true)
  assert.equal(JSON.parse(readFileSync(flagFile(w.home), 'utf8')).enabled, true)
})

test('activation upkeep validates and refreshes bots added to Bots during the startup apply', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  settings.bots = w.bot
  const homeOf = (folder, card) => {
    const home = join(w.env.ORCA_GOALS_BOTS_ROOT, folder)
    mkdirSync(join(home, 'mind'), { recursive: true })
    writeFileSync(join(home, 'bot.json'), JSON.stringify(card))
    writeFileSync(join(home, 'mind', 'VERSION'), 'old\n')
    return home
  }
  const stale = homeOf('stalebot', { id: OTHER_ID, name: 'Stalebot', agent: 'claude' })
  homeOf('nameless', { name: 'Nameless', agent: 'claude' })
  const lines = []
  const log = w.host.log
  const upkept = new Promise((resolve) => {
    w.host.log = (line) => { log(line); lines.push(String(line)); if (String(line).startsWith('activation: bots refreshed')) resolve(String(line)) }
  })
  // The startup apply has read Bots by the time it lists automations.
  void w.listed().then(() => { settings.bots = `${w.bot}, Stalebot, Nameless` })
  w.start()
  const summary = await upkept
  assert.equal(readFileSync(join(stale, 'mind', 'VERSION'), 'utf8'), readFileSync(join(w.home, 'mind', 'VERSION'), 'utf8'))
  assert.ok(lines.some((l) => /^runtime Nameless: bot identity unavailable/.test(l)))
  assert.match(summary, /errors=1/)
})

test('a settings read that fails at startup keeps the startup apply pending', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  settings.bots = w.bot
  settings.knowledgeBots = w.bot
  const call = w.host.host.call
  let failing = true
  w.host.host.call = async (method, params) => {
    if (method === 'settings.get' && failing) throw new Error('host busy')
    return call(method, params)
  }
  w.start()
  const first = await w.nextAuto()
  assert.equal(first.ok, false)
  failing = false
  const r = await w.nextAuto()
  assert.equal(r.ok, true)
  assert.equal(JSON.parse(readFileSync(flagFile(w.home), 'utf8')).enabled, true)
})

// Startup with a settings reply that can fail on chosen calls, a CLI whose
// botTools can be made to hang, and a promise for the upkeep summary line.
function restart(w, settings, { failRead = () => false, hangBotToolsAfter = Infinity } = {}) {
  const call = w.host.host.call
  w.host.host.call = async (method, params) => {
    if (method === 'settings.get' && failRead()) throw new Error('host busy')
    return call(method, params)
  }
  const botTools = w.cli.botTools
  let tools = 0
  w.cli.botTools = async (...args) => (++tools > hangBotToolsAfter ? new Promise(() => {}) : botTools.apply(w.cli, args))
  const log = w.host.log
  let upkept = false
  const upkeep = new Promise((resolve) => {
    w.host.log = (line) => { log(line); if (String(line).startsWith('activation: bots refreshed')) { upkept = true; resolve() } }
  })
  return { upkeep, get upkept() { return upkept }, get botToolsCalls() { return tools } }
}
// Fails the first `times` settings reads made from code matching `where`.
function failFrom(where, times = 1) {
  let left = times
  return () => left > 0 && where.test(new Error().stack) && left-- > 0
}
async function enrolledWorld() {
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  settings.bots = w.bot
  const first = restart(w, settings)
  w.start()
  await w.nextAuto()
  await first.upkeep
  deactivate()
  return { w, settings }
}

test('activation upkeep still runs when settings recover after failed startup reads', async (t) => {
  t.after(deactivate)
  const { w, settings } = await enrolledWorld()
  // The bot is applied already, so the recovered apply has nothing to do.
  // The runtime refresh (run inside activate) and the startup apply fail.
  const r = restart(w, settings, { failRead: failFrom(/\bat (activate|reconcileAll)\b/, 2) })
  w.start()
  assert.equal((await w.nextAuto()).ok, false)
  assert.equal((await w.nextAuto()).attempted, 0)
  await r.upkeep
})

test('activation upkeep waits behind the startup apply retry', async (t) => {
  t.after(deactivate)
  const { w, settings } = await enrolledWorld()
  settings.knowledgeBots = w.bot
  // The first apply read fails; upkeep would stall on its second botTools call.
  restart(w, settings, { failRead: failFrom(/\breconcileAll\b/), hangBotToolsAfter: 1 })
  w.start()
  assert.equal((await w.nextAuto()).ok, false)
  assert.equal((await w.nextAuto()).ok, true)
  assert.equal(JSON.parse(readFileSync(flagFile(w.home), 'utf8')).enabled, true)
})

test('queued activation upkeep does not run after deactivation', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  settings.bots = w.bot
  const r = restart(w, settings)
  let calls = null
  void w.listed().then(() => { deactivate(); calls = r.botToolsCalls })
  w.start()
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(r.botToolsCalls, calls)
  assert.equal(r.upkept, false)
})

test('panel requests wait for activation upkeep after a successful startup apply', async (t) => {
  t.after(deactivate)
  const { w, settings } = await enrolledWorld()
  const r = restart(w, settings)
  let release
  const held = new Promise((resolve) => { release = resolve })
  t.after(() => release())
  const botTools = w.cli.botTools
  w.cli.botTools = async (...args) => { await held; return botTools.apply(w.cli, args) }
  w.start()
  assert.equal((await w.nextAuto()).attempted, 0)
  let answered = false
  const view = w.requests['mind.overview']({ refreshMirrors: false }).then((v) => { answered = true; return v })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(answered, false)
  release()
  await view
  assert.equal(r.upkept, true)
})

test('activation upkeep runs on the next apply after its own settings read fails', async (t) => {
  t.after(deactivate)
  const { w, settings } = await enrolledWorld()
  // Only upkeep's first settings read fails.
  let failed = false
  const fromUpkeep = failFrom(/\bupkeep\b/)
  const r = restart(w, settings, { failRead: () => fromUpkeep() && (failed = true) })
  w.start()
  assert.equal((await w.nextAuto()).ok, true)
  await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(r.upkept, false)
  assert.equal(failed, true)
  w.change()
  await w.nextAuto()
  await r.upkeep
})

test('a setting saved during the startup apply runs before activation upkeep', async (t) => {
  t.after(deactivate)
  const { w, settings } = await enrolledWorld()
  settings.dreamTime = '03:00'
  // botTools: the startup apply's plan, then the saved change's plan; upkeep's call hangs.
  restart(w, settings, { hangBotToolsAfter: 2 })
  void w.listed().then(() => { settings.knowledgeBots = w.bot; w.change() })
  w.start({ autoApplyDelayMs: 2000 })
  assert.equal((await w.nextAuto()).ok, true)
  assert.equal((await w.nextAuto()).ok, true)
  assert.equal(JSON.parse(readFileSync(flagFile(w.home), 'utf8')).enabled, true)
})

test('an open panel refreshes when deferred activation upkeep finishes', async (t) => {
  t.after(deactivate)
  const { w, settings } = await enrolledWorld()
  const r = restart(w, settings, { failRead: failFrom(/\bat (activate|reconcileAll)\b/, 2) })
  const log = w.host.log
  let before = null
  w.host.log = (line) => { if (String(line).startsWith('activation: bots refreshed')) before = changedPosts(w); log(line) }
  w.start()
  await r.upkeep
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(changedPosts(w), before + 1)
})

test('deactivation releases requests waiting for activation upkeep', async (t) => {
  t.after(deactivate)
  const { w, settings } = await enrolledWorld()
  restart(w, settings, { hangBotToolsAfter: 0 })
  w.start()
  assert.equal((await w.nextAuto()).attempted, 0)
  const view = w.requests['mind.overview']({ refreshMirrors: false })
  deactivate()
  const settled = await Promise.race([view.then(() => true, () => true), new Promise((resolve) => setTimeout(() => resolve(false), 1000))])
  assert.equal(settled, true)
})

test('deactivation cancels changes waiting for activation upkeep instead of running them', async (t) => {
  t.after(deactivate)
  const { w, settings } = await enrolledWorld()
  restart(w, settings, { hangBotToolsAfter: 0 })
  w.start()
  assert.equal((await w.nextAuto()).attempted, 0)
  let dispatched = 0
  const run = w.cli.runAutomation
  w.cli.runAutomation = async (...args) => { dispatched++; return run.apply(w.cli, args) }
  const within = (p) => Promise.race([p.then(() => 'resolved', (err) => err.code), new Promise((resolve) => setTimeout(() => resolve('pending'), 1000))])
  const job = w.requests['mind.run']({ bot: w.bot, job: 'dream' })
  const apply = w.requests['mind.apply']()
  deactivate()
  assert.equal(await within(job), 'cancelled')
  assert.equal(await within(apply), 'cancelled')
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(dispatched, 0)
})

test('an unenrolled bot stays unenrolled until it leaves the Bots selection and comes back', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  assert.ok(enrolled(w.home))
  await w.handlers.unenroll()
  assert.ok(!enrolled(w.home))
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.ok(!enrolled(w.home))
  const view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].applyHeld, true)
  // Adding another bot keeps this one held.
  settings.bots = `${w.bot}, Otherbot`
  w.change()
  await w.nextAuto()
  assert.ok(!enrolled(w.home))
  // Removing it and adding it back enrolls it again.
  settings.bots = ''
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  assert.ok(enrolled(w.home))
})

test('a bot unenrolled by the headless script is not enrolled again by a worker check', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  assert.ok(enrolled(w.home))
  // What enroll.mjs --unenroll --apply runs, outside the worker.
  await applyUnenroll(await planUnenroll({ bot: w.bot, orca: w.cli, env: w.env }), { orca: w.cli, env: w.env })
  const before = w.reconciles
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.equal(w.reconciles, before)
  assert.ok(!enrolled(w.home))
  // Apply settings is an explicit request: it enrolls and ends the hold.
  assert.equal((await w.requests['mind.apply']()).ok, true)
  assert.ok(enrolled(w.home))
  const view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].applyHeld, false)
})

test('pausing while an automatic enrollment runs waits for it, so no job is left enabled', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  const auto = w.nextAuto()
  const listed = w.listed()
  w.change()
  await listed
  const paused = await w.requests['mind.pause']({ bot: w.bot, paused: true })
  await auto
  assert.equal(paused.paused, true)
  assert.ok(w.cli.state.automations.length > 0)
  assert.ok(w.cli.state.automations.every((a) => a.enabled === false))
  // Every pause edit came after the reconcile finished.
  assert.ok(w.events.indexOf('edit') > w.events.indexOf('reconcile-end'))
})

test('an open panel refreshes when the selection or a settings error changes, even with nothing to apply', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  await w.upkept()
  let posts = changedPosts(w)
  settings.bots = ''
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.equal(changedPosts(w), posts + 1)
  posts = changedPosts(w)
  settings.bots = 7
  w.change()
  r = await w.nextAuto()
  assert.equal(r.ok, false)
  assert.equal(changedPosts(w), posts + 1)
  // The same state again posts nothing, so an open panel does not reload in a loop.
  w.change()
  await w.nextAuto()
  assert.equal(changedPosts(w), posts + 1)
})

test('a failure before planning is retried only after the backoff or a settings change', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  // Ghostbot's folder holds another bot's bot.json, so its home lookup fails.
  mkdirSync(join(w.env.ORCA_GOALS_BOTS_ROOT, 'ghostbot'), { recursive: true })
  writeFileSync(join(w.env.ORCA_GOALS_BOTS_ROOT, 'ghostbot', 'bot.json'), JSON.stringify({ id: OTHER_ID, name: 'Someone' }))
  w.start()
  settings.bots = 'Ghostbot'
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  assert.equal(r.ok, false)
  await w.upkept()
  const posts = changedPosts(w)
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.equal(changedPosts(w), posts)
  w.advance(11 * 60 * 1000)
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  settings.dreamTime = '03:00'
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 1)
})

test('renaming an enrolled bot reconciles it under its new name', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  settings.bots = '@enrolled'
  w.change()
  assert.equal((await w.nextAuto()).attempted, 0)
  // The owner renames the bot in Orca; Bots still says @enrolled.
  const card = JSON.parse(readFileSync(join(w.home, 'bot.json'), 'utf8'))
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ ...card, name: 'Renamedbot' }))
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  assert.equal(r.ok, true)
  const installed = JSON.stringify(w.cli.state.automations)
  assert.ok(installed.includes('Renamedbot'))
  assert.ok(!installed.includes(w.bot))
  w.change()
  assert.equal((await w.nextAuto()).attempted, 0)
})

test('a held model change stays pending and is retried after the backoff', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '', agentModels: 'copilot=selected-model' }
  const w = world(settings, { tools: { agent: 'copilot', own: [] } })
  const card = JSON.parse(readFileSync(join(w.home, 'bot.json'), 'utf8'))
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ ...card, agent: 'copilot' }))
  w.start()
  settings.bots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  const job = (name) => w.cli.state.automations.find(a => a.name === `orca-goals: ${name}`)
  const later = Date.now() + 10_000
  const failing = job('ideas').id, working = job('dream').id
  let success = []
  w.cli.automationRuns = async (id) => id === failing ? [{ status: 'dispatch_failed', startedAt: later + 1000, error: 'Invalid modelId selected-model' }] : id === working ? success : []
  settings.dreamTime = '03:00'
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  let view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].settingsPending, true)
  assert.match(view.bots[0].applyWaiting, /held/)
  assert.equal(typeof view.bots[0].applyRetryAt, 'number')
  assert.equal(view.applying, false)
  w.change()
  assert.equal((await w.nextAuto()).attempted, 0)
  // A run with the selected model dispatches, and the retry applies it.
  success = [{ status: 'completed', startedAt: later + 2000 }]
  w.advance(11 * 60 * 1000)
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].settingsPending, false)
  assert.equal(view.bots[0].applyWaiting, undefined)
})

test('a pause queued behind a reconcile checks the Bots setting when its turn comes', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  const auto = w.nextAuto()
  const listed = w.listed()
  w.change()
  await listed
  const pause = w.requests['mind.pause']({ bot: w.bot, paused: true })
  // The owner removes the bot while the reconcile still runs.
  settings.bots = ''
  await assert.rejects(pause, /not a bot in the orca-goals Bots setting/)
  await auto
  assert.ok(w.cli.state.automations.length > 0)
  assert.ok(w.cli.state.automations.every((a) => a.enabled !== false))
})

test('the settings check reads state without loading the coverage ledger', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  // A newer state version whose coverage ledger cannot be loaded: a full
  // read fails, so a check that loads it would fail too.
  const dir = join(w.home, 'mind/state')
  const top = readdirSync(dir).filter(f => /^\d{12}\.json$/.test(f)).sort().at(-1)
  const file = JSON.parse(readFileSync(join(dir, top), 'utf8'))
  file.state.coverageRef = 'f'.repeat(64)
  writeFileSync(join(dir, `${String(Number(top.slice(0, 12)) + 1).padStart(12, '0')}.json`), JSON.stringify(file))
  assert.throws(() => readState(w.home, w.env), /coverage/)
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.equal(r.ok, true)
})

test('the overview does not say applying while a failed bot waits out its backoff', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  // Make the real bot fail: its home now belongs to another bot.
  const card = JSON.parse(readFileSync(join(w.home, 'bot.json'), 'utf8'))
  settings.dreamTime = '03:00'
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ ...card, id: OTHER_ID, name: 'Someone else' }))
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.ok, false)
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify(card))
  const view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].settingsPending, true)
  assert.equal(typeof view.bots[0].applyRetryAt, 'number')
  assert.equal(view.applying, false)
})

test('a bot unenrolled before automatic apply existed is not enrolled again on upgrade', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  assert.ok(enrolled(w.home))
  // An unenrollment from an older version: the runtime marker is gone and
  // the state has no hold, applied settings or sign of this version.
  await applyUnenroll(await planUnenroll({ bot: w.bot, orca: w.cli, env: w.env }), { orca: w.cli, env: w.env })
  updateState(w.home, (st) => { const old = { ...st }; delete old.autoApplyHold; delete old.appliedSettings; delete old.autoApplySeen; return old }, w.env)
  deactivate()
  const before = w.reconciles
  w.start()
  let view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].applyHeld, true)
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.equal(w.reconciles, before)
  assert.ok(!enrolled(w.home))
  // It ends like any hold: leave the selection, come back, and it enrolls.
  settings.bots = ''
  w.change()
  await w.nextAuto()
  settings.bots = w.bot
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  assert.ok(enrolled(w.home))
})

test('two Bots entries for one home reconcile once, under the name in bot.json', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = `${w.bot.toLowerCase()}, ${w.bot}`
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.ok, true)
  assert.equal(r.attempted, 1)
  assert.equal(w.reconciles, 1)
  // The fingerprint does not depend on the spelling: nothing to do next time.
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  // Nor does respelling the entry.
  settings.bots = w.bot
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  settings.bots = `${w.bot.toLowerCase()}, ${w.bot}`
  const view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots.length, 1)
  assert.equal(view.bots[0].settingsPending, false)
})

test('an invalid entry in Knowledge bots leaves the Knowledge flag as it was', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  settings.knowledgeBots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  const flag = readFileSync(flagFile(w.home), 'utf8')
  assert.match(flag, /true/)
  const before = w.reconciles
  settings.knowledgeBots = `Bell\u0007Bot`
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.ok, false)
  assert.match(r.error, /not a bot name.*nothing changed/)
  assert.equal(w.reconciles, before)
  assert.equal(readFileSync(flagFile(w.home), 'utf8'), flag)
})

test('a held apply with unchanged settings clears the applied fingerprint and is retried', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '', agentModels: 'copilot=selected-model' }
  const w = world(settings, { tools: { agent: 'copilot', own: [] } })
  const card = JSON.parse(readFileSync(join(w.home, 'bot.json'), 'utf8'))
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ ...card, agent: 'copilot' }))
  w.start()
  settings.bots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  assert.ok(readState(w.home, w.env).appliedSettings)
  const job = (name) => w.cli.state.automations.find(a => a.name === `orca-goals: ${name}`)
  const later = Date.now() + 10_000
  const failing = job('ideas').id
  let success = []
  w.cli.automationRuns = async (id) => id === failing ? [{ status: 'dispatch_failed', startedAt: later + 1000, error: 'Invalid modelId selected-model' }] : success
  // A job went missing; Apply settings holds its creation under the rejected model.
  w.cli.state.automations = w.cli.state.automations.filter(a => a.id !== job('dream').id)
  const manual = await w.requests['mind.apply']()
  assert.equal(manual.ok, true)
  assert.equal(readState(w.home, w.env).appliedSettings, undefined)
  let view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].settingsPending, true)
  assert.match(view.bots[0].applyWaiting, /held/)
  // Once a run with the model dispatches, the retry creates the job.
  success = [{ status: 'completed', startedAt: later + 2000 }]
  w.advance(11 * 60 * 1000)
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  assert.ok(job('dream'))
  view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].settingsPending, false)
})

test('a failed wait schema lookup clears the settings fingerprint and retries with unchanged settings', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  const followUpAt = new Date(Date.now() + 86400000).toISOString()
  mkdirSync(join(w.home, 'goals', 'fixture'), { recursive: true })
  writeFileSync(join(w.home, 'goals', 'fixture', 'GOAL.md'), '# Fixture goal\n')
  updateState(w.home, s => ({ ...s, goals: { fixture: {
    status: 'active', checkin: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', followUpAt,
  } } }), w.env)
  const wait = () => w.cli.state.automations.find(a => a.name === 'orca-goals: goal-followup fixture')

  // Confirmed lack of support is a successful apply on an older host.
  w.cli.commandSchema = async () => ({ commands: [{ command: 'automations create', usage: '--schedule' }] })
  const unsupported = await w.requests['mind.apply']()
  assert.equal(unsupported.ok, true)
  assert.ok(readState(w.home, w.env).appliedSettings)
  assert.equal(wait(), undefined)

  w.cli.commandSchema = async () => { throw new Error('Temporary discovery failure') }
  const failed = await w.requests['mind.apply']()
  assert.equal(failed.ok, true)
  assert.match(JSON.stringify(failed), /One-time wake discovery is unavailable/)
  assert.equal(readState(w.home, w.env).appliedSettings, undefined)
  assert.equal(wait(), undefined)

  w.cli.commandSchema = async () => ({ commands: [{ command: 'automations create', usage: '--once --by' }] })
  w.advance(11 * 60 * 1000)
  w.change()
  assert.equal((await w.nextAuto()).attempted, 1)
  assert.equal(wait()?.once.by, Date.parse(followUpAt))
  assert.ok(readState(w.home, w.env).appliedSettings)
})

test('a partial apply followed by reverting the setting is applied again, so Knowledge turns off', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  assert.ok(!existsSync(flagFile(w.home)))
  // Knowledge is written, then an Orca edit fails.
  w.cli.state.failOn = (args) => args[0] === 'automations' && args[1] === 'edit'
  settings.knowledgeBots = w.bot
  settings.dreamTime = '03:00'
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.ok, false)
  assert.match(readFileSync(flagFile(w.home), 'utf8'), /"enabled": true/)
  // The owner reverts both settings; Orca works again.
  w.cli.state.failOn = null
  settings.knowledgeBots = ''
  delete settings.dreamTime
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  assert.equal(r.ok, true)
  assert.match(readFileSync(flagFile(w.home), 'utf8'), /"enabled": false/)
})

test('a Dream or Study schedule set in Orca survives the upgrade and unrelated saves', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  const job = (name) => w.cli.state.automations.find(a => a.name === `orca-goals: ${name}`)
  const custom = 'FREQ=DAILY;BYHOUR=7;BYMINUTE=15'
  job('dream').rrule = custom
  job('study').rrule = custom
  // State as an older version left it: no fingerprint, no schedule record.
  updateState(w.home, (st) => {
    const old = { ...st, jobSettings: { ...st.jobSettings } }
    delete old.appliedSettings
    for (const name of ['dream', 'study']) { const rec = { ...old.jobSettings[name] }; delete rec.requestedSchedule; old.jobSettings[name] = rec }
    return old
  }, w.env)
  deactivate()
  w.start()
  w.change()
  let r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  assert.equal(job('dream').rrule, custom)
  assert.equal(job('study').rrule, custom)
  // An unrelated save keeps them too.
  settings.knowledgeBots = w.bot
  w.change()
  r = await w.nextAuto()
  assert.equal(r.attempted, 1)
  assert.equal(job('dream').rrule, custom)
  // Changing the Dream time setting applies it to Dream only.
  settings.dreamTime = '03:00'
  w.change()
  await w.nextAuto()
  assert.notEqual(job('dream').rrule, custom)
  assert.match(job('dream').rrule, /BYHOUR=3;BYMINUTE=0/)
  assert.equal(job('study').rrule, custom)
})

test('a symlinked alias of a held home does not release its hold', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  await w.handlers.unenroll()
  assert.ok(!enrolled(w.home))
  linkHome(w.home, join(w.env.ORCA_GOALS_BOTS_ROOT, 'alias-of-testbot'))
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.ok(!enrolled(w.home))
  assert.ok(readState(w.home, w.env).autoApplyHold)
})

test('a bot whose home does not resolve shows its failed apply and retry time', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = `${w.bot}, Ghostbot`
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.ok, false)
  const view = await w.requests['mind.overview']({ refreshMirrors: false })
  const ghost = view.bots.find(b => b.bot === 'Ghostbot')
  assert.equal(ghost.ok, false)
  assert.equal(ghost.settingsPending, true)
  assert.match(ghost.applyError, /Ghostbot/)
  assert.equal(typeof ghost.applyRetryAt, 'number')
})

test('an unenrollment that fails partway still holds the bot', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  const p = await planUnenroll({ bot: w.bot, orca: w.cli, env: w.env })
  w.cli.state.failOn = (args) => args[0] === 'bot' && args[1] === 'tools' && args[2] === 'rm'
  await assert.rejects(applyUnenroll(p, { orca: w.cli, env: w.env }))
  assert.ok(readState(w.home, w.env).autoApplyHold)
  w.cli.state.failOn = null
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.ok(!w.cli.state.automations.some(a => a.name === 'orca-goals: dream'))
})

test('a selected name that turns ambiguous does not release its hold', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = 'testbot'
  w.change()
  await w.nextAuto()
  assert.ok(enrolled(w.home))
  await w.handlers.unenroll()
  assert.ok(readState(w.home, w.env).autoApplyHold)
  // A second home whose name folds to the same spelling.
  const twin = join(w.env.ORCA_GOALS_BOTS_ROOT, 'twinbot')
  mkdirSync(join(twin, 'mind'), { recursive: true })
  writeFileSync(join(twin, 'bot.json'), JSON.stringify({ id: OTHER_ID, name: 'TESTBOT' }))
  w.change()
  await w.nextAuto()
  assert.ok(readState(w.home, w.env).autoApplyHold)
})

test('a symlink beside a home does not make its folded name ambiguous', () => {
  const w = fakeWorld()
  linkHome(w.home, join(w.env.ORCA_GOALS_BOTS_ROOT, 'zz-link'))
  assert.equal(botHome('TESTBOT', w.env), w.home)
})

test('a home whose bot.json lost its id gets no retry bookkeeping', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  const card = JSON.parse(readFileSync(join(w.home, 'bot.json'), 'utf8'))
  delete card.id
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify(card))
  settings.dreamTime = '03:00'
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.ok, false)
  assert.equal(readState(w.home, w.env).autoApplySeen, undefined)
})

test('a one-time Dream schedule survives an unrelated save', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', knowledgeBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  await w.nextAuto()
  const dream = w.cli.state.automations.find(a => a.name === 'orca-goals: dream')
  delete dream.rrule
  dream.onceBy = '2026-12-24T04:00:00Z'
  settings.knowledgeBots = w.bot
  w.change()
  const r = await w.nextAuto()
  assert.equal(r.ok, true)
  assert.equal(dream.rrule, undefined)
  assert.equal(dream.onceBy, '2026-12-24T04:00:00Z')
})


test('saving Dream forget commands applies the opt-in and clearing it restores notes', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', dreamForgetBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  assert.notEqual(readState(w.home, w.env).dreamForgetCommands, true)

  settings.dreamForgetBots = w.bot
  w.change()
  assert.match((await w.nextAuto()).plain.join('\n'), /Dream forget commands enabled/)
  assert.equal(readState(w.home, w.env).dreamForgetCommands, true)

  settings.dreamForgetBots = ''
  w.change()
  assert.match((await w.nextAuto()).plain.join('\n'), /Dream set to memory review notes/)
  assert.equal(readState(w.home, w.env).dreamForgetCommands, false)
})


test('leaving Managed bots revokes Dream commands while retaining the existing Dream job', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', dreamForgetBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  settings.dreamForgetBots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  assert.equal(readState(w.home, w.env).dreamForgetCommands, true)
  const dreamJob = () => w.cli.state.automations.find(job => job.name === 'orca-goals: dream')
  const jobId = dreamJob().id

  settings.bots = ''
  settings.dreamForgetBots = ''
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  assert.equal(readState(w.home, w.env).dreamForgetCommands, false)
  assert.equal(dreamJob().id, jobId)

  settings.bots = w.bot
  settings.dreamForgetBots = w.bot
  w.change()
  assert.equal((await w.nextAuto()).ok, true)
  assert.equal(readState(w.home, w.env).dreamForgetCommands, true)
  assert.equal(dreamJob().id, jobId)
})

test('invalid Dream forget settings are reported and do not reconcile any bot', async (t) => {
  t.after(deactivate)
  const settings = { bots: '', dreamForgetBots: '' }
  const w = world(settings)
  w.start()
  settings.bots = w.bot
  for (const malformed of [42, '"unterminated']) {
    settings.dreamForgetBots = malformed
    w.change()
    const result = await w.nextAuto()
    assert.equal(result.ok, false)
    assert.match(result.error, /Dream forget commands setting: bad bot list/)
    assert.equal(w.reconciles, 0)
    assert.ok(!enrolled(w.home))
  }
  const manual = await w.requests['mind.apply']()
  assert.equal(manual.ok, false)
  assert.match(manual.summary, /Dream forget commands setting/)
})
