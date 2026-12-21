import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { seedDecisionInbox } from '../lib/tools/inbox.mjs'
import { deliverInbox, enqueueDecision, enqueueLead, recordInboxAnswers, resolveDecision } from '../lib/inbox.mjs'
import { fsOps } from '../lib/platform.mjs'
import { writeIdeas } from '../lib/ideas.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { fakeWorld, fakeOrca, fakeSession } from './helpers.mjs'

const day = 86400000
const start = new Date('2026-12-05T10:00:00Z')
const date = days => new Date(start.getTime() + days * day)
const idea = {
  title: 'Add a release checklist',
  goal: 'fixture',
  why_now: 'You review releases every week.',
  expected_value: 'You can reuse the same checks.',
  evidence: ['You repeated the checks [chat:example 2026-12-04]'],
}
function world() {
  const w = { ...fakeWorld(), orca: fakeOrca() }
  w.orca.state.now = start.getTime()
  updateState(w.home, s => ({ ...s, goals: { fixture: { status: 'active' } }, deliveryPolicy: { timezone: 'UTC' } }), w.env)
  return w
}
const write = (w, input = idea, now = start) => writeIdeas(w.home, { ideas: [input] }, w.env, now).ideas[0]
const askCount = w => w.orca.calls.filter(args => args.includes('--ask')).length
const state = w => readState(w.home, w.env)
async function delivery(w, now = start) {
  w.orca.state.now = now.getTime()
  return deliverInbox({ ...w, now })
}

for (const field of ['title', 'why_now', 'expected_value']) {
  test(`Idea wording in ${field} is rejected before saving and can be corrected`, async () => {
    const w = world()
    assert.throws(() => write(w, { ...idea, [field]: 'The **owner** asked for a checklist' }), /address the reader as “you”/)
    assert.equal(Object.keys(state(w).inbox || {}).length, 0)
    assert.equal((await delivery(w)).status, 'hold')
    const card = write(w)
    assert.equal((await delivery(w)).id, card.decision)
  })
}

test('quoted evidence keeps its original wording and the Idea still delivers', async () => {
  const w = world()
  const evidence = '“The owner asked for a checklist” [chat:example 2026-12-04]'
  const card = write(w, { ...idea, evidence: [evidence] })
  const result = await delivery(w)
  assert.equal(result.id, card.decision)
  const add = w.orca.calls.find(args => args[2] === 'add')
  assert.ok(readFileSync(add[add.indexOf('--description-file') + 1], 'utf8').includes(evidence))
})

test('saved cards with legacy wording still deliver with their original question', async () => {
  const w = world()
  const card = enqueueDecision(w.home, { kind: 'lead', subject: 'The owner wants a checklist', body: 'Old wording.' }, w.env, start)
  const result = await delivery(w)
  assert.equal(result.id, card.id)
  assert.match(result.warnings[0], /original wording was preserved/)
  assert.match(w.orca.calls.find(args => args.includes('--ask')).join(' '), /The owner wants a checklist/)
})

test('an approval to stop a goal still delivers with a legacy goal title', async () => {
  const w = world()
  const title = 'Help the owner review releases'
  const doc = `---\ntitle: ${title}\nretire_after_no_change: 1\n---\nExample.\n`
  mkdirSync(join(w.home, 'goals/release'), { recursive: true })
  writeFileSync(join(w.home, 'goals/release/GOAL.md'), doc)
  updateState(w.home, s => ({ ...s, goals: { release: { title, status: 'active', checkin: 'daily', quietCadences: 1,
    quietGoalHash: createHash('sha256').update(doc).digest('hex') } } }), w.env)
  const result = await delivery(w)
  assert.equal(result.status, 'delivered')
  assert.equal(state(w).inbox[result.id].kind, 'retirement')
  assert.ok(w.orca.calls.some(args => args.includes('--ask') && args.includes('Approve')))
})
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
        const closed = kind !== 'open item'
        const match = args.includes('--all')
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
  writeFileSync(join(w.home, 'MEMORY.md'), 'Rule: Review release notes.\n')
  enqueueDecision(w.home, { kind: 'lead', subject: 'Review release notes', body: 'Read the latest notes.' }, w.env, start)
  const card = write(w)
  const result = await delivery(w)
  assert.equal(result.id, card.decision)
  assert.equal(result.deferred.length, 1)
  assert.equal(askCount(w), 1)
  const asked = w.orca.state.items[result.item].find(e => e.id === result.askEvent)
  assert.match(asked.data.ask.context, /You review releases every week/)
})

test('a freshness-skipped Idea can return with newer evidence after the matching item is canceled', async () => {
  const w = world()
  let status = 'in-progress'
  const call = w.orca.call.bind(w.orca)
  w.orca.call = async args => {
    if (args[2] === 'list' && !args.includes('--link') && !args.includes('done')) {
      return { items: status === 'in-progress' ? [{ number: 21, title: idea.title, status }] : [] }
    }
    return call(args)
  }
  const original = write(w)
  assert.match((await delivery(w)).deferred[0].reason, /already tracks/)
  assert.equal(state(w).inbox[original.decision].status, 'closed')
  status = 'canceled'
  assert.equal(write(w, idea, date(2)).decision, original.decision)
  const fresh = write(w, { ...idea, evidence: ['A later release needs it [chat:second 2026-12-06]'] }, date(2))
  assert.notEqual(fresh.decision, original.decision)
  assert.equal((await delivery(w, date(2))).id, fresh.decision)
})

test('voice validation distinguishes third-person goals from ownership references', () => {
  const w = world()
  for (const title of ['The owner is reviewing releases', 'The owner’s goal is to review releases', 'Tell the owner about the checklist', 'Show the owner the report', 'Remind the owner']) {
    assert.throws(() => write(w, { ...idea, title }), /address the reader/)
  }
  for (const title of ['Contact the owner of the cabin', "Read the owner's manual", 'Show the owner column in the report', 'Show the owner-facing checklist']) {
    assert.equal(write(w, { ...idea, title }).status, 'pending')
  }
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
  assert.equal(w.orca.state.itemStatuses[posted.item], 'canceled')
  const closes = w.orca.calls.filter(args => args[2] === 'set' && args.includes('canceled'))
  assert.equal(closes.length, 1)
  assert.match(closes[0][closes[0].indexOf('--reason') + 1], /you did not answer/)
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
    assert.equal(w.orca.state.itemStatuses[posted.item], timely ? 'done' : 'canceled')
  })
}

for (const [label, timing, firstStatus, resolvedAccount, expected] of [
  ['lookup error followed by the owner', 'timely', null, 'account-owner', 'rejected'],
  ['blank identity followed by a different account', 'timely', { state: 'signed-in', userId: ' ' }, 'account-other', 'expired'],
  ['lookup error after a late reply', 'late', null, null, 'expired'],
]) test(`decision expiry with ${label}`, async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, unansweredDays: 2 } }), w.env)
  const card = write(w)
  const posted = await delivery(w)
  const at = new Date(date(2).getTime() + (timing === 'timely' ? -1 : 1)).toISOString()
  const reply = w.orca.comment(posted.item, 'No', { at, actor: { kind: 'owner', person: { accountId: 'account-owner' } } })
  reply.data.answers = posted.askEvent
  const call = w.orca.call
  let authStatus = firstStatus
  w.orca.call = async (args, options) => {
    if (args[0] !== 'auth') return call(args, options)
    if (!authStatus) throw new Error('Synthetic identity lookup timeout')
    return authStatus
  }
  w.orca.state.itemStatuses[posted.item] = 'in_progress'
  const resolve = now => resolveDecision({ ...w, id: card.decision, now })
  if (timing === 'timely') {
    const beforeCutoff = new Date(date(2).getTime() - 1)
    assert.equal((await resolve(beforeCutoff)).owner_identity_pending, true)
    assert.equal(w.orca.state.itemStatuses[posted.item], 'in_progress')
    assert.equal(askCount(w), 1)
    await recordInboxAnswers({ ...w, now: date(3) })
    assert.equal(state(w).inbox[card.decision].status, 'delivered')
    assert.equal(state(w).inbox[card.decision].itemClose, undefined)
    assert.equal(w.orca.state.itemStatuses[posted.item], 'in_progress')
    authStatus = { state: 'signed-in', userId: resolvedAccount }
  }
  await recordInboxAnswers({ ...w, now: date(4) })
  assert.equal(state(w).inbox[card.decision].status, expected)
  assert.equal(w.orca.state.itemStatuses[posted.item], expected === 'rejected' ? 'done' : 'canceled')
})

test('a later legacy reply resolves a decision during a sign-in outage', async () => {
  const w = world()
  const card = write(w)
  const posted = await delivery(w)
  const unverified = w.orca.comment(posted.item, 'Not now', {
    at: date(1).toISOString(), actor: { kind: 'owner', person: { accountId: 'account-owner' } },
  })
  unverified.data.answers = posted.askEvent
  const legacy = w.orca.comment(posted.item, 'No', { at: date(2).toISOString() })
  legacy.data.answers = posted.askEvent
  w.orca.state.failOn = args => args[0] === 'auth'
  const result = await resolveDecision({ ...w, id: card.decision, now: date(3) })
  assert.equal(result.status, 'rejected')
  assert.equal(result.answer.event, legacy.id)
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
})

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

const draft = { name: 'release-review', description: 'Review saved release checks.',
    markdown: '# Review releases\n\nRead saved results. Ask the owner before publishing.',
    evidence: ['2026-12-03 reviewed checks [chat:first 2026-12-03]', '2026-12-04 reviewed checks [chat:second 2026-12-04]'] }
test('a skill draft needs newer work evidence after its card retires', async () => {
  const w = world()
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


for (const ownerChat of [true, false]) {
  test(`a ${ownerChat ? 'requested' : 'revised'} skill can deliver after its old card retires`, async () => {
    const w = world()
    const handler = (now, env = w.env) => allTools({ ...w, env, clock: () => now }).find(tool => tool.name === 'proposal_write').handler
    const original = { ...draft, kind: 'skill' }
    const card = await handler(start)(original)
    assert.equal((await delivery(w)).id, card.decision)
    await delivery(w, date(7))
    const env = ownerChat ? fakeSession(w).env : w.env
    const revised = ownerChat ? original : { ...original, markdown: original.markdown + '\nRecord the checked result.' }
    const next = await handler(date(8), env)(revised)
    assert.notEqual(next.decision, card.decision)
    assert.equal((await handler(date(8), env)(revised)).decision, next.decision)
    assert.equal((await delivery(w, date(8))).id, next.decision)
  })
}

test('the write tools check presentation fields and leave private proposal bodies alone', async () => {
  const w = world()
  const t = Object.fromEntries(allTools({ ...w, clock: () => start }).map(tool => [tool.name, tool.handler]))
  await assert.rejects(() => t.lead_upsert({ kind: 'project', statement: 'The owner wants a checklist' }), /address the reader/)
  assert.throws(() => t.run_report({ job: 'ideas', status: 'ok', summary: 'The owner wanted a checklist' }), /address the reader/)
  assert.throws(() => t.run_report({ job: 'ideas', status: 'ok', summary: 'Reviewed input.', message: { subject: 'The owner wanted a checklist' } }), /address the reader/)
  assert.throws(() => t.run_report({ job: 'ideas', status: 'ok', summary: 'Reviewed input.', message: { subject: 'Review results', body: 'The owner said to review the result.' } }), /address the reader/)
  assert.throws(() => t.skill_draft({ ...draft, description: 'The owner prefers a summary of the checks.' }), /address the reader/)
  assert.throws(() => t.proposal_write({ kind: 'soul', markdown: '# The owner wants a checklist' }), /address the reader/)
  for (const kind of ['soul', 'user-core']) {
    assert.ok(t.proposal_write({ kind, markdown: '# Release checks\n\nAsk the owner before changing this rule.' }).decision)
  }
  assert.equal((await delivery(w)).status, 'delivered')
})

for (const failure of [false, true]) {
  test(failure ? 'a failed item scan holds delivery for retry' : 'large scans reach older pages without blocking delivery', async () => {
    const w = world()
    const lead = enqueueDecision(w.home, { kind: 'lead', subject: 'Review release notes', body: 'Background work.' }, w.env, start)
    const card = write(w, { ...idea, title: 'Organize meeting agendas' })
    const call = w.orca.call.bind(w.orca)
    let pages = 0
    w.orca.call = async args => {
      if (args[2] !== 'list' || args.includes('--link') || args.includes('done')) return call(args)
      pages++
      if (failure && pages === 2) throw new Error('item list unavailable')
      return { items: Array.from({ length: 100 }, (_, index) => ({
        number: 100 * pages + index, status: 'in-progress',
        title: index === 0 && pages === 11 ? 'Review release notes' : 'Unrelated work',
      })), nextCursor: pages < 11 ? String(pages) : null }
    }
    const result = await delivery(w)
    if (!failure) {
      assert.equal(pages, 11)
      assert.equal(result.id, card.decision)
      assert.equal(state(w).inbox[lead.id].status, 'closed')
      return
    }
    assert.equal(result.status, 'hold')
    assert.equal(askCount(w), 0)
    assert.equal(state(w).inbox[lead.id].status, 'pending')
    assert.equal(state(w).inbox[card.decision].status, 'pending')
    assert.equal(pages, 2)
    const warning = /could not be fully read/
    assert.match(result.warnings[0], warning)
    assert.match(readFileSync(join(w.home, result.report), 'utf8'), warning)
  })
}

for (const kind of ['soul', 'user-core']) test(`a freshness-skipped ${kind} proposal can be written again`, async () => {
  const w = world()
  const writeProposal = allTools({ ...w, clock: () => start }).find(tool => tool.name === 'proposal_write').handler
  const markdown = '# Review release notes\nUse the checklist.'
  writeFileSync(join(w.home, 'MEMORY.md'), 'Rule: Review release notes.\n')
  const first = writeProposal({ kind, markdown })
  assert.match((await delivery(w)).deferred[0].reason, /MEMORY.md/)
  const receipt = state(w).inbox[first.decision]
  assert.equal(receipt.status, 'closed')
  assert.equal(receipt.deliverySkip.evidence.at, start.getTime())
  seedDecisionInbox(w.home, w.env, start)
  assert.deepEqual(Object.keys(state(w).inbox), [first.decision])
  writeFileSync(join(w.home, 'MEMORY.md'), '')
  const retry = writeProposal({ kind, markdown })
  assert.notEqual(retry.decision, first.decision)
  assert.equal((await delivery(w)).id, retry.decision)
  assert.equal(state(w).inbox[first.decision].status, 'closed')
})

test('delivery reads fresh work reports without publishing work evidence', async () => {
  const w = world()
  const before = state(w).workEvidence
  const workNotes = join(w.home, 'mind/work.md')
  const reportDir = join(w.home, 'mind/reports')
  mkdirSync(reportDir, { recursive: true })
  writeFileSync(workNotes, 'Existing work notes.\n')
  writeFileSync(join(reportDir, '2026-12-04-goal-checkin.md'), '# goal-checkin run 2026-12-04\n\n## Summary\n\nImplemented a release checklist.\n')
  write(w)
  const result = await delivery(w)
  assert.match(result.deferred[0].reason, /Recent work/)
  assert.deepEqual(state(w).workEvidence, before)
  assert.equal(readFileSync(workNotes, 'utf8'), 'Existing work notes.\n')
})

test('a freshness-closed quarantine replacement allows another explicit proposal', async () => {
  const w = world()
  const writeProposal = allTools({ ...w, clock: () => start }).find(tool => tool.name === 'proposal_write').handler
  const input = { kind: 'soul', markdown: '# Review release notes\nUse the checklist.' }
  const quarantine = id => updateState(w.home, s => ({
    ...s, inbox: { ...s.inbox, [id]: { ...s.inbox[id], status: 'unrecoverable' } },
  }), w.env)
  const original = writeProposal(input)
  quarantine(original.decision)
  const firstRetry = writeProposal(input)
  quarantine(firstRetry.decision)
  const secondRetry = writeProposal(input)
  assert.equal(new Set([original.decision, firstRetry.decision, secondRetry.decision]).size, 3)
  writeFileSync(join(w.home, 'MEMORY.md'), 'Rule: Review release notes.\n')
  assert.match((await delivery(w)).deferred[0].reason, /MEMORY.md/)
  assert.equal(state(w).inbox[secondRetry.decision].status, 'closed')

  seedDecisionInbox(w.home, w.env, start)
  assert.equal(Object.keys(state(w).inbox).length, 3)
  writeFileSync(join(w.home, 'MEMORY.md'), '')
  const fresh = writeProposal(input)
  assert.equal(state(w).inbox[fresh.decision].status, 'pending')
  assert.equal((await delivery(w)).id, fresh.decision)
  assert.equal(state(w).inbox[secondRetry.decision].status, 'closed')
})

test('seeding recovers a retry interrupted after writing the proposal file', async t => {
  const w = world()
  const writeProposal = allTools({ ...w, clock: () => start }).find(tool => tool.name === 'proposal_write').handler
  const input = { kind: 'soul', markdown: '# Review release notes\nUse the checklist.' }
  const original = writeProposal(input)
  // An identical proposal written before the skip is a duplicate, not a retry.
  assert.equal(writeProposal(input).decision, original.decision)
  writeFileSync(join(w.home, 'MEMORY.md'), 'Rule: Review release notes.\n')
  assert.match((await delivery(w)).deferred[0].reason, /MEMORY.md/)
  seedDecisionInbox(w.home, w.env, start)
  assert.equal(Object.keys(state(w).inbox).length, 1)

  writeFileSync(join(w.home, 'MEMORY.md'), '')
  const rename = fsOps.rename
  let written
  const cut = t.mock.method(fsOps, 'rename', (from, to) => {
    rename(from, to)
    if (dirname(to) === join(w.home, 'proposals', 'soul') && to.endsWith('.md')) {
      written = to
      throw new Error('Interrupted after writing the proposal')
    }
  })
  try {
    assert.throws(() => writeProposal(input), /Interrupted after writing/)
  } finally {
    cut.mock.restore()
  }
  assert.equal(Object.keys(state(w).inbox).length, 1)
  assert.match(readFileSync(written, 'utf8'), /inbox_retry_after:/)
  seedDecisionInbox(w.home, w.env, start)
  seedDecisionInbox(w.home, w.env, start)
  const cards = Object.values(state(w).inbox)
  assert.equal(cards.length, 2)
  const pending = cards.find(entry => entry.status === 'pending')
  assert.equal(join(w.home, pending.source.path), written)
  assert.equal((await delivery(w)).id, pending.id)
})
