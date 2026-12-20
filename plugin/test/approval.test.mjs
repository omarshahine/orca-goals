// the owner's approval comes only from an Orca item event whose actor Orca set to
// the owner (lib/approval.mjs). The orca CLI is mocked: `orca bot item show
// <n> --json` returns { item, events, nextCursor }.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createOrca } from '../lib/orca.mjs'
import { gate, goalReview } from '../lib/approval.mjs'
import { readState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { fakeOrca, fakeSession, fakeWorld } from './helpers.mjs'

const clock = () => new Date('2026-11-30T10:00:00')
const SLUG = 'learn-swift'
const ITEM = 75
const goal = { title: 'Learn Swift', slug: SLUG, kind: 'learning', outcome: 'Ship it.', item: ITEM }

function world(orca = fakeOrca()) {
  const w = fakeWorld()
  const chat = fakeSession(w)
  const t = Object.fromEntries(allTools({ bot: w.bot, home: w.home, env: chat.env, clock, session: {}, nodePath: '/usr/local/bin/node', orca }).map((x) => [x.name, x.handler]))
  t.goal_search({ query: 'swift' })
  return { ...w, orca, chat, t }
}

async function challenge(w) {
  const first = await w.t.goal_create(goal)
  assert.equal(first.needs_approval, true)
  assert.match(first.phrase, new RegExp(`^approve goal ${SLUG} [A-Z0-9]{6}$`))
  assert.match(first.ask, /comment on item #75/)
  return first.phrase
}

const created = (w) => existsSync(join(w.home, 'goals', SLUG))

test('an unanswered closed legacy review requires a new item and fresh approval', async () => {
  const w = world()
  const args = { home: w.home, env: w.chat.env, orca: w.orca, clock, verb: 'close', target: SLUG, describe: 'Close the goal.' }
  const legacyParams = { reason: 'Finished' }
  const old = await gate({ ...args, item: ITEM, params: legacyParams })
  const other = await gate({ ...args, item: ITEM, params: { reason: 'Paused' } })
  w.orca.state.itemStatuses[ITEM] = 'done'
  const review = () => goalReview({ ...args, legacyItem: ITEM, legacyParams, params: { ...legacyParams, revision: 2 }, title: 'Review closure' })
  const fresh = await review()
  assert.equal(fresh.approved, false)
  assert.notEqual(fresh.item, ITEM)
  assert.notEqual(fresh.phrase, old.phrase)
  const pending = Object.values(readState(w.home, w.chat.env).approvals)
  assert.deepEqual(pending.map(a => a.phrase).sort(), [other.phrase, fresh.phrase].sort())
  w.orca.comment(fresh.item, old.phrase, { at: '2026-11-30T10:01:00' })
  assert.equal((await review()).approved, false)
  w.orca.comment(fresh.item, fresh.phrase, { at: '2026-11-30T10:02:00' })
  assert.equal((await review()).approved, true)
})

test("an owner comment on the item, after the challenge, with the phrase approves; the event id is recorded", async () => {
  const w = world()
  const phrase = await challenge(w)
  assert.equal(created(w), false)
  // Surrounding whitespace is fine; the phrase is still the whole reply.
  const e = w.orca.comment(ITEM, `  ${phrase}\n`)
  const r = await w.t.goal_create(goal)
  assert.equal(r.created, `goals/${SLUG}/`)
  const ev = readState(w.home).goals[SLUG].approvals.created
  assert.deepEqual([ev.event, ev.item, ev.phrase], [e.id, ITEM, phrase])
  assert.match(readFileSync(join(w.home, 'goals', SLUG, 'STATUS.md'), 'utf8'), new RegExp(`the owner's comment ${e.id} on item #75`))
  assert.ok(w.orca.calls.some((c) => c.join(' ') === `bot item show ${ITEM}`))
})

test('the typed phrase requires the host owner account when the event carries a person', async () => {
  const w = world()
  const originalCall = w.orca.call
  let status
  w.orca.call = async args => args[0] === 'auth' ? status : originalCall(args)
  const phrase = await challenge(w)
  w.orca.comment(ITEM, phrase, { actor: { kind: 'owner', person: { accountId: 'account-owner' } } })
  assert.equal((await w.t.goal_create(goal)).needs_approval, true)
  status = { state: 'signed-in', userId: 'account-member' }
  assert.equal((await w.t.goal_create(goal)).needs_approval, true)
  status = { state: 'signed-in', userId: 'account-owner' }
  assert.equal((await w.t.goal_create(goal)).created, `goals/${SLUG}/`)
})

test('an "answered" owner event also approves', async () => {
  const w = world()
  const phrase = await challenge(w)
  w.orca.comment(ITEM, phrase, { kind: 'answered' })
  assert.equal((await w.t.goal_create(goal)).created, `goals/${SLUG}/`)
})

for (const [name, add] of [
  ['a bot comment with the phrase', (o, p) => o.comment(ITEM, p, { actor: { kind: 'bot', botId: 'b1', chatId: 'c1' } })],
  ['a worker or unknown actor', (o, p) => o.comment(ITEM, p, { actor: { kind: 'worker' } })],
  ['an event with no actor', (o, p) => (o.comment(ITEM, p).actor = undefined, o.state.items[ITEM].at(-1).actor = undefined)],
  ['an owner comment older than the challenge', (o, p) => o.comment(ITEM, p, { at: '2026-11-30T09:59:00' })],
  ['an owner comment with another phrase', (o, p) => o.comment(ITEM, p.replace(/[A-Z0-9]{6}$/, 'ZZZZZZ'))],
  ['an owner status change, not a comment', (o, p) => o.comment(ITEM, p, { kind: 'status_changed' })],
  ['an owner comment on another item', (o, p) => o.comment(76, p)],
  // R3 P1: the phrase must be the complete reply, case and all.
  ['an owner refusal that quotes the phrase', (o, p) => o.comment(ITEM, `No, do not "${p}".`)],
  ['an owner comment that negates the phrase', (o, p) => o.comment(ITEM, `don't ${p}`)],
  ['an owner comment with the phrase and more words', (o, p) => o.comment(ITEM, `Yes. ${p}`)],
  ['an owner comment with the phrase in another case', (o, p) => o.comment(ITEM, p.toLowerCase())],
  ['an owner comment with the phrase on a line of a longer reply', (o, p) => o.comment(ITEM, `${p}\nWait, actually no.`)],
]) {
  test(`${name} does not approve`, async () => {
    const w = world()
    const phrase = await challenge(w)
    add(w.orca, phrase)
    const r = await w.t.goal_create(goal)
    assert.equal(r.needs_approval, true)
    assert.equal(r.phrase, phrase)
    assert.equal(created(w), false)
  })
}

test('a CLI error fails closed, at the challenge and at the check', async () => {
  const w = world()
  w.orca.state.itemError = 'orca is not running'
  await assert.rejects(w.t.goal_create(goal), /could not read item #75/)
  assert.deepEqual(readState(w.home).approvals || {}, {})
  w.orca.state.itemError = null
  const phrase = await challenge(w)
  w.orca.comment(ITEM, phrase)
  w.orca.state.itemError = 'timed out'
  await assert.rejects(w.t.goal_create(goal), /could not read item #75/)
  assert.equal(created(w), false)
})

test('a missing item, or a CLI that prints no JSON, fails closed', async () => {
  const w = world()
  w.orca.state.missingItems.add(String(ITEM))
  await assert.rejects(w.t.goal_create(goal), /could not read item #75/)
  const broken = createOrca(async () => ({ code: 1, stdout: 'not json', stderr: '' }))
  const w2 = world(broken)
  await assert.rejects(w2.t.goal_create(goal), /could not read item #75/)
  const empty = createOrca(async () => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { events: [] } }), stderr: '' }))
  const w3 = world(empty)
  await assert.rejects(w3.t.goal_create(goal), /no readable events/)
})

test('the owner comment is found on a later page (nextCursor)', async () => {
  const w = world()
  const phrase = await challenge(w)
  for (let i = 0; i < 5; i++) w.orca.comment(ITEM, `note ${i}`)
  w.orca.comment(ITEM, phrase)
  assert.equal((await w.t.goal_create(goal)).created, `goals/${SLUG}/`)
  assert.ok(w.orca.calls.some((c) => c.includes('--after')))
})

test('an approval is used once; changed arguments need a new one', async () => {
  const w = world()
  const phrase = await challenge(w)
  w.orca.comment(ITEM, phrase)
  assert.equal((await w.t.goal_create({ ...goal, outcome: 'Something else.' })).needs_approval, true)
  assert.equal((await w.t.goal_create(goal)).created, `goals/${SLUG}/`)
  assert.equal(Object.values(readState(w.home).approvals).some((a) => a.phrase === phrase), false)
})

test('every gated tool needs an item number', async () => {
  const w = world()
  await assert.rejects(w.t.goal_create({ ...goal, item: undefined }), /item/)
  await assert.rejects(w.t.lead_decide({ id: 'x', decision: 'no' }), /no lead|item/)
})

test("the CLI is Orca's own bot CLI when the session names one", async () => {
  const { findOrca } = await import('../lib/orca.mjs')
  assert.equal(findOrca({ ORCA_CLI_COMMAND: process.execPath }), process.execPath)
  assert.equal(findOrca({ ORCA_GOALS_ORCA_BIN: '/x/orca', ORCA_CLI_COMMAND: process.execPath }), '/x/orca')
  assert.notEqual(findOrca({ ORCA_CLI_COMMAND: 'relative/orca' }), 'relative/orca')
})
