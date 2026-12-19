import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply, applyUnenroll, plan } from '../lib/enroll.mjs'
import { writeInHome } from '../lib/files.mjs'
import { createOrca, execRunner } from '../lib/orca.mjs'
import { runOwnerDigest as runDigest } from '../lib/owner-away.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, OTHER_ID, fakeOrca, fakeSession, fakeWorld } from './helpers.mjs'

const now = new Date('2026-11-30T10:00:00Z')
const runOwnerDigest = opts => runDigest({ clock: () => opts.now.getTime(), ...opts })
const postCommand = { command: 'bot post', flags: ['to', 'bot', 'text-file'] }
const publicCommands = [{ command: 'artifacts share', flags: ['file'] }, { command: 'artifacts update', flags: ['file'] }]

function fixture({ title = 'Home' } = {}) {
  const w = fakeWorld()
  const { env } = fakeSession(w, { title })
  const orca = fakeOrca()
  const posts = []
  orca.commandSchema = async () => ({ commands: [postCommand, ...publicCommands] })
  orca.postOwnerDigest = async (botId, payload) => { posts.push({ botId, payload }) }
  const tools = Object.fromEntries(allTools({ ...w, env, orca, clock: () => now }).map(tool => [tool.name, tool.handler]))
  writeInHome(w.home, 'mind/VERSION', 'fixture\n', env)
  updateState(w.home, state => ({ ...state, deliveryPolicy: { timezone: 'UTC' } }), env)
  return { ...w, env, orca, posts, tools, now, botId: BOT_ID }
}

function postAsk(w, card, options = {}) {
  const ask = w.orca.comment(card.item, card.question, { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-11-30T10:01:00Z', ...options })
  ask.data.ask = { context: card.context, questions: [{ prompt: card.question, options: card.options.map(label => ({ label })) }] }
  return ask
}

function answer(w, card, ask, text, options = {}) {
  const event = w.orca.comment(card.item, text, { kind: 'answered', at: '2026-11-30T10:02:00Z', ...options })
  event.data.answers = ask?.id
  return event
}

const digest = (w, enabled = true) => w.tools.owner_away_setup({ feature: 'digest', enabled })

async function approve(w, enabled = true) {
  const card = await digest(w, enabled)
  const event = answer(w, card, postAsk(w, card), 'Approve')
  assert.deepEqual(await digest(w, enabled), { status: 'applied', feature: 'digest', enabled })
  return { card, event }
}

test('digest and overview default off and public artifact commands cannot enable an overview', async () => {
  const w = fixture()
  assert.deepEqual(await w.tools.owner_away_status({}), { capabilities: { digest: true, overview: false }, digest_enabled: false, overview_enabled: false })
  assert.deepEqual(await w.tools.owner_away_setup({ feature: 'overview', enabled: true }), { status: 'unavailable', feature: 'overview' })
  await runOwnerDigest(w)
  assert.deepEqual(w.orca.calls, [])
  assert.deepEqual(w.posts, [])
  assert.equal(readState(w.home, w.env).ownerAway, undefined)
  w.orca.commandSchema = async () => ({ commands: publicCommands })
  assert.deepEqual(await digest(w), { status: 'unavailable', feature: 'digest' })
  assert.deepEqual(w.orca.calls, [])
})

test('only an owner answer bound to this bot’s exact card enables the digest', async () => {
  const w = fixture()
  const card = await digest(w)
  assert.equal(card.approved, false)
  assert.equal(card.phrase, undefined)
  assert.match(card.context, /Goal labels will leave Orca/)
  assert.deepEqual(card.options, ['Approve', 'Not now'])
  const stored = Object.values(readState(w.home, w.env).approvals)[0]
  answer(w, card, null, stored.phrase, { kind: 'commented' })
  answer(w, card, postAsk(w, card, { actor: { kind: 'bot', botId: OTHER_ID } }), 'Approve')
  const bound = postAsk(w, card)
  answer(w, card, bound, 'Approve', { actor: { kind: 'bot', botId: BOT_ID } })
  answer(w, card, bound, 'Approve', { actor: { kind: 'worker' } })
  answer(w, card, null, 'Approve')
  assert.equal((await digest(w)).approved, false)
  await runOwnerDigest(w)
  assert.deepEqual(w.posts, [])
  const event = answer(w, card, bound, 'Approve', { at: '2026-11-30T10:03:00Z' })
  assert.equal((await digest(w)).status, 'applied')
  assert.equal(readState(w.home, w.env).ownerAway.digest.approval.event, event.id)
  assert.equal(w.orca.state.itemStatuses[card.item], 'done')
  assert.equal((await digest(w)).status, 'applied')
  assert.equal(w.orca.calls.filter(args => args[2] === 'add').length, 1)
})

test('background sessions, deferral, opt-out and unenrollment leave phone delivery off', async () => {
  const background = fixture({ title: 'orca-goals: inbox-delivery' })
  await assert.rejects(digest(background), /background run/)
  const deferred = fixture()
  const card = await digest(deferred)
  answer(deferred, card, postAsk(deferred, card), 'Not now')
  assert.equal((await digest(deferred)).deferred, true)
  assert.equal((await deferred.tools.owner_away_status({})).digest_enabled, false)

  const w = fixture()
  await approve(w)
  await approve(w, false)
  assert.equal((await w.tools.owner_away_status({})).digest_enabled, false)
  await approve(w)
  await applyUnenroll({ home: w.home, steps: [] }, { orca: w.orca, env: w.env })
  assert.equal((await w.tools.owner_away_status({})).digest_enabled, false)
  await runOwnerDigest(w)
  assert.deepEqual(w.posts, [])
})

test('reconciling copies phone delivery and preserves consent without adding a job', async () => {
  const w = fixture()
  await approve(w)
  const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
  const opts = { ...w, pluginRoot, nodePath: process.execPath }
  const enrollment = await plan(opts)
  await apply(enrollment, opts)
  assert.match(readFileSync(join(w.home, 'mind/lib/owner-away.mjs'), 'utf8'), /export async function runOwnerDigest/)
  assert.match(readFileSync(join(w.home, 'mind/jobs/inbox-delivery.md'), 'utf8'), /precheck handles any approved phone digest/)
  assert.equal((await w.tools.owner_away_status({})).digest_enabled, true)
  assert.equal(w.orca.state.automations.filter(row => row.name === 'orca-goals: inbox-delivery').length, 1)
  assert.equal(w.orca.state.automations.some(row => row.name.includes('digest')), false)
})

test('scheduled precheck sends counts and goal labels, with one attempt per period', async () => {
  const w = fixture()
  await approve(w)
  writeInHome(w.home, 'goals/learn/GOAL.md', '---\ntitle: File title\n---\n## Outcome\nPrivate goal notes\n', w.env)
  writeInHome(w.home, 'goals/example/GOAL.md', '---\ntitle: Unregistered title\n---\n', w.env)
  updateState(w.home, state => ({
    ...state,
    goals: { learn: { title: 'Learn about maps', status: 'active' } },
    inbox: {
      waiting: { id: 'waiting', status: 'pending', subject: 'Private subject', body: 'Private decision' },
      snoozed: { id: 'snoozed', status: 'pending', snoozeUntil: now.getTime() + 2 * 86400000 },
      resolved: { status: 'confirmed' },
      stale: { status: 'pending', source: { kind: 'removed' } },
    },
  }), w.env)
  const opts = { ...w, job: 'inbox-delivery', clock: () => now.getTime() }
  await runPrecheck({ ...opts, force: true })
  await runPrecheck({ ...opts, backfill: { sinceMs: now.getTime() - 86400000 } })
  assert.equal(readState(w.home, w.env).ownerAway.lastDigestDay, undefined)
  await runOwnerDigest({ ...w, botId: OTHER_ID })
  await runOwnerDigest({ ...w, now: new Date('2026-11-30T02:00:00Z') })
  assert.deepEqual(w.posts, [])
  await runPrecheck(opts)
  await runOwnerDigest(w)
  assert.deepEqual(w.posts, [{ botId: BOT_ID, payload: '1 decision waiting\n\nWeekly summary: 2 active goals\n• example\n• Learn about maps' }])
  await Promise.all([1, 2].map(() => runOwnerDigest({ ...w, now: new Date('2026-12-01T10:00:00Z') })))
  assert.equal(w.posts.length, 2)
  assert.equal(w.posts[1].payload, '1 decision waiting')
  await runOwnerDigest({ ...w, now: new Date('2026-12-07T10:00:00Z') })
  assert.match(w.posts[2].payload, /Weekly summary/)
})

test('a phone digest includes current delivered and eligible pending decisions only', async () => {
  const w = fixture()
  await approve(w)
  writeFileSync(join(w.home, 'MEMORY.md'), 'Atlas planning is parked.\n')
  updateState(w.home, state => ({
    ...state,
    goals: { maps: { status: 'active', muted: true } },
    inbox: {
      pending: { id: 'pending', status: 'pending', kind: 'idea', subject: 'Draw a map' },
      delivered: { id: 'delivered', status: 'delivered', kind: 'idea', subject: 'Choose a map' },
      muted: { id: 'muted', status: 'pending', kind: 'idea', goal: 'maps' },
      parked: { id: 'parked', status: 'pending', kind: 'idea', subject: 'Review Atlas planning' },
      posting: { id: 'posting', status: 'pending', kind: 'idea', posting: { item: 123 } },
      retry: { id: 'retry', status: 'pending', kind: 'idea', recoveryError: { retryAt: now.getTime() + 60000 } },
    },
  }), w.env)
  await runOwnerDigest(w)
  assert.match(w.posts[0].payload, /^2 decisions waiting\n/)
})

test('waking hours are checked again before claiming a digest slot and before posting', async () => {
  for (const expiresDuring of ['discovery', 'claim']) {
    const w = fixture()
    await approve(w)
    const awake = Date.parse('2026-11-30T19:59:59Z')
    const asleep = Date.parse('2026-11-30T20:00:00Z')
    let reads = 0
    const clock = () => ++reads === 1 && expiresDuring === 'claim' ? awake : asleep
    await runOwnerDigest({ ...w, now: new Date(awake), clock })
    assert.deepEqual(w.posts, [])
    assert.equal(readState(w.home, w.env).ownerAway.lastDigestDay, expiresDuring === 'claim' ? '2026-11-30' : undefined)
  }
})

test('discovery failures stay quiet and uncertain posts are not retried in the same day', async () => {
  const w = fixture()
  await approve(w)
  w.orca.commandSchema = async () => { throw new Error('unsupported') }
  await runOwnerDigest(w)
  assert.equal(readState(w.home, w.env).ownerAway.lastDigestDay, undefined)
  w.orca.commandSchema = async () => ({ commands: [postCommand] })
  let attempts = 0
  w.orca.postOwnerDigest = async () => { attempts++; throw new Error('unknown queue result') }
  await runOwnerDigest(w)
  await runOwnerDigest(w)
  assert.equal(attempts, 1)
})

test('the owner post pins the local bot and sends the payload only through stdin', async () => {
  const calls = []
  const orca = createOrca(async (args, options) => {
    calls.push({ args, options })
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: 'queued' } }) }
  })
  assert.equal((await orca.postOwnerDigest(BOT_ID, '0 decisions waiting')).status, 'queued')
  assert.deepEqual(calls, [{
    args: ['bot', 'post', '--to', 'owner', '--text-file', '-', '--bot', BOT_ID, '--environment', 'local', '--json'],
    options: { input: '0 decisions waiting', timeout: 10000 },
  }])
  const runner = execRunner(process.execPath)
  const output = await runner(['-e', 'process.stdin.pipe(process.stdout)'], { input: 'synthetic digest' })
  assert.equal(output.stdout, 'synthetic digest')
})

test('templates assign phone delivery to the precheck and setup to owner chat', () => {
  const template = rel => readFileSync(new URL(`../templates/${rel}`, import.meta.url), 'utf8')
  assert.match(template('jobs/inbox-delivery.md'), /precheck handles any approved phone digest/)
  assert.match(template('GOAL-CAPTURE.md'), /owner_away_setup/)
})
