// Saving a setting is enough: the worker applies Bots and Knowledge bots on
// its own, never acts on a malformed value and never runs two reconciles at
// once. Everything here is synthetic.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import activate, { deactivate } from '../worker.mjs'
import { applyUnenroll, planUnenroll } from '../lib/enroll.mjs'
import { OTHER_ID, fakeHost, fakeOrca, fakeWorld } from './helpers.mjs'

const flagFile = (home) => join(home, 'mind', 'knowledge.json')
const enrolled = (home) => existsSync(join(home, 'mind', 'VERSION'))

// A host with Orca's settings change event, a CLI that records how many
// calls are in flight at once and in what order, a count of finished
// reconciles, and a clock the backoff test can move.
function world(settings) {
  const w = fakeWorld()
  const h = fakeHost(settings)
  let listener = null
  h.host.settings = { onDidChange: (fn) => { listener = fn; return { dispose() { listener = null } } } }
  const cli = fakeOrca()
  let active = 0
  let reconciles = 0
  const track = { maxActive: 0 }
  const events = []
  let onList = null
  h.host.log = (line) => { if (String(line).startsWith('reconcile: ')) { reconciles++; events.push('reconcile-end') } }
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
