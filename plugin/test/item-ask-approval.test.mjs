import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, fakeWorld, fakeOrca, fakeSession } from './helpers.mjs'

async function setup() {
  const w = fakeWorld()
  const orca = fakeOrca()
  const chat = fakeSession(w)
  const tools = Object.fromEntries(allTools({ ...w, env: chat.env, orca, clock: () => new Date('2026-12-04T10:00:00') }).map(t => [t.name, t.handler]))
  tools.goal_search({ query: 'example goal' })
  const args = { title: 'Example goal', kind: 'project', outcome: 'Finish example work', item: 12 }
  const first = await tools.goal_create(args)
  return { ...w, orca, tools, args, first }
}

function postAsk(w) {
  const ask = w.orca.comment(12, w.first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-04T10:01:00' })
  ask.data.ask = { context: w.first.context, questions: [{ prompt: w.first.question, options: w.first.options.map(label => ({ label })) }] }
  return ask
}

test('the latest bound owner answer supersedes Not now, regardless of event order', async () => {
  const w = await setup(); const ask = postAsk(w)
  const deferred = w.orca.comment(12, 'Not now', { at: '2026-12-04T10:02:00' }); deferred.data.answers = ask.id
  assert.equal((await w.tools.goal_create(w.args)).needs_approval, true)
  const approved = w.orca.comment(12, 'Approve', { at: '2026-12-04T10:03:00' }); approved.data.answers = ask.id
  assert.ok((await w.tools.goal_create(w.args)).created)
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
  w.orca.comment(12, 'Context without an ask', { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-04T10:00:30' })
  const ask = postAsk(w)
  const answer = w.orca.comment(12, 'Approve', { at: '2026-12-04T10:02:00' })
  answer.data.answers = ask.id
  assert.ok((await w.tools.goal_create(w.args)).created)
})

for (const invalid of ['bot', 'unbound', 'wrong-ask', 'not-now']) test(`item approval fails closed: ${invalid}`, async () => {
  const w = await setup()
  const ask = postAsk(w)
  const answer = w.orca.comment(12, invalid === 'not-now' ? 'Not now' : 'Approve', { actor: { kind: invalid === 'bot' ? 'bot' : 'owner' }, at: '2026-12-04T10:02:00' })
  if (invalid !== 'unbound') answer.data.answers = invalid === 'wrong-ask' ? 'other-event' : ask.id
  const result = await w.tools.goal_create(w.args)
  assert.equal(result.needs_approval, true)
  if (invalid === 'not-now') assert.equal(result.command, undefined)
})

test('a deferred button challenge still accepts its exact owner typed fallback', async () => {
  const w = await setup()
  const ask = postAsk(w)
  ask.data.ask.context += '\n  '
  const answer = w.orca.comment(12, 'Not now', { at: '2026-12-04T10:02:00' })
  answer.data.answers = ask.id
  assert.equal((await w.tools.goal_create(w.args)).needs_approval, true)
  w.orca.comment(12, w.first.phrase, { at: '2026-12-04T10:03:00' })
  assert.ok((await w.tools.goal_create(w.args)).created)
})
