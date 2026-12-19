import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeApply } from '../lib/auto-apply.mjs'
import { pendingSnoozes } from '../lib/inbox.mjs'
import { mirrorDoc } from '../lib/mirror.mjs'
import { parseMirror } from '../lib/overview.mjs'
import { planWakes, scheduleOptions, syncWakes } from '../lib/wakes.mjs'
import { BOT_ID, fakeOrca } from './helpers.mjs'

const now = new Date('2026-11-11T10:00:00Z')
function fixture() {
  const orca = fakeOrca()
  const call = orca.call
  orca.call = async args => {
    if (args[1] !== 'trigger-options') return call(args)
    assert.deepEqual(args.slice(2), ['--bot', BOT_ID])
    return { connected: ['github'], events: { github: ['review', 'pr_pushed', 'pr_merged'] } }
  }
  orca.commandSchema = async () => ({ commands: [{ command: 'automations create', usage: '--once --by' }] })
  return { orca, botId: BOT_ID, now }
}

test('repository watches replace changed scopes and pause without pinning a launch', async () => {
  const g = { slug: 'project', github: 'example/project', checkin: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=0', status: 'active' }
  const opts = { ...fixture(), goals: [g], paused: true }
  const steps = await planWakes({ ...opts, automations: [] })
  assert.match(describeApply('Bot', steps.map(s => ({ ...s, applied: true })), { wasEnrolled: true }), /1 job added/)
  await syncWakes(opts)
  const [event] = opts.orca.state.automations
  assert.ok(event.on.every(rule => rule.in[0] === g.github))
  assert.equal(event.enabled, false)
  assert.equal(event.dtstart, null)
  assert.equal(event.rrule, null)
  assert.deepEqual(await syncWakes(opts), [])
  event.dtstart = Date.UTC(9999, 0, 1)
  event.rrule = 'FREQ=DAILY;BYHOUR=0;BYMINUTE=0'
  assert.deepEqual(await syncWakes(opts), [])
  assert.equal(event.model, undefined)
  assert.ok(parseMirror(mirrorDoc(event)).events.includes('github.review example/project'))
  assert.deepEqual(await syncWakes({ ...opts, paused: false }), ['toggle-wake'])
  g.github = 'example/project#2'
  assert.deepEqual(await syncWakes(opts), ['remove-automation', 'create-wake'])
  g.status = 'paused'
  assert.deepEqual(await syncWakes(opts), ['remove-automation'])
  assert.deepEqual(opts.orca.state.automations, [])
})

test('snooze replacement, loss of source, and expiry remove obsolete waits', async () => {
  const card = { id: 'card', status: 'pending', goal: 'project', snoozeUntil: now.getTime() + 86400000 }
  const state = { inbox: { card }, goals: { project: { status: 'active' } } }
  const opts = fixture()
  const sync = (time = now) => syncWakes({ ...opts, now: time, snoozes: pendingSnoozes('', state, {}, time) })
  assert.deepEqual(await sync(), ['create-wake'])
  assert.deepEqual(await sync(), [])
  card.snoozeUntil += 60000
  assert.deepEqual(await sync(), ['remove-automation', 'create-wake'])
  state.goals.project.status = 'closed'
  assert.deepEqual(await sync(), ['remove-automation'])
  state.goals.project.status = 'active'
  assert.deepEqual(await sync(), ['create-wake'])
  const expired = new Date(card.snoozeUntil + 86400000)
  assert.deepEqual(await sync(expired), ['remove-automation'])
  assert.deepEqual(await sync(expired), [])
})

test('only valid future absolute times in the Orca wait window are accepted', () => {
  for (const time of ['2026-11-10T10:00Z', '2027-02-30T10:00Z', '2028-11-10T10:00Z', '2026-11-12T10:00']) {
    assert.throws(() => scheduleOptions(null, time, now), /future ISO/)
  }
  assert.deepEqual(scheduleOptions(null, '2026-11-12T10:00-04:00', now), { followUpAt: '2026-11-12T14:00:00.000Z' })
})

test('unknown GitHub discovery preserves matching watches, defers new ones and still removes revoked ones', async () => {
  const goal = { slug: 'existing', status: 'active', checkin: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=0', github: 'example/project' }
  const opts = { ...fixture(), goals: [goal], warnings: [] }
  await syncWakes(opts)
  const [watch] = opts.orca.state.automations
  const call = opts.orca.call
  opts.goals.push({ ...goal, slug: 'missing' })
  for (const response of [null, {}, { connected: ['github'] }, { connected: ['github'], events: { github: ['review', 'pr_pushed'] } }]) {
    opts.orca.call = async args => {
      if (args[1] !== 'trigger-options') return call(args)
      if (!response) throw new Error('discovery timed out')
      return response
    }
    assert.deepEqual(await syncWakes(opts), [])
    assert.match(opts.warnings.pop(), /discovery is unavailable/)
    assert.deepEqual(opts.orca.state.automations, [watch])
  }
  goal.status = 'closed'
  assert.deepEqual(await syncWakes(opts), ['remove-automation'])
  opts.orca.call = call
  assert.deepEqual(await syncWakes(opts), ['create-wake'])
  assert.match(opts.orca.state.automations[0].name, /missing$/)
})
