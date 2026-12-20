import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, fakeWorld, fakeOrca, fakeSession } from './helpers.mjs'

async function setup(clock = () => new Date('2026-12-04T10:00:00Z')) {
  const w = fakeWorld()
  const orca = fakeOrca()
  const chat = fakeSession(w)
  const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock }).map(t => [t.name, t.handler]))
  tools.goal_search({ query: 'example goal' })
  const args = { title: 'Example goal', kind: 'project', outcome: 'Finish example work', item: 12 }
  const first = await tools.goal_create(args)
  return { ...w, orca, tools, args, first }
}

function postAsk(w) {
  const ask = w.orca.comment(12, w.first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-04T10:01:00Z' })
  ask.data.ask = { context: w.first.context, questions: [{ prompt: w.first.question, options: w.first.options.map(label => ({ label })) }] }
  return ask
}

test('the latest bound owner answer supersedes Not now, regardless of event order', async () => {
  const w = await setup(); const ask = postAsk(w)
  const deferred = w.orca.comment(12, 'Not now', { at: '2026-12-04T10:02:00Z' }); deferred.data.answers = ask.id
  assert.equal((await w.tools.goal_create(w.args)).needs_approval, true)
  const approved = w.orca.comment(12, 'Approve', { at: '2026-12-04T10:03:00Z' }); approved.data.answers = ask.id
  assert.ok((await w.tools.goal_create(w.args)).created)
})

for (const typed of [false, true]) test(`a newer attributed Not now holds an older approval (typed: ${typed})`, async () => {
  const w = await setup()
  const ask = postAsk(w)
  const older = w.orca.comment(12, typed ? w.first.phrase : 'Approve', { at: '2026-12-04T10:02:00Z' })
  if (!typed) older.data.answers = ask.id
  w.orca.comment(12, 'Not now', {
    at: '2026-12-04T10:03:00Z', actor: { kind: 'owner', person: { accountId: 'account-owner' } },
  }).data.answers = ask.id
  const call = w.orca.call
  let identityAvailable = false
  w.orca.call = async (args, options) => args[0] === 'auth'
    ? (identityAvailable ? { state: 'signed-in', userId: 'account-owner' } : null)
    : call(args, options)
  w.orca.state.itemStatuses[12] = 'in_progress'

  const pending = await w.tools.goal_create(w.args)
  assert.equal(pending.owner_identity_pending, true)
  assert.equal(pending.command, undefined)
  assert.equal(w.orca.state.itemStatuses[12], 'in_progress')

  identityAvailable = true
  const deferred = await w.tools.goal_create(w.args)
  assert.equal(deferred.created, undefined)
  assert.match(deferred.ask, /owner chose Not now/)
  assert.ok(!w.orca.calls.some(args => args.includes('--ask')))
})

test('a tied attributed Not now holds approval and wins after verification', async () => {
  const w = await setup()
  const ask = postAsk(w)
  const at = '2026-12-04T10:02:00.123Z'
  w.orca.comment(12, 'Approve', { at }).data.answers = ask.id
  w.orca.comment(12, 'Not now', {
    at, actor: { kind: 'owner', person: { accountId: 'account-owner' } },
  }).data.answers = ask.id
  const call = w.orca.call
  let status = null
  w.orca.call = async (args, options) => args[0] === 'auth' ? status : call(args, options)

  const pending = await w.tools.goal_create(w.args)
  assert.equal(pending.owner_identity_pending, true)
  assert.equal(pending.created, undefined)
  assert.equal(pending.command, undefined)

  status = { state: 'signed-in', userId: 'account-owner' }
  const deferred = await w.tools.goal_create(w.args)
  assert.equal(deferred.created, undefined)
  assert.match(deferred.ask, /owner chose Not now/)
})

test('approval scans more than fifty event pages, but refuses repeated cursors', async () => {
  const { itemEvents } = await import('../lib/approval.mjs')
  const cli = { itemShow: async (_item, after) => {
    const page = after ? Number(after) : 0
    return { item: { number: 1 }, events: [{ id: String(page) }], nextCursor: page < 60 ? String(page + 1) : null }
  } }
  assert.equal((await itemEvents(cli, 1)).length, 61)
  cli.itemShow = async () => ({ item: {}, events: [], nextCursor: 'same' })
  await assert.rejects(itemEvents(cli, 1), /pagination repeated/)
})

test('gated tools return an item ask with buttons and accept its owner-bound answer', async () => {
  const w = await setup()
  assert.match(w.first.command, /bot item set 12 --expected-version \d+ --status needs-you/)
  assert.deepEqual(w.first.options, ['Approve', 'Not now'])
  assert.equal(w.first.question, 'Approve this action?')
  w.orca.comment(12, 'Context without an ask', { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-04T10:00:30Z' })
  const ask = postAsk(w)
  const answer = w.orca.comment(12, 'Approve', { at: '2026-12-04T10:02:00Z' })
  answer.data.answers = ask.id
  assert.ok((await w.tools.goal_create(w.args)).created)
})

for (const invalid of ['bot', 'unbound', 'wrong-ask', 'not-now']) test(`item approval fails closed: ${invalid}`, async () => {
  const w = await setup()
  const ask = postAsk(w)
  const answer = w.orca.comment(12, invalid === 'not-now' ? 'Not now' : 'Approve', { actor: { kind: invalid === 'bot' ? 'bot' : 'owner' }, at: '2026-12-04T10:02:00Z' })
  if (invalid !== 'unbound') answer.data.answers = invalid === 'wrong-ask' ? 'other-event' : ask.id
  const result = await w.tools.goal_create(w.args)
  assert.equal(result.needs_approval, true)
  if (invalid === 'not-now') assert.equal(result.command, undefined)
})

test('a deferred button challenge still accepts its exact owner typed fallback', async () => {
  const w = await setup()
  const ask = postAsk(w)
  ask.data.ask.context += '\n  '
  const answer = w.orca.comment(12, 'Not now', { at: '2026-12-04T10:02:00Z' })
  answer.data.answers = ask.id
  assert.equal((await w.tools.goal_create(w.args)).needs_approval, true)
  w.orca.comment(12, w.first.phrase, { at: '2026-12-04T10:03:00Z' })
  assert.ok((await w.tools.goal_create(w.args)).created)
})

test('expiry explanation survives unrelated challenge pruning', async () => {
  let now = new Date('2026-12-04T10:00:00Z')
  const w = await setup(() => now)
  now = new Date(w.first.expires_at)
  const other = await w.tools.goal_create({ ...w.args, item: 13 })
  assert.equal(other.reason, undefined)
  w.orca.comment(12, w.first.phrase, { at: now })
  const next = await w.tools.goal_create(w.args)
  assert.ok(next.reason.includes(w.first.phrase.split(' ').at(-1)))
  assert.ok(next.reason.includes(w.first.expires_at))
  assert.notEqual(next.phrase, w.first.phrase)
})

test('expired item approval names the earlier code and requires a new owner answer', async () => {
  let now = new Date('2026-12-04T10:00:00Z')
  const w = await setup(() => now)
  assert.equal(w.first.expires_at, '2026-12-05T10:00:00.000Z')
  assert.ok(w.first.context.includes(w.first.expires_at))

  const ask = postAsk(w)
  now = new Date('2026-12-05T09:59:00Z')
  const pending = await w.tools.goal_create(w.args)
  assert.equal(pending.phrase, w.first.phrase)
  assert.equal(pending.expires_at, w.first.expires_at)

  now = new Date('2026-12-07T13:00:00Z')
  const lateAnswer = w.orca.comment(12, 'Approve', { at: now })
  lateAnswer.data.answers = ask.id
  const replacement = await w.tools.goal_create(w.args)
  assert.equal(replacement.needs_approval, true)
  assert.ok(replacement.command)
  assert.notEqual(replacement.phrase, w.first.phrase)
  assert.equal(replacement.expires_at, '2026-12-08T13:00:00.000Z')
  assert.ok(replacement.context.includes(replacement.expires_at))
  assert.ok(replacement.reason.includes(w.first.phrase.split(' ').at(-1)))
  assert.ok(replacement.reason.includes(w.first.expires_at))
  assert.match(replacement.reason, /The owner must approve again/)

  const newAsk = w.orca.comment(12, replacement.question, { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-07T13:01:00Z' })
  newAsk.data.ask = { context: replacement.context, questions: [{ prompt: replacement.question, options: replacement.options.map(label => ({ label })) }] }
  now = new Date('2026-12-07T13:03:00Z')
  assert.equal((await w.tools.goal_create(w.args)).phrase, replacement.phrase)
  const answer = w.orca.comment(12, 'Approve', { at: '2026-12-07T13:02:00Z' })
  answer.data.answers = newAsk.id
  assert.ok((await w.tools.goal_create(w.args)).created)
})

test('item approvals posted before the context showed expiry still work within the deadline', async () => {
  let now = new Date('2026-12-04T10:00:00Z')
  const w = await setup(() => now)
  const ask = postAsk(w)
  ask.data.ask.context = w.first.context.split('\n\nThis approval expires at ')[0]
  ask.data.ask.questions[0].prompt = `Approve this action (${w.first.phrase.split(' ').at(-1)})?`
  now = new Date('2026-12-04T10:06:00Z')
  const answer = w.orca.comment(12, 'Approve', { at: '2026-12-04T10:05:00Z' })
  answer.data.answers = ask.id
  assert.ok((await w.tools.goal_create(w.args)).created)
})

for (const accountId of ['example-member', 'slack:example-member']) {
  test(`owner-kind actor with person cannot use buttons or the typed fallback (${accountId})`, async () => {
    const w = await setup()
    const ask = postAsk(w)
    const actor = { kind: 'owner', person: { accountId, name: 'Example member' } }
    w.orca.comment(12, 'Approve', { actor, at: '2026-12-04T10:02:00Z' }).data.answers = ask.id
    w.orca.comment(12, w.first.phrase, { actor, at: '2026-12-04T10:03:00Z' })
    assert.equal((await w.tools.goal_create(w.args)).needs_approval, true)
    w.orca.comment(12, 'Approve', { at: '2026-12-04T10:04:00Z' }).data.answers = ask.id
    assert.ok((await w.tools.goal_create(w.args)).created)
  })
}

for (const reconcile of [false, true]) test(`chat-moved approval is restored with buttons (reconcile: ${reconcile})`, async () => {
  const w = await setup()
  const ask = postAsk(w)
  const now = new Date('2026-12-04T10:03:00Z')
  w.orca.state.now = now.getTime()
  w.orca.state.itemStatuses[12] = reconcile ? 'working' : 'in_progress'
  w.orca.comment(12, 'You said in chat: yes', { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-04T10:02:00Z' })
  w.orca.supportsFlag = async (_command, flag) => flag === 'recommended'
  if (reconcile) {
    const { recordInboxAnswers } = await import('../lib/inbox.mjs')
    await recordInboxAnswers({ ...w, now })
  } else {
    assert.equal((await w.tools.goal_create(w.args)).needs_approval, true)
  }
  assert.equal(w.orca.state.itemStatuses[12], 'needs-you')
  const posted = w.orca.state.items[12].at(-1)
  assert.notEqual(posted.id, ask.id)
  assert.match(posted.data.ask.context, /Use the buttons on this card/)
  const call = w.orca.calls.find(args => args[2] === 'set')
  assert.equal(call[call.indexOf('--recommended') + 1], '1')
  w.orca.comment(12, 'Approve', { at: '2026-12-04T10:04:00Z' }).data.answers = posted.id
  assert.ok((await w.tools.goal_create(w.args)).created)
})

for (const choice of ['Approve', 'Not now', 'typed phrase']) test(`unverified ${choice} survives approval restoration and retry`, async () => {
  const { restoreApprovalCards } = await import('../lib/approval.mjs')
  const now = new Date('2026-12-04T10:03:00Z')
  const w = await setup()
  const ask = postAsk(w)
  const reply = w.orca.comment(12, choice === 'typed phrase' ? w.first.phrase : choice, {
    at: '2026-12-04T10:02:00Z', actor: { kind: 'owner', person: { accountId: 'account-owner' } },
  })
  if (choice !== 'typed phrase') reply.data.answers = ask.id
  w.orca.state.itemStatuses[12] = 'in_progress'
  const call = w.orca.call
  let identityAvailable = false
  w.orca.call = async (args, options) => {
    if (args[0] !== 'auth') return call(args, options)
    if (!identityAvailable) throw new Error('Synthetic sign-in outage')
    return { state: 'signed-in', userId: 'account-owner' }
  }

  const restore = write => restoreApprovalCards(w.home, w.orca, w.env, +now, () => true, write)
  assert.deepEqual(await restore(false), { due: false, errors: [] })
  assert.deepEqual(await restore(true), { due: false, errors: [] })
  const pending = await w.tools.goal_create(w.args)
  assert.equal(pending.owner_identity_pending, true)
  assert.equal(pending.command, undefined)
  assert.equal(w.orca.state.itemStatuses[12], 'in_progress')
  assert.deepEqual(w.orca.state.items[12].filter(event => event.data?.ask).map(event => event.id), [ask.id])

  identityAvailable = true
  const resolved = await w.tools.goal_create(w.args)
  if (choice === 'Not now') {
    assert.equal(resolved.command, undefined)
    assert.match(resolved.ask, /owner chose Not now/)
  } else {
    assert.ok(resolved.created)
    const { readState } = await import('../lib/state.mjs')
    assert.equal(readState(w.home, w.env).goals['example-goal'].approvals.created.event, reply.id)
  }
  assert.ok(!w.orca.calls.some(args => args.includes('--ask')))
})

test('approval restoration runs after precheck and reports a refused item write', async () => {
  const { deliverInbox } = await import('../lib/inbox.mjs')
  const { runPrecheck } = await import('../lib/precheck.mjs')
  const w = await setup()
  postAsk(w)
  const now = new Date('2026-12-04T10:03:00Z')
  w.orca.state.itemStatuses[12] = 'in_progress'
  w.orca.state.now = +now
  w.orca.state.failOn = args => args[2] === 'set'
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now })).reason, 'unanswered item cards ready to restore')
  assert.ok(!w.orca.calls.some(args => args[2] === 'set'))
  assert.match((await deliverInbox({ ...w, now })).item_restore_error, /Could not restore approval item #12/)
  w.orca.state.failOn = null
  await deliverInbox({ ...w, now })
  assert.equal(w.orca.state.itemStatuses[12], 'needs-you')
})

test('a slow earlier approval cannot starve later approval cards', async t => {
  const { recordInboxAnswers } = await import('../lib/inbox.mjs')
  const w = await setup()
  postAsk(w)
  const next = await w.tools.goal_create({ ...w.args, item: 13 })
  const date = new Date('2026-12-04T10:03:00Z')
  const ask = w.orca.comment(13, next.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(+date - 60000) })
  ask.data.ask = { context: next.context, questions: [{ prompt: next.question, options: next.options.map(label => ({ label })) }] }
  w.orca.state.itemStatuses[13] = 'in_progress'
  w.orca.state.now = +date
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  const show = w.orca.itemShow
  w.orca.itemShow = async (item, after) => {
    if (item === 12) elapsed += 40
    return show(item, after)
  }
  await recordInboxAnswers({ ...w, now: date, budgetMs: 90 })
  assert.equal(w.orca.state.itemStatuses[13], 'in_progress')
  await recordInboxAnswers({ ...w, now: date, budgetMs: 90 })
  assert.equal(w.orca.state.itemStatuses[13], 'needs-you')
})

test('approval history read errors appear in precheck and delivery reports', async () => {
  const { deliverInbox } = await import('../lib/inbox.mjs')
  const { runPrecheck } = await import('../lib/precheck.mjs')
  const w = await setup()
  postAsk(w)
  const now = new Date('2026-12-04T10:03:00Z')
  w.orca.state.itemStatuses[12] = 'in_progress'
  w.orca.state.now = +now
  w.orca.state.itemError = 'Synthetic read outage'
  const precheck = await runPrecheck({ ...w, job: 'inbox-delivery', now })
  assert.equal(precheck.run, false)
  assert.match(readFileSync(join(w.home, precheck.report), 'utf8'), /Could not restore approval item #12.*Synthetic read outage/)
  const delivery = await deliverInbox({ ...w, now })
  assert.match(delivery.item_restore_error, /Could not restore approval item #12.*Synthetic read outage/)
  assert.match(readFileSync(join(w.home, delivery.report), 'utf8'), /Could not restore approval item #12.*Synthetic read outage/)
  assert.equal(w.orca.state.itemStatuses[12], 'in_progress')
  w.orca.state.itemError = null
  await deliverInbox({ ...w, now })
  assert.equal(w.orca.state.itemStatuses[12], 'needs-you')
})

test('only the trailing button guidance is omitted for legacy approval contexts', async () => {
  const { gate, ITEM_BUTTON_GUIDANCE } = await import('../lib/approval.mjs')
  const w = fakeWorld()
  const { env } = fakeSession(w)
  const orca = fakeOrca()
  const clock = () => new Date('2026-12-04T10:00:00Z')
  const args = {
    ...w, orca, env, clock, item: 7, verb: 'test', target: 'example',
    describe: `An item description.\n\n${ITEM_BUTTON_GUIDANCE}\n\nThe exact change to review.`,
    params: {},
  }
  const first = await gate(args)
  const suffix = `\n\n${ITEM_BUTTON_GUIDANCE}`
  const legacy = first.context.slice(0, -suffix.length)
  const truncated = first.context.slice(0, first.context.indexOf(suffix))
  function answer(context, offset) {
    const ask = orca.comment(7, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: +clock() + offset })
    ask.data.ask = { context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
    orca.comment(7, 'Approve', { at: +clock() + offset + 1 }).data.answers = ask.id
  }

  answer(truncated, 1)
  assert.equal((await gate(args)).approved, false)
  answer(legacy, 3)
  assert.equal((await gate(args)).approved, true)
})
