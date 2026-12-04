import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import activate, { deactivate, enrolledBots, parseBots } from '../worker.mjs'
import { fakeHost, fakeOrca, fakeWorld } from './helpers.mjs'

test('parseBots keeps valid names only', () => {
  assert.deepEqual(parseBots(' AlphaBot, BetaBot ,HelperBot,,../x'), ['AlphaBot', 'BetaBot', 'HelperBot'])
})

test('the worker registers its commands and panel requests and reconciles each bot', async () => {
  const { bot } = fakeWorld()
  const { host, handlers, requests } = fakeHost({ bots: `${bot},Ghost` })
  const cli = fakeOrca()
  activate(host, { cli })
  deactivate()
  assert.deepEqual(Object.keys(handlers).sort(), ['dream-now', 'pause', 'reconcile', 'refresh-status', 'resume', 'skill-review-now', 'study-now', 'unenroll'])
  assert.deepEqual(Object.keys(requests).sort(), ['mind.overview', 'mind.pause', 'mind.run'])
  const out = await handlers.reconcile()
  assert.match(out, /Testbot: \d+ steps/)
  assert.match(out, /Ghost: failed/)
  assert.deepEqual(cli.state.automations.map((a) => a.name), ['orca-goals: dream', 'orca-goals: study', 'orca-goals: skill-review'])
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
    assert.match(await upgraded.handlers.pause(), /LegacyBot: paused 3 automations/)
    assert.ok(cli.state.automations.every((a) => !a.enabled))
    assert.match(await upgraded.handlers.resume(), /LegacyBot: resumed 3 automations/)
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
