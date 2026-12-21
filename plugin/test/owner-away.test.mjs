import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, { readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply, applyUnenroll, plan } from '../lib/enroll.mjs'
import { writeInHome } from '../lib/files.mjs'
import { seedRetirementInbox } from '../lib/inbox.mjs'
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
  const session = fakeSession(w, { title })
  const env = { ...session.env, ORCA_AGENT_SESSION_ID: session.id }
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
  assert.match(readFileSync(join(w.home, 'mind/jobs/inbox-delivery.md'), 'utf8'), /After `run_report`, call `owner_away_deliver/)
  assert.equal((await w.tools.owner_away_status({})).digest_enabled, true)
  assert.equal(w.orca.state.automations.filter(row => row.name === 'orca-goals: inbox-delivery').length, 1)
  assert.equal(w.orca.state.automations.some(row => row.name.includes('digest')), false)
})

test('phone digests send counts and goal labels with one attempt per period', async () => {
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
  await runOwnerDigest(w)
  assert.deepEqual(w.posts, [{ botId: BOT_ID, payload: '1 decision waiting\n\nWeekly summary: 2 active goals\n• example\n• Learn about maps' }])
  await Promise.all([1, 2].map(() => runOwnerDigest({ ...w, now: new Date('2026-12-01T10:00:00Z') })))
  assert.equal(w.posts.length, 2)
  assert.equal(w.posts[1].payload, '1 decision waiting')
  await runOwnerDigest({ ...w, now: new Date('2026-12-07T10:00:00Z') })
  assert.match(w.posts[2].payload, /Weekly summary/)
})

test('prechecks never discover or send phone digests, including when delivery is ready', async () => {
  const w = fixture()
  await approve(w)
  let discovery = 0
  w.orca.commandSchema = async () => { discovery++; throw new Error('connector slow') }
  const opts = { ...w, job: 'inbox-delivery' }
  assert.equal((await runPrecheck({ ...opts, force: true })).run, false)
  assert.equal((await runPrecheck({ ...opts, backfill: { sinceMs: now.getTime() - 86400000 } })).run, false)
  assert.equal((await runPrecheck(opts)).reason, 'owner phone digest due')
  updateState(w.home, state => ({
    ...state,
    goals: { maps: { status: 'active' } },
    inbox: {
      pending: { id: 'pending', status: 'pending', kind: 'idea', goal: 'maps', subject: 'Draw a map', body: 'Try a new color.' },
    },
  }), w.env)
  assert.equal((await runPrecheck(opts)).reason, 'owner decisions ready for delivery')
  assert.equal(discovery, 0)
  assert.deepEqual(w.posts, [])
  assert.equal(readState(w.home, w.env).ownerAway.lastDigestDay, undefined)
})

test('only a live scheduled Inbox delivery run can invoke phone delivery', async () => {
  const w = fixture()
  await approve(w)
  const automationId = 'inbox-job'
  const chatSessionId = 'delivery-session'
  w.orca.state.automations = [{ id: automationId, name: 'orca-goals: inbox-delivery', bot: { botId: BOT_ID } }]
  w.env.ORCA_AGENT_SESSION_ID = chatSessionId
  const active = { automationId, chatSessionId, status: 'dispatched', trigger: 'scheduled' }
  for (const row of [{ ...active, trigger: 'manual' }, { ...active, status: 'completed' }, { ...active, chatSessionId: 'another-session' }]) {
    w.orca.automationRuns = async () => [row]
    assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: false })
  }
  assert.deepEqual(w.posts, [])
  w.orca.automationRuns = async () => [active]
  assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: true })
  assert.match(w.posts[0].payload, /^0 decisions waiting/)
  assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: false })
  assert.equal(w.posts.length, 1)
})

test('a phone digest includes current delivered and eligible pending decisions only', async () => {
  const w = fixture()
  await approve(w)
  writeFileSync(join(w.home, 'MEMORY.md'), 'Atlas planning is parked.\n')
  updateState(w.home, state => ({
    ...state,
    goals: { maps: { status: 'active' }, atlas: { status: 'active', muted: true } },
    inbox: {
      pending: { id: 'pending', status: 'pending', kind: 'idea', goal: 'maps', subject: 'Draw a map' },
      delivered: { id: 'delivered', status: 'delivered', kind: 'idea', goal: 'maps', subject: 'Choose a map' },
      muted: { id: 'muted', status: 'pending', kind: 'idea', goal: 'atlas' },
      parked: { id: 'parked', status: 'pending', kind: 'idea', goal: 'maps', subject: 'Review Atlas planning' },
      posting: { id: 'posting', status: 'pending', kind: 'idea', goal: 'maps', posting: { item: 123 } },
      retry: { id: 'retry', status: 'pending', kind: 'idea', goal: 'maps', recoveryError: { retryAt: now.getTime() + 60000 } },
    },
  }), w.env)
  await runOwnerDigest(w)
  assert.match(w.posts[0].payload, /^2 decisions waiting\n/)
})

test('a zero delivery limit excludes pending ordinary cards but keeps pending approvals', async () => {
  const w = fixture()
  await approve(w)
  const doc = '---\ntitle: Draw maps\nretire_after_no_change: 1\n---\n'
  writeInHome(w.home, 'goals/maps/GOAL.md', doc, w.env)
  updateState(w.home, state => ({
    ...state,
    deliveryPolicy: { ...state.deliveryPolicy, limit: 0 },
    goals: { maps: {
      status: 'active', title: 'Draw maps', checkin: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
      retirementEpoch: 1, quietCadences: 1, quietGoalHash: createHash('sha256').update(doc).digest('hex'),
    } },
    inbox: { pending: { id: 'pending', status: 'pending', kind: 'idea', goal: 'maps' } },
  }), w.env)

  await runOwnerDigest(w)
  assert.match(w.posts[0].payload, /^0 decisions waiting\n/)
  const next = new Date('2026-12-01T10:00:00Z')
  await runOwnerDigest({ ...w, now: next })
  assert.equal(w.posts.length, 1)

  seedRetirementInbox(w.home, w.env, next)
  await runOwnerDigest({ ...w, now: next })
  assert.equal(w.posts[1].payload, '1 decision waiting')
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
    const { lastDigestDay, lastSummaryWeek } = readState(w.home, w.env).ownerAway
    assert.equal(lastDigestDay, undefined)
    assert.equal(lastSummaryWeek, undefined)
    await runOwnerDigest({ ...w, now: new Date('2026-12-01T10:00:00Z') })
    assert.match(w.posts[0].payload, /Weekly summary/)
  }
})

test('an aborted digest leaves a newer day claim intact', async () => {
  const w = fixture()
  await approve(w)
  let reads = 0
  const clock = () => {
    if (++reads === 1) return now.getTime()
    updateState(w.home, state => ({
      ...state, ownerAway: { ...state.ownerAway, lastDigestDay: '2026-12-01', digestDayClaim: 'newer-claim' },
    }), w.env)
    return Date.parse('2026-11-30T20:00:00Z')
  }
  await runOwnerDigest({ ...w, clock })
  assert.deepEqual(w.posts, [])
  const away = readState(w.home, w.env).ownerAway
  assert.equal(away.lastDigestDay, '2026-12-01')
  assert.equal(away.digestDayClaim, 'newer-claim')
  assert.equal(away.lastSummaryWeek, undefined)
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
  assert.equal(attempts, 0)
  const later = { ...w, now: new Date(+now + 30 * 60000) }
  await runOwnerDigest(later)
  await runOwnerDigest(later)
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

test('templates schedule phone delivery after the run report and setup in owner chat', () => {
  const template = rel => readFileSync(new URL(`../templates/${rel}`, import.meta.url), 'utf8')
  assert.match(template('jobs/inbox-delivery.md'), /After `run_report`, call `owner_away_deliver/)
  assert.match(template('GOAL-CAPTURE.md'), /owner_away_setup/)
})

for (const failure of ['automation discovery', 'run history']) test(`digest-only prechecks back off after failed ${failure}`, async () => {
  const w = fixture()
  await approve(w)
  const automationId = 'inbox-job'
  const chatSessionId = w.env.ORCA_AGENT_SESSION_ID
  w.orca.state.automations = [{ id: automationId, name: 'orca-goals: inbox-delivery', bot: { botId: BOT_ID } }]
  const originalList = w.orca.listAutomations.bind(w.orca)
  let attempts = 0
  if (failure === 'automation discovery') {
    w.orca.listAutomations = async () => {
      attempts++
      throw new Error('Discovery unavailable')
    }
  } else w.orca.automationRuns = async () => {
    attempts++
    throw new Error('History unavailable')
  }
  assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: false })
  assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: false })
  assert.equal(attempts, 1)
  assert.equal(w.posts.length, 0)
  w.orca.listAutomations = originalList
  const precheck = { ...w, job: 'inbox-delivery' }
  assert.equal((await runPrecheck({ ...precheck, now: new Date(+now + 60000) })).run, false)
  const later = new Date(+now + 30 * 60000)
  assert.equal((await runPrecheck({ ...precheck, now: later })).reason, 'owner phone digest due')
  w.orca.automationRuns = async () => [{ automationId, chatSessionId, trigger: 'scheduled', status: 'dispatched' }]
  const deliver = allTools({ ...w, clock: () => later }).find(tool => tool.name === 'owner_away_deliver')
  assert.deepEqual(await deliver.handler({}), { checked: true })
  assert.equal(w.posts.length, 1)
})

for (const weekly of [false, true]) test(`a ${weekly ? 'weekly' : 'daily'} digest scans memory only to check and claim a due send`, async t => {
  const w = fixture()
  await approve(w)
  const automationId = 'inbox-job'
  w.orca.state.automations = [{ id: automationId, name: 'orca-goals: inbox-delivery', bot: { botId: BOT_ID } }]
  w.orca.automationRuns = async () => [{
    automationId, chatSessionId: w.env.ORCA_AGENT_SESSION_ID, trigger: 'scheduled', status: 'dispatched',
  }]
  updateState(w.home, state => ({
    ...state, ownerAway: { ...state.ownerAway, lastSummaryWeek: weekly ? undefined : '2026-11-30' },
    inbox: { pending: { id: 'pending', status: 'pending', kind: 'repair', subject: 'Check a fixture' } },
  }), w.env)
  let scans = 0
  const read = fs.readFileSync
  t.mock.method(fs, 'readFileSync', (path, ...args) => {
    if (path === join(w.home, 'MEMORY.md')) scans++
    return read(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: true })
    assert.equal(scans, weekly ? 1 : 2)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('an empty daily digest skips discovery and does not delay a later decision', async () => {
  const w = fixture()
  await approve(w)
  const automationId = 'inbox-job'
  const job = { id: automationId, name: 'orca-goals: inbox-delivery', bot: { botId: BOT_ID } }
  let discovery = 0
  w.orca.listAutomations = async () => {
    if (++discovery === 1) throw new Error('Discovery unavailable')
    return [job]
  }
  updateState(w.home, state => ({
    ...state, ownerAway: { ...state.ownerAway, lastSummaryWeek: '2026-11-30' },
  }), w.env)
  assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: false })
  assert.equal(discovery, 0)
  assert.equal(readState(w.home, w.env).ownerAway.discoveryRetry, undefined)

  updateState(w.home, state => ({
    ...state, inbox: { pending: { id: 'pending', status: 'pending', kind: 'repair', subject: 'Check a fixture' } },
  }), w.env)
  w.orca.listAutomations = async () => { discovery++; return [job] }
  w.orca.automationRuns = async () => [{
    automationId, chatSessionId: w.env.ORCA_AGENT_SESSION_ID, trigger: 'scheduled', status: 'dispatched',
  }]
  assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: true })
  assert.equal(discovery, 1)
  assert.equal(w.posts[0].payload, '1 decision waiting')
})

test('a discovery failure does not back off a daily digest whose decision was withdrawn', async () => {
  const w = fixture()
  await approve(w)
  updateState(w.home, state => ({
    ...state, ownerAway: { ...state.ownerAway, lastSummaryWeek: '2026-11-30' },
    inbox: { pending: { id: 'pending', status: 'pending', kind: 'repair', subject: 'Check a fixture' } },
  }), w.env)
  w.orca.listAutomations = async () => {
    updateState(w.home, state => ({ ...state, inbox: {} }), w.env)
    throw new Error('Discovery unavailable')
  }
  assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: false })
  assert.equal(readState(w.home, w.env).ownerAway.discoveryRetry, undefined)
  assert.deepEqual(w.posts, [])
})

test('a digest claim honors memory holds added during discovery', async () => {
  const w = fixture()
  await approve(w)
  const automationId = 'inbox-job'
  updateState(w.home, state => ({
    ...state, ownerAway: { ...state.ownerAway, lastSummaryWeek: '2026-11-30' },
    goals: { maps: { status: 'active' } },
    inbox: { pending: { id: 'pending', status: 'pending', kind: 'idea', goal: 'maps', subject: 'Review atlas planning' } },
  }), w.env)
  let discovery = 0
  w.orca.listAutomations = async () => {
    discovery++
    writeFileSync(join(w.home, 'MEMORY.md'), 'Atlas planning is parked.\n')
    return [{ id: automationId, name: 'orca-goals: inbox-delivery', bot: { botId: BOT_ID } }]
  }
  w.orca.automationRuns = async () => [{
    automationId, chatSessionId: w.env.ORCA_AGENT_SESSION_ID, trigger: 'scheduled', status: 'dispatched',
  }]
  assert.deepEqual(await w.tools.owner_away_deliver({}), { checked: false })
  assert.equal(discovery, 1)
  assert.deepEqual(w.posts, [])
  assert.equal(readState(w.home, w.env).ownerAway.lastDigestDay, undefined)
})
