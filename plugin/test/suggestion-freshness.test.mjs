import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliverInbox, enqueueDecision, enqueueLead, resolveDecision } from '../lib/inbox.mjs'
import { writeIdeas } from '../lib/ideas.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { fakeWorld, fakeOrca } from './helpers.mjs'

const day = 86400000
const start = new Date('2026-12-05T10:00:00Z')
const date = days => new Date(start.getTime() + days * day)
const idea = {
  title: 'Add a release checklist',
  why_now: 'You review releases every week.',
  expected_value: 'You can reuse the same checks.',
  evidence: ['You repeated the checks [chat:example 2026-12-04]'],
}
function world() {
  const w = { ...fakeWorld(), orca: fakeOrca() }
  w.orca.state.now = start.getTime()
  updateState(w.home, s => ({ ...s, deliveryPolicy: { timezone: 'UTC' } }), w.env)
  return w
}
const write = (w, input = idea, now = start) => writeIdeas(w.home, { ideas: [input] }, w.env, now).ideas[0]
const askCount = w => w.orca.calls.filter(args => args.includes('--ask')).length
const state = w => readState(w.home, w.env)
async function delivery(w, now = start) {
  w.orca.state.now = now.getTime()
  return deliverInbox({ ...w, now })
}

for (const field of ['title', 'why_now', 'expected_value', 'evidence']) {
  test(`third-person wording in ${field} cannot create an item or post an ask`, async () => {
    const w = world()
    const text = 'The **owner** asked for a checklist'
    const card = write(w, { ...idea, [field]: field === 'evidence' ? [`${text} [chat:example 2026-12-04]`] : text })
    const result = await delivery(w)
    assert.equal(result.status, 'hold')
    assert.match(result.deferred[0].reason, /second person/)
    assert.match(readFileSync(join(w.home, result.report), 'utf8'), /Use second person/)
    assert.equal(state(w).inbox[card.decision].status, 'closed')
    assert.equal(w.orca.calls.some(args => args[2] === 'add'), false)
    assert.equal(askCount(w), 0)
  })
}

for (const [kind, reason] of [
  ['open item', /already tracks/],
  ['completed item', /recently completed/],
  ['memory rule', /MEMORY.md/],
  ['recent work', /Recent work/],
  ['old item', null],
  ['failed work', null],
]) {
  test(`freshness check handles ${kind} with explicit matching evidence`, async () => {
    const w = world()
    const card = write(w)
    if (kind.endsWith('item')) {
      const call = w.orca.call.bind(w.orca)
      w.orca.call = async args => {
        if (args[2] !== 'list' || args.includes('--link')) return call(args)
        const closed = args.includes('done')
        const match = closed === (kind !== 'open item')
        return { items: match ? [{
          number: 21, title: idea.title, status: closed ? 'done' : 'in-progress',
          updatedAt: date(kind === 'old item' ? -31 : -1).getTime(),
        }] : [] }
      }
    }
    if (kind === 'memory rule') writeFileSync(join(w.home, 'MEMORY.md'), '- 2026-12-04 Rule: add a release checklist.\n')
    if (kind.endsWith('work')) updateState(w.home, s => ({
      ...s, workEvidence: { recent: {
        id: 'recent', date: '2026-12-04', observedAt: date(-1).getTime(), provenance: 'bot-outcome',
        summary: kind === 'failed work' ? 'Failed to add a release checklist.' : 'Implemented a release checklist.',
      } },
    }), w.env)
    const result = await delivery(w)
    if (reason) {
      assert.equal(result.status, 'hold')
      assert.match(result.deferred[0].reason, reason)
      assert.match(readFileSync(join(w.home, result.report), 'utf8'), reason)
      assert.equal(askCount(w), 0)
    } else {
      assert.equal(result.id, card.decision)
      assert.equal(askCount(w), 1)
    }
  })
}

test('a skipped higher priority suggestion does not spend the delivery allowance', async () => {
  const w = world()
  enqueueDecision(w.home, { kind: 'lead', subject: 'The owner wants a checklist', body: 'Old wording.' }, w.env, start)
  const card = write(w)
  const result = await delivery(w)
  assert.equal(result.id, card.decision)
  assert.equal(result.deferred.length, 1)
  assert.equal(askCount(w), 1)
  const asked = w.orca.state.items[result.item].find(e => e.id === result.askEvent)
  assert.match(asked.data.ask.context, /You review releases every week/)
})

test('an Idea closes at seven days, and only a newer cited source creates a new card', async () => {
  const w = world()
  const original = write(w)
  const posted = await delivery(w)
  await delivery(w, new Date(date(7).getTime() - 1))
  assert.equal(w.orca.state.itemStatuses[posted.item], 'needs-you')
  await delivery(w, date(7))
  await delivery(w, date(8))
  assert.equal(state(w).inbox[original.decision].status, 'expired')
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
  const closes = w.orca.calls.filter(args => args[2] === 'set' && args.includes('done'))
  assert.equal(closes.length, 1)
  assert.match(closes[0][closes[0].indexOf('--comment') + 1], /you did not answer/)
  for (const evidence of [idea.evidence, ['A different old source [chat:different 2026-12-03]'], ['No source date [item:25]']]) {
    const repeated = write(w, { ...idea, evidence }, date(8))
    assert.equal(repeated.decision, original.decision)
    assert.equal(repeated.status, 'expired')
  }
  const revisedIdea = { ...idea, evidence: ['A second release needs it [chat:different 2026-12-12]'] }
  const revised = write(w, revisedIdea, date(8))
  assert.notEqual(revised.decision, original.decision)
  assert.equal((await delivery(w, date(8))).id, revised.decision)
  assert.equal(write(w, revisedIdea, date(8)).decision, revised.decision)
  assert.equal(askCount(w), 2)
})

for (const timely of [true, false]) {
  test(`an answer ${timely ? 'before' : 'after'} the configured deadline is handled against the original ask`, async () => {
    const w = world()
    updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, unansweredDays: 2 } }), w.env)
    const card = write(w)
    const posted = await delivery(w)
    w.orca.comment(posted.item, 'No', { at: new Date(date(2).getTime() + (timely ? -1 : 1)).toISOString() }).data.answers = posted.askEvent
    const result = await resolveDecision({ ...w, id: card.decision, now: date(3) })
    assert.equal(result.status, timely ? 'rejected' : 'expired')
    assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
  })
}

test('changed lead text alone cannot revive its retired suggestion', async () => {
  const w = world()
  const lead = { id: 'release-review', statement: 'You could review releases weekly', kind: 'project', confidence: 'high',
    evidence: idea.evidence, confirmIf: 'Repeated checks', rejectIf: 'One-off', status: 'open' }
  const save = (lead, now) => {
    updateState(w.home, s => ({ ...s, leads: { [lead.id]: lead } }), w.env)
    return enqueueLead(w.home, lead, w.env, now)
  }
  const card = save(lead, start)
  assert.equal((await delivery(w)).id, card.id)
  await delivery(w, date(7))
  assert.equal(state(w).inbox[card.id].status, 'expired')
  const revised = { ...lead, statement: 'You could review release checks weekly' }
  assert.equal(save(revised, date(8)).id, card.id)
  assert.equal((await delivery(w, date(8))).status, 'hold')
  const fresh = save({ ...revised, evidence: ['You repeated the checks [chat:second 2026-12-12]'] }, date(8))
  assert.notEqual(fresh.id, card.id)
  assert.equal((await delivery(w, date(8))).id, fresh.id)
})

test('a skill draft needs newer work evidence after its card retires', async () => {
  const w = world()
  const draft = { name: 'release-review', description: 'Review saved release checks.',
    markdown: '# Review releases\n\nRead saved results. Report changes and cite the result.',
    evidence: ['2026-12-03 reviewed checks [chat:first 2026-12-03]', '2026-12-04 reviewed checks [chat:second 2026-12-04]'] }
  const draftTool = now => allTools({ ...w, clock: () => now }).find(tool => tool.name === 'skill_draft').handler
  const card = draftTool(start)(draft)
  assert.equal((await delivery(w)).id, card.decision)
  await delivery(w, date(7))
  assert.equal(state(w).inbox[card.decision].status, 'expired')
  assert.equal(draftTool(date(8))(draft).decision, card.decision)
  const fresh = { ...draft, evidence: [...draft.evidence, '2026-12-12 reviewed checks [chat:third 2026-12-12]'] }
  const revision = draftTool(date(8))(fresh)
  assert.notEqual(revision.decision, card.decision)
  assert.equal((await delivery(w, date(8))).id, revision.decision)
  assert.equal(draftTool(date(8))(fresh).decision, revision.decision)
})
