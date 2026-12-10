// Saving a setting is enough: the worker applies Bots and Knowledge bots on
// its own, never acts on a malformed value and never runs two reconciles at
// once. Everything here is synthetic.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost, fakeOrca, fakeWorld } from './helpers.mjs'

const flagFile = (home) => join(home, 'mind', 'knowledge.json')
const enrolled = (home) => existsSync(join(home, 'mind', 'VERSION'))

// A host with Orca's settings change event, a CLI that records how many
// calls are in flight at once, and a count of finished reconciles.
function world(settings) {
  const w = fakeWorld()
  const h = fakeHost(settings)
  let listener = null
  h.host.settings = { onDidChange: (fn) => { listener = fn; return { dispose() { listener = null } } } }
  const cli = fakeOrca()
  let active = 0
  let reconciles = 0
  const track = { maxActive: 0 }
  const listAutomations = cli.listAutomations
  h.host.log = (line) => { if (String(line).startsWith('reconcile: ')) reconciles++ }
  cli.listAutomations = async (...args) => {
    active++
    track.maxActive = Math.max(track.maxActive, active)
    try {
      await new Promise((r) => setTimeout(r, 20))
      return await listAutomations.apply(cli, args)
    } finally { active-- }
  }
  const results = []
  let wake = null
  const start = (extra = {}) => activate(h.host, {
    cli,
    env: w.env,
    autoApplyDelayMs: 10,
    autoApplyEveryMs: 3600000,
    onAutoApply: (r) => { results.push(r); wake?.() },
    ...extra,
  })
  const nextAuto = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no automatic apply ran')), 5000)
    wake = () => { clearTimeout(t); wake = null; resolve(results.at(-1)) }
  })
  return { ...w, ...h, cli, track, results, start, nextAuto, change: () => listener?.(), get reconciles() { return reconciles } }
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

test('an unenrolled bot stays unenrolled until the Bots setting changes', async (t) => {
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
  const r = await w.nextAuto()
  assert.equal(r.attempted, 0)
  assert.ok(!enrolled(w.home))
  const view = await w.requests['mind.overview']({ refreshMirrors: false })
  assert.equal(view.bots[0].applyHeld, true)
  settings.bots = `${w.bot}, Otherbot`
  w.change()
  await w.nextAuto()
  assert.ok(enrolled(w.home))
})
