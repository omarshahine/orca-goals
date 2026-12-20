import { deliverInbox, enqueueDecision } from '../lib/inbox.mjs'
import { checkinName } from '../lib/jobs.mjs'
import { writeIdeas } from '../lib/ideas.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { BOT_ID, OTHER_ID, fakeOrca, fakeSession, fakeWorld } from './helpers.mjs'

const now = new Date('2026-12-05T10:00:00Z')
const lead = {
  statement: 'Keep device firmware current', kind: 'project', confidence: 'high',
  evidence: ['You requested weekly updates [chat:example 2026-12-01]'],
  confirm_if: 'You want recurring work', reject_if: 'Already scheduled',
}
const automation = { id: 'weekly', name: 'Weekly device updates', prompt: 'Update firmware every week.', bot: { botId: BOT_ID }, enabled: true }
const plan = { title: automation.name, kind: 'project', request: 'Review updates weekly.', action: 'Check firmware versions', scope: 'All devices', cadence: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', done_means: 'A report', stop_condition: 'You cancel', evidence: lead.evidence }
function world(automations = []) {
  const w = fakeWorld()
  const orca = fakeOrca({ automations })
  orca.state.now = now.getTime()
  const env = fakeSession(w).env
  updateState(w.home, s => ({ ...s, deliveryPolicy: { timezone: 'UTC' } }), env)
  const t = Object.fromEntries(allTools({ ...w, orca, env, clock: () => now }).map(tool => [tool.name, tool.handler]))
  return { ...w, orca, t, state: () => readState(w.home, env), file: () => readFileSync(join(w.home, 'goals/LEADS.md'), 'utf8') }
}

test('a later bot reply retires the request at write time without a card', async () => {
  const w = world()
  const result = await w.t.lead_upsert({ ...lead, evidence: [...lead.evidence, 'Bot replied: I set it up as an automation. [chat:example 2026-12-02]'] })
  assert.equal(result.status, 'retired')
  assert.equal((await w.t.lead_upsert(lead)).status, 'retired')
  assert.match(w.file(), /Already covered[\s\S]+Bot reply in evidence #2/)
  assert.equal((await w.t.decision_list({})).decisions.length, 0)
  assert.equal((await w.t.decision_deliver({})).status, 'hold')
  assert.deepEqual(w.orca.state.items, {})
})

for (const reply of ['Bot: I have not set it up.', 'Bot: Should I set it up?', 'Bot: I scheduled it. [chat:example 2026-11-01]']) {
  test(`no retirement for ${reply}`, async () => {
    const w = world()
    assert.equal((await w.t.lead_upsert({ ...lead, evidence: [...lead.evidence, reply + ' [chat:example]'] })).status, 'open')
  })
}

for (const enabled of [true, false]) test(`name and prompt cover a lead, enabled=${enabled}`, async () => {
  const w = world([{ ...automation, enabled }])
  const result = await w.t.lead_upsert(lead)
  assert.equal(result.status, 'retired')
  assert.equal(result.coverage.source, 'automation:weekly')
  assert.match(w.file(), /Weekly device updates/)
  assert.equal(w.file().includes('(paused)'), !enabled)
  assert.deepEqual(w.orca.state.items, {})
})

test('delivery checks new work, republishes the retired lead and spends no allowance', async () => {
  const w = world()
  const result = await w.t.lead_upsert(lead)
  w.orca.state.automations.push(automation)
  const delivery = await w.t.decision_deliver({})
  assert.equal(delivery.status, 'hold')
  assert.equal(w.state().leads[result.id].status, 'retired')
  assert.match(w.file(), /Weekly device updates/)
  assert.deepEqual(w.orca.state.items, {})
  await w.t.lead_upsert({ ...lead, statement: 'Practice reading sheet music' })
  assert.equal((await w.t.decision_deliver({})).status, 'delivered')
})

test('the inbox model compares scope against a fresh snapshot and asks only about the gap', async () => {
  const w = world()
  await w.t.lead_upsert({ ...lead, statement: 'Update firmware for sensors and switches' })
  w.orca.state.automations.push({ ...automation, name: 'Sensor maintenance', prompt: 'Update sensor firmware.' })
  const first = await w.t.decision_deliver({})
  assert.equal(first.status, 'hold')
  const coverage = { fingerprint: first.coverage_review.fingerprint, verdict: 'partial', source: 'automation:weekly', gap: 'Update switch firmware' }
  w.orca.state.automations[0].prompt += ' Every week.'
  const stale = await w.t.decision_deliver({ coverage })
  assert.notEqual(stale.coverage_review.fingerprint, coverage.fingerprint)
  assert.deepEqual(w.orca.state.items, {})
  coverage.fingerprint = stale.coverage_review.fingerprint
  const sent = await w.t.decision_deliver({ coverage })
  assert.equal(sent.status, 'delivered')
  const ask = w.orca.state.items[sent.item].find(e => e.id === sent.askEvent).data.ask
  assert.match(ask.context, /Sensor maintenance/)
  assert.match(ask.questions[0].prompt, /Update switch firmware/)
  assert.doesNotMatch(ask.questions[0].prompt, /sensor/i)
  assert.match(w.file(), /Gap: Update switch firmware/)
})

test('foreign automations stay private and unrelated work still delivers', async () => {
  const w = world([{ ...automation, bot: { botId: OTHER_ID } }, { ...automation, id: 'reading', name: 'Weekly reading', prompt: 'Read a book' }])
  for (const job of ['study', 'dream']) {
    const context = await w.t.run_context({ job })
    assert.deepEqual(context.existing_work.automations.map(a => a.title), ['Weekly reading'])
  }
  await w.t.lead_upsert(lead)
  assert.equal((await w.t.decision_deliver({})).status, 'delivered')
})

test('active goal files are checked before enqueue', async () => {
  const w = world()
  mkdirSync(join(w.home, 'goals/updates'), { recursive: true })
  writeFileSync(join(w.home, 'goals/updates/GOAL.md'), '---\ntitle: Update device firmware\n---\n')
  assert.equal((await w.t.lead_upsert(lead)).coverage.source, 'goal:updates')
})

test('capture and initial setup review both check the live schedule', async () => {
  const w = world()
  const saved = await w.t.goal_capture(plan)
  w.orca.state.automations.push(automation)
  const review = await w.t.goal_setup({ id: saved.id })
  assert.equal(review.status, 'review')
  const coverage = { fingerprint: review.coverage_review.fingerprint, verdict: 'covered', source: 'automation:weekly' }
  assert.equal((await w.t.goal_setup({ id: saved.id, coverage })).status, 'covered')
  assert.equal(w.state().goalSetups[saved.id].status, 'canceled')
  const result = await w.t.goal_capture({ ...plan, coverage })
  assert.equal(result.status, 'covered')
  assert.equal(result.matches[0].kind, 'automation')
  assert.deepEqual(w.orca.state.items, {})
})

test('automation failure logs a hold and leaves the lead ready for retry', async () => {
  const w = world()
  await w.t.lead_upsert(lead)
  const raw = w.orca.automationsRaw
  w.orca.automationsRaw = async () => { throw new Error('offline') }
  const held = await w.t.decision_deliver({})
  assert.equal(held.status, 'hold')
  assert.match(readFileSync(join(w.home, held.report), 'utf8'), /automation list.*retry/)
  assert.deepEqual(w.orca.state.items, {})
  w.orca.automationsRaw = raw
  assert.equal((await w.t.decision_deliver({})).status, 'delivered')
})

test('an older open item still counts beyond the recent completion window', async () => {
  const w = world()
  const call = w.orca.call
  w.orca.call = async args => {
    if (args[2] !== 'list' || args.includes('--link')) return call(args)
    const item = { number: 9, title: 'Update device firmware', updatedAt: '2026-08-01' }
    if (args.includes('--all')) return { items: [{ ...item, status: 'done' }], nextCursor: 'older' }
    return { items: [{ ...item, number: 10, status: 'in-progress' }] }
  }
  const result = await w.t.lead_upsert(lead)
  assert.equal(result.coverage.source, 'item:10')
  assert.match(w.file(), /Item #10 already tracks/)
})

test('a write-time partial judgment survives an unchanged live recheck', async () => {
  const w = world([{ ...automation, name: 'Sensor firmware updates', prompt: 'Update sensors.' }])
  const input = { ...lead, statement: 'Update sensor and switch firmware' }
  const { coverage_review } = await w.t.lead_upsert(input)
  const coverage = { fingerprint: coverage_review.fingerprint, verdict: 'partial', source: 'automation:weekly', gap: 'Update switch firmware' }
  const result = await w.t.lead_upsert({ ...input, coverage })
  assert.equal(result.status, 'open')
  assert.equal((await w.t.lead_upsert(input)).coverage.gap, coverage.gap)
  assert.equal((await w.t.decision_deliver({ coverage: { fingerprint: 'another-card', verdict: 'unrelated' } })).status, 'delivered')
  assert.equal(w.state().leads[result.id].coverage.gap, coverage.gap)
})

test('an Idea advances its own goal despite matching the goal and check-in', async () => {
  const w = world([{ ...automation, name: checkinName('reading'), prompt: 'Review reading notes' }])
  mkdirSync(join(w.home, 'goals/reading'), { recursive: true })
  writeFileSync(join(w.home, 'goals/reading/GOAL.md'), '---\ntitle: Review reading notes\n---\n')
  updateState(w.home, s => ({ ...s, goals: { reading: { status: 'active', item: 13 } } }), w.env)
  const call = w.orca.call
  w.orca.call = async args => args[2] === 'list' && !args.includes('--link')
    ? { items: [{ number: 13, title: 'Review reading notes', status: 'open' }] } : call(args)
  writeIdeas(w.home, { ideas: [{ title: 'Review reading notes', goal: 'reading', evidence: lead.evidence, why_now: 'New chapter', expected_value: 'Recall key points' }] }, w.env, now)
  assert.equal((await w.t.decision_deliver({})).status, 'delivered')
})

test('standalone delivery leaves uncertain leads for the model and delivers other work', async () => {
  const w = world()
  await w.t.lead_upsert(lead)
  await w.t.lead_upsert({ ...lead, statement: 'Practice reading music', confidence: 'medium' })
  w.orca.state.automations.push({ ...automation, name: 'Sensor firmware', prompt: 'Update sensors' })
  const result = await deliverInbox({ ...w, now })
  assert.equal(result.status, 'delivered')
  assert.match(result.deferred[0].reason, /scope comparison/)
  assert.equal(w.state().inbox[result.id].subject, 'Practice reading music')
  assert.equal(Object.values(w.state().inbox).find(e => e.subject === lead.statement).status, 'pending')
})

test('a decided lead stays decided during a live read outage', async () => {
  const w = world()
  const { id } = await w.t.lead_upsert(lead)
  updateState(w.home, s => ({ ...s, leads: { [id]: { ...s.leads[id], status: 'rejected' } } }), w.env)
  w.orca.automationsRaw = async () => { throw new Error('offline') }
  assert.equal((await w.t.lead_upsert(lead)).status, 'rejected')
})

test('a coverage read failure leaves leads pending and allows an unrelated proposal', async () => {
  const w = world()
  await w.t.lead_upsert(lead)
  const proposal = enqueueDecision(w.home, { kind: 'proposal', subject: 'Review a working convention', body: 'Proposed wording.' }, w.env, now)
  w.orca.automationsRaw = async () => { throw new Error('offline') }
  const result = await w.t.decision_deliver({})
  assert.equal(result.id, proposal.id)
  assert.match(result.deferred[0].reason, /automation list/)
  assert.equal(Object.values(w.state().inbox).find(e => e.kind === 'lead').status, 'pending')
  await assert.rejects(w.t.goal_capture(plan), /Draft not saved. Retry goal_capture/)
})

test('different live schedule triggers scope review at capture and setup', async () => {
  const w = world()
  const daily = { ...plan, title: 'Device updates', cadence: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', request: 'Check daily.' }
  const saved = await w.t.goal_capture(daily)
  w.orca.state.automations.push({ ...automation, name: daily.title, rrule: plan.cadence })
  const fresh = world(w.orca.state.automations)
  for (const run of [coverage => fresh.t.goal_capture({ ...daily, coverage }), coverage => w.t.goal_setup({ id: saved.id, coverage })]) {
    const { coverage_review } = await run()
    const result = await run({ fingerprint: coverage_review.fingerprint, source: 'automation:weekly', verdict: 'partial', gap: 'Check between weekly reviews' })
    assert.equal(result.status, 'partial')
    assert.match(result.next, /limited to the gap/)
    assert.deepEqual(w.orca.state.items, {})
  }
})

test('lost add response does not turn the linked review item into evidence of completion', async () => {
  const w = world()
  await w.t.lead_upsert(lead)
  const call = w.orca.call
  let added
  w.orca.call = async args => {
    if (added && args[2] === 'list' && !args.includes('--link')) return { items: [{ number: added, title: lead.statement, status: 'open' }] }
    const result = await call(args)
    if (args[2] === 'add') {
      added = result.item.number
      throw new Error('response lost')
    }
    return result
  }
  await assert.rejects(w.t.decision_deliver({}), /response lost/)
  const result = await w.t.decision_deliver({})
  assert.equal(result.status, 'delivered')
  assert.equal(result.item, added)
})

test('a No on a delivered lead survives re-inference and later schedule removal', async () => {
  const w = world()
  const { id } = await w.t.lead_upsert(lead)
  const posted = await w.t.decision_deliver({})
  w.orca.state.automations.push(automation)
  assert.equal((await w.t.lead_upsert(lead)).status, 'retired')
  const answer = w.orca.comment(posted.item, 'No', { at: '2026-12-05T10:01:00Z' })
  answer.data.answers = posted.askEvent
  await w.t.decision_deliver({})
  assert.equal(w.state().leads[id].status, 'rejected')
  w.orca.state.automations.length = 0
  assert.equal((await w.t.lead_upsert(lead)).status, 'rejected')
})

test('a single completion needs judgment for recurring work and housekeeping is excluded', async () => {
  const w = world([{ ...automation, name: 'orca-goals: study' }])
  const call = w.orca.call
  w.orca.call = async args => args[2] === 'list' && !args.includes('--link') ? { items: [
    { number: 21, title: lead.statement, status: 'done' },
    { number: 22, title: 'Update device firmware', status: 'done', updatedAt: now.getTime() },
  ] } : call(args)
  const result = await w.t.lead_upsert(lead)
  assert.deepEqual(result.coverage_review.candidates.map(r => r.source), ['item:22'])
})

test('a saved candidate stays discoverable during an outage and setup waits', async () => {
  const w = world()
  const saved = await w.t.goal_capture(plan)
  w.orca.automationsRaw = async () => { throw new Error('offline') }
  const prior = await w.t.goal_capture(plan)
  assert.equal(prior.id, saved.id)
  assert.equal(prior.matches[0].kind, 'candidate')
  await assert.rejects(w.t.goal_setup({ id: prior.id }), /automation list/)
  assert.deepEqual(w.orca.state.items, {})
})

for (const kind of ['automation', 'item', 'goal']) {
  for (const broader of [false, true]) test(`${kind} with ${broader ? 'broader' : 'narrower'} scope gets a directional coverage check`, async () => {
    const w = world()
    const broad = 'Track spending'
    const narrow = 'Track spending on groceries'
    const title = broader ? broad : narrow
    const input = { ...lead, statement: broader ? narrow : broad, evidence: ['You asked about spending [chat:example 2026-12-01]'] }
    if (kind === 'automation') w.orca.state.automations.push({ ...automation, name: title, prompt: title })
    if (kind === 'item') {
      const call = w.orca.call
      w.orca.call = async args => args[2] === 'list' && !args.includes('--link')
        ? { items: [{ number: 42, title, status: 'in-progress' }] } : call(args)
    }
    if (kind === 'goal') {
      mkdirSync(join(w.home, 'goals/spending'), { recursive: true })
      writeFileSync(join(w.home, 'goals/spending/GOAL.md'), `---\ntitle: ${title}\n---\n`)
    }
    const first = await w.t.lead_upsert(input)
    assert.equal(first.status, 'review')
    assert.deepEqual(w.orca.state.items, {})
    const { fingerprint, candidates } = first.coverage_review
    assert.equal(candidates[0].text, title)
    const gap = 'Track spending outside groceries'
    const coverage = { fingerprint, source: candidates[0].source, ...(broader ? { verdict: 'covered' } : { verdict: 'partial', gap }) }
    const result = await w.t.lead_upsert({ ...input, coverage })
    const delivery = await w.t.decision_deliver({})
    if (broader) {
      assert.equal(result.status, 'retired')
      assert.equal(delivery.status, 'hold')
      assert.deepEqual(w.orca.state.items, {})
    } else {
      assert.equal(result.status, 'open')
      assert.equal(delivery.status, 'delivered')
      const ask = w.orca.state.items[delivery.item].find(e => e.id === delivery.askEvent).data.ask
      assert.match(ask.context, /Track spending on groceries/)
      assert.equal(ask.questions[0].prompt, `Discuss the lead "${gap}"?`)
      const add = w.orca.calls.find(args => args[2] === 'add')
      assert.equal(add[add.indexOf('--title') + 1], gap)
    }
  })
}

test('an identical automation name cannot hide a narrower prompt at delivery', async () => {
  const w = world()
  const { id } = await w.t.lead_upsert(lead)
  w.orca.state.automations.push({ ...automation, name: lead.statement, prompt: 'Update sensor firmware' })
  const held = await w.t.decision_deliver({})
  assert.equal(held.coverage_review?.candidates[0].detail, 'Update sensor firmware')
  assert.equal(w.state().leads[id].status, 'open')
  assert.deepEqual(w.orca.state.items, {})
})
