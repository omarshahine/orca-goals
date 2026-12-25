import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, fakeSession } from './helpers.mjs'
import { writeIdeas, ideaIdentity } from '../lib/ideas.mjs'
import { feedPage, feedInteraction } from '../lib/feed.mjs'
import { deliveryClock, deliveryCount, deliveryFull, validatePolicy } from '../lib/delivery-policy.mjs'
import { deliverInbox, resolveDecision, enqueueDecision } from '../lib/inbox.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { jobHealth } from '../lib/health.mjs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { apply, plan, reconcileIdeas, applyUnenroll, planUnenroll } from '../lib/enroll.mjs'
const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const now = new Date('2026-12-05T10:00:00Z')
const later = new Date(now.getTime() + 60000)
function world() {
  const w = { ...fakeWorld(), orca: fakeOrca() }
  w.orca.state.now = now.getTime()
  updateState(w.home, s => ({ ...s, goals: { fixture: { status: 'active' } }, deliveryPolicy: { limit: 2, start: '08:00', end: '20:00', timezone: 'UTC' } }), w.env)
  return w
}
const idea = (title = 'Discuss the example') => ({ title, goal: 'fixture', why_now: 'You raised the example today.', expected_value: 'A small useful next discussion.', evidence: ['[chat:example 2026-12-05]'] })
const tools = w => Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
const write = (w, ...ideas) => writeIdeas(w.home, { ideas }, w.env, now)
function answer(w, d, text, options = {}) { const e = w.orca.comment(d.item, text, { at: later.toISOString(), ...options }); e.data.answers = d.askEvent; return e }

// Fixture for asks posted by older versions. New delivery never creates these.
async function legacyBatch(w) {
  const entries = Object.values(readState(w.home, w.env).inbox)
  const ids = entries.map(e => e.id); const item = w.orca.addItem(1)
  const context = entries.map(e => `${e.subject}\n\n${e.body}\n\nDecision ${e.id}`).join('\n\n---\n\n')
  const questions = entries.map(e => ({ prompt: `Review this suggestion (${e.id.slice(0, 8)})?`, options: ['Accept', 'Dismiss', 'Not now'].map(label => ({ label: `${label} (${e.id.slice(0, 8)})` })) }))
  const askEvent = 'legacy-ask'
  w.orca.state.items[item].push({ id: askEvent, at: now.getTime(), kind: 'commented', actor: { kind: 'bot', botId: JSON.parse(readFileSync(join(w.home, 'bot.json'))).id }, data: { ask: { context, questions } } })
  updateState(w.home, s => ({ ...s, inbox: Object.fromEntries(entries.map(e => [e.id, { ...e, batch: { ids }, item, askEvent, status: 'delivered', deliveredAt: now.getTime() }])) }), w.env)
  return { item, askEvent, id: ids[0] }
}

test('source-qualified Ideas dedupe punctuation, retain why/value/goal, and acceptance grants no action', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'active' } } }), w.env)
  const card = write(w, { ...idea(), goal: 'example' }).ideas[0]
  assert.equal(write(w, idea('Discuss the example!')).ideas[0].decision, card.decision)
  const entry = readState(w.home, w.env).inbox[card.decision]
  assert.equal(entry.goal, 'example'); assert.match(entry.body, /Why now:.*\n\nExpected value:/)
  const d = await deliverInbox({ ...w, now })
  answer(w, d, "Yes, let's talk")
  assert.equal((await resolveDecision({ ...w, id: card.decision, now: later })).status, 'confirmed')
  assert.equal(readState(w.home, w.env).goals.example.status, 'active')
  assert.equal(readState(w.home, w.env).actionGrants, undefined)
  assert.equal(write(w, idea()).ideas[0].repeated, true)
  assert.ok(existsSync(join(w.home, 'mind/ideas/archive', `${card.id}.json`)))
  assert.equal(write(w, idea()).ideas[0].status, 'confirmed')
})

test('each delivery posts only one named idea and leaves other cards pending', async () => {
  const w = world(); const cards = write(w, idea('First idea'), idea('Second idea'), idea('Third idea')).ideas
  const d = await deliverInbox({ ...w, now })
  const asks = Object.values(w.orca.state.items).flat().filter(e => e.data.ask)
  assert.equal(asks.length, 1); assert.equal(asks[0].data.ask.questions.length, 1)
  assert.deepEqual(d.ids, [d.id])
  assert.equal(cards.filter(c => readState(w.home, w.env).inbox[c.decision].status === 'pending').length, 2)
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), now), 1)
  answer(w, d, "Yes, let's talk")
  assert.equal((await resolveDecision({ ...w, id: d.id, now: later })).status, 'confirmed')
})

for (const invalid of ['bot', 'unbound', 'wrong-question', 'changed-options', 'wrong-ask', 'wrong-context', 'wrong-bot']) test(`readable answers fail closed for ${invalid}`, async () => {
  const w = world(); write(w, idea('First idea'), idea('Second idea'))
  const d = await deliverInbox({ ...w, now })
  const ask = Object.values(w.orca.state.items).flat().find(e => e.data.ask)
  const event = answer(w, d, invalid === 'wrong-question' ? 'Different question' : "Yes, let's talk", invalid === 'bot' ? { actor: { kind: 'bot' } } : {})
  if (invalid === 'unbound') delete event.data.answers
  if (invalid === 'wrong-ask') event.data.answers = 'another-ask'
  if (invalid === 'wrong-context') ask.data.ask.context = 'Different context'
  if (invalid === 'wrong-bot') ask.actor.botId = 'another-bot'
  if (invalid === 'changed-options') ask.data.ask.questions[0].options[0].label = 'Changed'
  assert.equal((await resolveDecision({ ...w, id: d.id, now: later })).status, 'awaiting-owner')
})

test('Not now snoozes only the delivered card for seven days', async () => {
  const w = world(); const cards = write(w, idea('First idea'), idea('Second idea')).ideas
  const d = await deliverInbox({ ...w, now })
  answer(w, d, 'Not now')
  assert.equal((await resolveDecision({ ...w, id: d.id, now: later })).status, 'snoozed')
  assert.equal(readState(w.home, w.env).inbox[d.id].snoozeUntil, later.getTime() + 7 * 86400000)
  const secondPost = await deliverInbox({ ...w, now: later })
  assert.notEqual(secondPost.item, d.item)
  assert.equal(secondPost.id, cards.find(c => c.decision !== d.id).decision)
  assert.equal(w.orca.state.items[d.item].filter(e => e.data.ask).length, 1)
})

test('repairs, proposals, retirements and different goals never share an Ideas ask', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { a: { status: 'active' }, b: { status: 'active' } } }), w.env)
  write(w, { ...idea('First idea'), goal: 'a' }, { ...idea('Second idea'), goal: 'b' })
  enqueueDecision(w.home, { kind: 'repair', subject: 'Separate repair', body: 'Review separately.' }, w.env, now)
  const d = await deliverInbox({ ...w, now })
  assert.equal(w.orca.state.items[d.item].find(e => e.data.ask).data.ask.questions.length, 1)
  const d2 = await deliverInbox({ ...w, now })
  assert.equal(w.orca.state.items[d2.item].find(e => e.data.ask).data.ask.questions.length, 1)
})

test('muted, stale and rejected cards never enter a new batch or post', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, muted: { status: 'active', muted: true } } }), w.env)
  const cards = write(w, { ...idea('Muted idea'), goal: 'muted' }, idea('Stale idea'), idea('Rejected idea')).ideas
  updateState(w.home, s => ({ ...s, ideas: { ...s.ideas, [cards[1].id]: { ...s.ideas[cards[1].id], snapshot: 'changed' } }, inbox: { ...s.inbox, [cards[2].decision]: { ...s.inbox[cards[2].decision], status: 'rejected' } } }), w.env)
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold')
  assert.equal(w.orca.calls.length, 0)
})

test('concurrent ordinary jobs share two slots, not two per job, and failures spend none', async () => {
  const w = world()
  for (let i = 0; i < 4; i++) enqueueDecision(w.home, { kind: 'repair', subject: `Repair ${i}`, body: 'Ordinary review.' }, w.env, now)
  const call = w.orca.call; let fail = true
  w.orca.call = async a => { if (fail && a[2] === 'set') { fail = false; throw new Error('offline') }; return call(a) }
  await assert.rejects(deliverInbox({ ...w, now }), /offline/)
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), now), 0)
  for (let i = 0; i < 3; i++) await Promise.all([deliverInbox({ ...w, now }), deliverInbox({ ...w, now })])
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), now), 2)
  assert.equal(Object.values(w.orca.state.items).flat().filter(e => e.data.ask).length, 2)
  assert.equal(deliveryFull(w.home, readState(w.home, w.env), now), true)
})

test('lost batch reply is recovered before any other post, with its actual send day across midnight', async () => {
  const w = world(); write(w, idea('First idea'), idea('Second idea'))
  updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, start: '20:00', end: '12:00' } }), w.env)
  const night = new Date('2026-12-05T23:59:00Z'); w.orca.state.now = night.getTime()
  const call = w.orca.call; let lose = true
  w.orca.call = async a => { const r = await call(a); if (lose && a[2] === 'set') { lose = false; throw new Error('lost reply') }; return r }
  await assert.rejects(deliverInbox({ ...w, now: night }), /lost reply/)
  enqueueDecision(w.home, { kind: 'repair', subject: 'Higher priority', body: 'Later repair.' }, w.env, later)
  const midnight = new Date('2026-12-06T00:01:00Z'); w.orca.state.now = midnight.getTime()
  const recovered = await deliverInbox({ ...w, now: midnight })
  assert.equal(recovered.recovered, true); assert.equal(recovered.at, night.toISOString())
  assert.equal(Object.values(w.orca.state.items).flat().filter(e => e.data.ask).length, 1)
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), night), 1)
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), midnight), 0)
  assert.equal((await deliverInbox({ ...w, now: midnight })).status, 'delivered')
})

test('legacy receipts and marker-only sends count against the upgraded allowance', () => {
  const w = world()
  const day = new Date(); day.setHours(10, 0, 0, 0)
  const local = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(n => String(n).padStart(2, '0')).join('-')
  updateState(w.home, s => ({ ...s, lastMessageDate: local, deliveryReceipts: { [local]: { id: 'old', at: day.toISOString(), askEvent: 'old-ask' } } }), w.env)
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), day), 1)
  updateState(w.home, s => ({ ...s, deliveryReceipts: {} }), w.env)
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), day), 1)
})

test('waking windows follow IANA calendar days, overnight hours and both DST transitions', () => {
  const state = { deliveryPolicy: { limit: 2, start: '22:00', end: '08:00', timezone: 'America/Los_Angeles' } }
  for (const at of ['2026-03-08T09:30:00Z', '2026-03-08T10:30:00Z', '2026-11-01T08:30:00Z', '2026-11-01T09:30:00Z']) assert.equal(deliveryClock(state, new Date(at)).awake, true)
  assert.equal(deliveryClock(state, new Date('2026-12-06T07:59:00Z')).day, '2026-12-05')
  assert.equal(deliveryClock(state, new Date('2026-12-06T08:00:00Z')).day, '2026-12-06')
  assert.equal(deliveryClock(state, new Date('2026-12-06T16:00:00Z')).awake, false)
  assert.throws(() => validatePolicy({ ...state.deliveryPolicy, limit: 3 }), /limit/)
  assert.throws(() => validatePolicy({ ...state.deliveryPolicy, timezone: 'fictional/place' }))
})

test('Ideas default on, fresh allowance is two, upgrade stays one and custom schedules/deletion stick', async () => {
  for (const existing of [false, true]) {
    const w = fakeWorld(); const orca = fakeOrca()
    if (existing) { mkdirSync(join(w.home, 'mind')); writeFileSync(join(w.home, 'mind/VERSION'), 'legacy') }
    await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { ...w, orca, pluginRoot })
    assert.equal(readState(w.home, w.env).deliveryPolicy.limit, existing ? 1 : 2)
    const job = orca.state.automations.find(a => a.name === 'orca-goals: ideas')
    assert.ok(job); job.rrule = 'FREQ=DAILY;BYHOUR=12;BYMINUTE=15'
    const delivery = orca.state.automations.find(a => a.name === 'orca-goals: inbox-delivery')
    delivery.rrule = 'FREQ=DAILY;BYHOUR=13;BYMINUTE=17'
    await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { ...w, orca, pluginRoot })
    assert.equal(job.rrule, 'FREQ=DAILY;BYHOUR=12;BYMINUTE=15'); assert.equal(delivery.rrule, 'FREQ=DAILY;BYHOUR=13;BYMINUTE=17')
    orca.state.automations = orca.state.automations.filter(a => a.id !== job.id)
    await reconcileIdeas({ ...w, orca })
    assert.equal(readState(w.home, w.env).ideasUpkeep.enabled, false)
    const p = planUnenroll({ ...w, orca })
    await applyUnenroll(await p, { ...w, orca })
    await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { ...w, orca, pluginRoot })
    assert.ok(orca.state.automations.some(a => a.name === 'orca-goals: ideas'))
  }
})

test('Ideas consumes a signal once, then quiet-skips without model or agent-context discovery', async () => {
  const w = world(); const at = now.getTime() - 1000
  mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'fixture')
  w.orca.state.chats = [{ id: 'fixture-chat', title: 'Home', lastActivityAt: at }]
  const dir = claudeProjectDir(w.home, w.env); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'fixture-chat.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: 'Please think about the fictional example.' } }) + '\n')
  assert.equal((await runPrecheck({ ...w, job: 'ideas', now })).run, true)
  const t = tools(w); const batch = t.digest_read({ job: 'ideas' })
  for (const c of batch.chunks) { t.digest_read({ job: 'ideas', batch: batch.id, chunk: c.id }); t.digest_consume({ job: 'ideas', batch: batch.id, chunk: c.id }) }
  t.run_report({ job: 'ideas', status: 'ok', summary: 'No useful suggestion.', no_change: true, coverage_batch: batch.id })
  assert.equal((await runPrecheck({ ...w, job: 'ideas', now: later })).run, false)
  assert.ok(!w.orca.calls.some(a => a[0] === 'agent' || a.includes('context')))
  updateState(w.home, s => ({ ...s, ideasUpkeep: { enabled: false } }), w.env)
  assert.equal((await runPrecheck({ ...w, job: 'ideas', force: true, now })).run, false)
})

test('Feed filters and pagination are bounded; view/click feedback never accepts, retention keeps rejection identity', async () => {
  const w = world(); const c = write(w, idea()).ideas[0]; const d = await deliverInbox({ ...w, now })
  answer(w, d, 'No'); await resolveDecision({ ...w, id: c.decision, now: later })
  const page = feedPage(w.home, { kind: 'idea' }, w.env, later)
  assert.equal(page.cards.length, 1)
  const id = page.cards[0].id
  assert.equal(feedInteraction(w.home, { id, event: 'impression', visible: false }, w.env, later).recorded, false)
  assert.equal(feedInteraction(w.home, { id, event: 'impression', visible: true }, w.env, later).recorded, true)
  assert.equal(feedInteraction(w.home, { id, event: 'impression', visible: true }, w.env, later).recorded, false)
  for (const event of ['click', 'helpful']) feedInteraction(w.home, { id, event }, w.env, later)
  assert.equal(readState(w.home, w.env).inbox[c.decision].status, 'rejected')
  assert.equal(feedPage(w.home, {}, w.env).cards.filter(c => c.kind === 'delivery').length, 1)
  for (let day = 1; day <= 40; day++) feedInteraction(w.home, { id, event: 'click' }, w.env, new Date(later.getTime() + day * 86400000))
  assert.ok(readState(w.home, w.env).feedInteractions.length <= 31)
  write(w, idea()); assert.equal(write(w, idea()).ideas[0].status, 'rejected')
  assert.deepEqual(feedInteraction(w.home, { id: 'arbitrary-text', event: 'click' }, w.env, later), { recorded: false })
  assert.throws(() => feedInteraction(w.home, { id, event: 'execute' }, w.env, later), /unknown/)
  assert.equal(feedPage(w.home, { offset: 200 }, w.env).next_offset, null)
})

test('owner button approval changes Ideas off switch and delivery preferences without granting other authority', async () => {
  const w = world(); const session = fakeSession(w)
  mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'fixture')
  w.orca.addItem(7)
  const t = Object.fromEntries(allTools({ ...w, env: session.env, clock: () => now }).map(t => [t.name, t.handler]))
  const args = { item: 7, enabled: false, limit: 1, start: '09:00', end: '18:00', timezone: 'UTC' }
  const request = await t.ideas_control(args)
  assert.equal(request.needs_approval, true)
  assert.equal(readState(w.home, w.env).deliveryPolicy.limit, 2)
  const { BOT_ID } = await import('./helpers.mjs')
  const ask = w.orca.comment(7, request.question, { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(now.getTime() + 1000).toISOString() })
  ask.data.ask = { context: request.context, questions: [{ prompt: request.question, options: request.options.map(label => ({ label })) }] }
  const reply = w.orca.comment(7, 'Approve', { at: new Date(now.getTime() + 2000).toISOString() }); reply.data.answers = ask.id
  const result = await t.ideas_control(args)
  assert.equal(result.enabled, false)
  assert.equal(readState(w.home, w.env).deliveryPolicy.limit, 1)
  assert.equal(readState(w.home, w.env).ideasUpkeep.approval.askEvent, ask.id)
  assert.equal(readState(w.home, w.env).actionGrants, undefined)
})

test('context-only Ideas skip consumes context and remains quiet beyond retention', async () => {
  const w = world()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', name: w.bot, agent: 'codex' }))
  mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'fixture')
  w.orca.state.chats = [{ id: 'context-chat', title: 'Home', lastActivityAt: now.getTime() - 1000 }]
  w.orca.state.reads['context-chat'] = { entries: [{ kind: 'message', role: 'user', text: '──── From: RUN:FIXTURE (status) ────\nOnly agent mail.' }] }
  assert.equal((await runPrecheck({ ...w, job: 'ideas', now })).run, false)
  assert.equal((await runPrecheck({ ...w, job: 'ideas', now: new Date(now.getTime() + 16 * 86400000) })).run, false)
  assert.equal(jobHealth(w.home, 'ideas', null, w.env).status, 'quiet_skip')
})

test('a dated legacy receipt and a marker-only legacy send each leave only one upgraded slot', async () => {
  for (const dated of [false, true]) {
    const w = world(); const localDay = new Date(); localDay.setHours(10, 0, 0, 0)
    const date = [localDay.getFullYear(), localDay.getMonth() + 1, localDay.getDate()].map(n => String(n).padStart(2, '0')).join('-')
    updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }, lastMessageDate: date, ...(dated ? { deliveryReceipts: { [date]: { at: localDay.toISOString(), askEvent: 'legacy-ask' } } } : {}) }), w.env)
    for (let i = 0; i < 2; i++) enqueueDecision(w.home, { kind: 'repair', subject: `Repair ${i}`, body: 'Ordinary review.' }, w.env, new Date(localDay.getTime() - 60000))
    w.orca.state.now = localDay.getTime()
    assert.equal((await deliverInbox({ ...w, now: localDay })).status, 'delivered')
    assert.equal((await deliverInbox({ ...w, now: localDay })).status, 'hold')
    assert.equal(deliveryCount(w.home, readState(w.home, w.env), localDay), 2)
  }
})

test('delivery preference scheduling retries from its durable intent without changing a custom Ideas cadence', async () => {
  const w = world()
  await apply(await plan({ ...w, pluginRoot, nodePath: process.execPath }), { ...w, pluginRoot })
  const delivery = w.orca.state.automations.find(a => a.name === 'orca-goals: inbox-delivery')
  const job = w.orca.state.automations.find(a => a.name === 'orca-goals: ideas')
  job.rrule = 'FREQ=DAILY;BYHOUR=11;BYMINUTE=17'
  updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, start: '22:10', end: '08:10', timezone: 'Asia/Kathmandu', pendingTrigger: 'FREQ=HOURLY;BYMINUTE=10' } }), w.env)
  const call = w.orca.call
  w.orca.call = async args => { if (args[1] === 'edit') throw new Error('CLI unavailable'); return call(args) }
  await assert.rejects(reconcileIdeas(w), /CLI unavailable/)
  assert.equal(readState(w.home, w.env).deliveryPolicy.pendingTrigger, 'FREQ=HOURLY;BYMINUTE=10')
  w.orca.call = call
  await reconcileIdeas(w)
  assert.equal(readState(w.home, w.env).deliveryPolicy.pendingTrigger, null)
  assert.equal(delivery.rrule, 'FREQ=HOURLY;BYMINUTE=10')
  assert.equal(job.rrule, 'FREQ=DAILY;BYHOUR=11;BYMINUTE=17')
  await apply(await plan({ ...w, pluginRoot, nodePath: process.execPath }), { ...w, pluginRoot })
  assert.equal(delivery.rrule, 'FREQ=HOURLY;BYMINUTE=10')
})

test('Feed shows original research publication rather than the newest quiet probe, with bounded advancing pages', () => {
  const w = world(); const id = 'abc123'
  mkdirSync(join(w.home, 'goals/example/hidden_files/research'), { recursive: true })
  writeFileSync(join(w.home, `goals/example/hidden_files/research/${id}.json`), JSON.stringify({ attemptedAt: now.getTime() - 86400000 }))
  updateState(w.home, s => ({ ...s, research: { records: { example: { id, attemptedAt: now.getTime(), status: 'no_change', summary: 'Original read-only brief.' } } }, inbox: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`idea-${i}`, { id: `idea-${i}`, kind: 'idea', subject: `Idea ${i}`, body: 'B'.repeat(4000), status: 'pending', createdAt: now.getTime() + i }])) }), w.env)
  const research = feedPage(w.home, { kind: 'research' }, w.env).cards[0]
  assert.equal(research.at, now.getTime() - 86400000)
  const seen = new Set(); let offset = 0; let reads = 0
  do {
    const page = feedPage(w.home, { kind: 'idea', offset }, w.env)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 50000)
    for (const c of page.cards) { assert.ok(!seen.has(c.id)); seen.add(c.id) }
    assert.ok(page.next_offset === null || page.next_offset > offset)
    offset = page.next_offset; reads++
  } while (offset !== null && reads < 10)
  assert.equal(offset, null); assert.equal(seen.size, 80)
})

test('quiet daily maintenance prunes interaction retention without dropping rejection identities', async () => {
  const w = world(); const c = write(w, idea()).ideas[0]; const d = await deliverInbox({ ...w, now })
  answer(w, d, 'No'); await resolveDecision({ ...w, id: c.decision, now: later })
  const card = feedPage(w.home, { kind: 'idea' }, w.env).cards[0]
  feedInteraction(w.home, { ids: [card.id], event: 'impression', visible: true }, w.env, now)
  mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'fixture')
  const old = new Date(now.getTime() + 31 * 86400000)
  assert.equal((await runPrecheck({ ...w, job: 'ideas', now: old })).run, false)
  assert.deepEqual(readState(w.home, w.env).feedInteractions, [])
  assert.equal(write(w, idea()).ideas[0].status, 'rejected')
})

test('undated legacy receipts conservatively count when the owner changes timezone across midnight', async () => {
  const w = world(); const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')
  updateState(w.home, s => ({ ...s, deliveryPolicy: { limit: 2, start: '22:00', end: '20:00', timezone: 'Pacific/Kiritimati' }, lastMessageDate: date, deliveryReceipts: { [date]: { id: 'old-undated' } } }), w.env)
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), now), 1)
  enqueueDecision(w.home, { kind: 'repair', subject: 'New repair', body: 'Discuss.' }, w.env, new Date(now.getTime() - 60000))
  await deliverInbox({ ...w, now })
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), now), 2)
})

test('idea identity preserves meaningful punctuation and non-ASCII names', () => {
  const w = world()
  const first = write(w, idea('Learn C'), idea('Learn C++'), idea('Learn C#')).ideas
  assert.equal(new Set(first.map(c => c.id)).size, 3)
  assert.ok(write(w, idea('文法')).ideas[0].id)
})

test('maximum-length Ideas fit the inbox and retain every full field and citation in the linked file', () => {
  const w = world()
  const maximum = { goal: 'fixture', title: 'T'.repeat(160), why_now: 'W'.repeat(800), expected_value: 'V'.repeat(800), evidence: Array.from({ length: 5 }, (_, i) => `[chat:source-${i} 2026-12-05] ` + 'E'.repeat(473)) }
  assert.ok(maximum.evidence.every(e => e.length === 500))
  const result = write(w, maximum).ideas[0]
  const entry = readState(w.home, w.env).inbox[result.decision]
  assert.ok(entry.body.length <= 4000)
  const path = `mind/ideas/${result.id}.md`
  assert.ok(entry.body.includes(path))
  const full = readFileSync(join(w.home, path), 'utf8')
  for (const value of [maximum.title, maximum.why_now, maximum.expected_value, ...maximum.evidence]) assert.ok(full.includes(value))
  assert.equal(write(w, maximum).ideas[0].decision, result.decision)
  assert.equal(Object.keys(readState(w.home, w.env).inbox).length, 1)
})

test('existing delivery follows a traveling host until the owner chooses a timezone', async () => {
  const { spawnSync } = await import('node:child_process')
  const w = fakeWorld(); const orca = fakeOrca()
  mkdirSync(join(w.home, 'mind')); writeFileSync(join(w.home, 'mind/VERSION'), 'legacy')
  await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { ...w, orca, pluginRoot })
  assert.equal(readState(w.home, w.env).deliveryPolicy.timezone, undefined)
  const policyModule = new URL('../lib/delivery-policy.mjs', import.meta.url).href
  const probe = timezone => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { deliveryClock } from ${JSON.stringify(policyModule)}; const state=JSON.parse(process.argv[1]); console.log(JSON.stringify(deliveryClock(state,new Date('2026-12-05T08:05:00'))))`, JSON.stringify(readState(w.home, w.env))], { env: { ...process.env, TZ: timezone }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  for (const zone of ['America/Los_Angeles', 'Europe/London']) { assert.equal(probe(zone).awake, true); assert.equal(probe(zone).policy.timezone, zone) }
  updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, timezone: 'America/Los_Angeles' } }), w.env)
  assert.equal(probe('Europe/London').awake, false)
})

test('changing only the ordinary limit does not implicitly choose a fixed timezone', async () => {
  const { withApproval } = await import('./helpers.mjs')
  const w = fakeWorld(); const orca = fakeOrca(); const session = fakeSession(w)
  await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath }), { ...w, orca, pluginRoot })
  orca.addItem(7)
  const t = Object.fromEntries(allTools({ ...w, env: session.env, orca, clock: () => now }).map(t => [t.name, t.handler]))
  await withApproval(() => t.ideas_control({ item: 7, limit: 1 }), orca, 7, later.toISOString())
  assert.equal(readState(w.home, w.env).deliveryPolicy.timezone, undefined)
})

function seedRetirement(w, slug = 'retire') {
  const { createHash } = process.getBuiltinModule('node:crypto')
  const doc = '---\ntitle: Example goal\nretire_after_no_change: 1\n---\nRead-only fixture.\n'
  mkdirSync(join(w.home, `goals/${slug}`), { recursive: true })
  writeFileSync(join(w.home, `goals/${slug}/GOAL.md`), doc)
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, [slug]: { status: 'active', item: 7, title: 'Example goal', checkin: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', retirementEpoch: 1, quietCadences: 1, quietGoalHash: createHash('sha256').update(doc).digest('hex') } } }), w.env)
}

test('retirement approval bypasses limit zero, ranks above Ideas and spends no ordinary slot', async () => {
  const w = world(); seedRetirement(w)
  write(w, idea())
  updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, limit: 0 } }), w.env)
  const precheck = await runPrecheck({ ...w, job: 'inbox-delivery', now })
  assert.equal(precheck.run, true)
  const d = await deliverInbox({ ...w, now })
  const state = readState(w.home, w.env)
  assert.equal(state.inbox[d.id].kind, 'retirement')
  assert.equal(state.approvalDeliveries[0].askEvent, d.askEvent)
  assert.equal(deliveryCount(w.home, state, now), 0)
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold')
  answer(w, d, 'Approve')
  assert.equal((await resolveDecision({ ...w, id: d.id, now: later })).goal_status, 'closed')
  updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, limit: 1 } }), w.env)
  const ordinary = await deliverInbox({ ...w, now: later })
  assert.equal(readState(w.home, w.env).inbox[ordinary.id].kind, 'idea')
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), later), 1)
  seedRetirement(w, 'another')
  w.orca.state.now = later.getTime()
  const anotherApproval = await deliverInbox({ ...w, now: later })
  assert.equal(readState(w.home, w.env).inbox[anotherApproval.id].kind, 'retirement')
})

test('Ideas cannot claim an exempt approval category through caller fields or run_report', () => {
  const w = world()
  const c = write(w, { ...idea(), kind: 'retirement', category: 'approval', priority: 100 }).ideas[0]
  assert.equal(readState(w.home, w.env).inbox[c.decision].kind, 'idea')
  assert.throws(() => tools(w).run_report({ job: 'ideas', status: 'ok', no_change: true, summary: 'Not an approval.', message: { kind: 'retirement', subject: 'Fake approval', body: 'Invalid.' } }), /kind/)
})

for (const phase of ['list', 'show']) test(`a pre-post ${phase} failure repairs an ineligible batch member and still delivers eligible siblings`, async () => {
  const w = world(); const cards = write(w, idea('First'), idea('Second')).ideas
  const call = w.orca.call; let fail = true
  w.orca.call = async args => { if (fail && args[2] === phase && (phase !== 'list' || args.includes('--link'))) { fail = false; throw new Error('offline before posting') }; return call(args) }
  await assert.rejects(deliverInbox({ ...w, now }), /offline before posting/)
  updateState(w.home, s => ({ ...s, ideas: { ...s.ideas, [cards[0].id]: { ...s.ideas[cards[0].id], snapshot: 'changed' } } }), w.env)
  const delivered = await deliverInbox({ ...w, now })
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.id, cards[1].decision)
  assert.equal(w.orca.state.items[delivered.item].find(e => e.data.ask).data.ask.questions.length, 1)
})

test('Feed retention is pruned by another job even when Ideas is off', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, ideasUpkeep: { enabled: false }, feedInteractions: [{ id: 'old', event: 'click', at: now.getTime() - 31 * 86400000 }] }), w.env)
  await runPrecheck({ ...w, job: 'inbox-delivery', now })
  assert.deepEqual(readState(w.home, w.env).feedInteractions, [])
})

test('recovering a confirmed post releases a later report reservation for the same decision', async () => {
  const { prepareDelivery } = await import('../lib/inbox.mjs')
  const w = world(); write(w, idea())
  const call = w.orca.call; let lose = true
  w.orca.call = async args => { const result = await call(args); if (lose && args[2] === 'set') { lose = false; throw new Error('lost reply') }; return result }
  await assert.rejects(deliverInbox({ ...w, now }), /lost reply/)
  assert.ok(prepareDelivery(w.home, w.env, now))
  assert.equal((await deliverInbox({ ...w, now })).recovered, true)
  assert.equal(readState(w.home, w.env).deliveryReservation, null)
})

test('relevance errors identify the actual coverage job', async () => {
  const { acknowledgeStudyContext } = await import('../lib/coverage.mjs')
  const w = world()
  assert.throws(() => acknowledgeStudyContext(w.home, 'missing', w.env, 'ideas'), /ideas coverage changed/)
})

for (const mode of ['unreadable', 'deleted']) test(`${mode} uncertain post is quarantined after bounded reads; unrelated approvals and ordinary cards still deliver`, async () => {
  const w = world(); const cards = write(w, idea('Lost first')).ideas
  const call = w.orca.call; let fail = true
  w.orca.call = async args => { if (fail && args[2] === 'set') { fail = false; throw new Error('failed before posting') }; return call(args) }
  await assert.rejects(deliverInbox({ ...w, now }), /failed before posting/)
  const item = readState(w.home, w.env).inbox[cards[0].decision].item
  const show = w.orca.itemShow; let reads = 0
  if (mode === 'deleted') {
    // Real Orca never reuses a deleted item number; keep the fake allocator past it.
    w.orca.addItem(item + 1)
    delete w.orca.state.items[item]; w.orca.state.missingItems.add(String(item))
  }
  w.orca.itemShow = async (...args) => {
    if (Number(args[0]) === item) { reads++; if (mode === 'unreadable') throw new Error('access unavailable') }
    return show(...args)
  }
  seedRetirement(w)
  const approval = await deliverInbox({ ...w, now })
  assert.equal(readState(w.home, w.env).inbox[approval.id].kind, 'retirement')
  assert.equal(reads, 3)
  for (const card of cards) assert.equal(readState(w.home, w.env).inbox[card.decision].status, 'pending')
  await deliverInbox({ ...w, now: new Date(now.getTime() + 86400000) })
  for (const card of cards) {
    const entry = readState(w.home, w.env).inbox[card.decision]
    assert.equal(entry.status, 'unrecoverable')
    assert.equal(entry.posting, null)
    assert.equal(entry.recoveryError.attempts, 6)
    assert.ok(existsSync(join(w.home, `mind/inbox/${card.decision}.md`)))
  }
  assert.equal(deliveryCount(w.home, readState(w.home, w.env), now), 0)
  const ordinary = enqueueDecision(w.home, { kind: 'repair', subject: 'Unrelated repair', body: 'Review independently.' }, w.env, now)
  const delivered = await deliverInbox({ ...w, now })
  assert.equal(delivered.id, ordinary.id)
  assert.equal(reads, 6)
  const health = jobHealth(w.home, 'inbox-delivery', null, w.env)
  assert.equal(health.status, 'source_failure')
  assert.match(health.reason, new RegExp(`Item #${item} recovery failed after 6 attempts`))
  assert.match(health.reason, /Other deliveries continue/)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: later })).run, false)
  assert.equal((await deliverInbox({ ...w, now: later })).status, 'hold')
  assert.equal(reads, 6, 'quarantined posts never trigger more reads or re-posts')
})

test('an unreadable uncertain post alone stops starting model sessions after quarantine', async () => {
  const w = world(); write(w, idea())
  const call = w.orca.call; let fail = true
  w.orca.call = async args => { if (fail && args[2] === 'set') { fail = false; throw new Error('failed before posting') }; return call(args) }
  await assert.rejects(deliverInbox({ ...w, now }), /failed before posting/)
  let reads = 0
  w.orca.itemShow = async () => { reads++; throw new Error('item unreadable') }
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now })).run, true)
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold')
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: new Date(now.getTime() + 86400000) })).run, true)
  await deliverInbox({ ...w, now: new Date(now.getTime() + 86400000) })
  for (let day = 2; day <= 4; day++) assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: new Date(now.getTime() + day * 86400000) })).run, false)
  assert.equal(reads, 6)
  assert.equal(jobHealth(w.home, 'inbox-delivery', null, w.env).status, 'source_failure')
})

test('transient item read failures recover within the bound without a duplicate ask', async () => {
  const w = world(); write(w, idea())
  const call = w.orca.call; let lose = true
  w.orca.call = async args => { const result = await call(args); if (lose && args[2] === 'set') { lose = false; throw new Error('lost reply') }; return result }
  await assert.rejects(deliverInbox({ ...w, now }), /lost reply/)
  const show = w.orca.itemShow; let reads = 0
  w.orca.itemShow = async (...args) => { if (++reads <= 2) throw new Error('temporary read failure'); return show(...args) }
  assert.equal((await deliverInbox({ ...w, now })).recovered, true)
  assert.equal(Object.values(w.orca.state.items).flat().filter(e => e.data.ask).length, 1)
  assert.ok(Object.values(readState(w.home, w.env).inbox).every(e => e.status === 'delivered' && !e.recoveryError))
})

for (const status of ['done', 'canceled']) test(`a ${status} single-card item closes without affecting other cards without re-posting`, async () => {
  const w = world(); const cards = write(w, idea('Closed first')).ideas
  const call = w.orca.call; let fail = true
  w.orca.call = async args => { if (fail && args[2] === 'set') { fail = false; throw new Error('failed before posting') }; return call(args) }
  await assert.rejects(deliverInbox({ ...w, now }), /failed before posting/)
  const show = w.orca.itemShow
  w.orca.itemShow = async (...args) => { const result = await show(...args); result.item.status = status; return result }
  assert.equal((await deliverInbox({ ...w, now })).status, 'closed')
  assert.ok(cards.every(c => readState(w.home, w.env).inbox[c.decision].status === 'closed'))
  assert.equal((await deliverInbox({ ...w, now: later })).status, 'hold')
  assert.equal(Object.values(w.orca.state.items).flat().filter(e => e.data.ask).length, 0)
})

test('a recovered post releases the callers unused token for another card, but not a foreign reservation', async () => {
  const { prepareDelivery } = await import('../lib/inbox.mjs')
  for (const callerOwnsToken of [true, false]) {
    const w = world(); write(w, idea())
    const call = w.orca.call; let lose = true
    w.orca.call = async args => { const result = await call(args); if (lose && args[2] === 'set') { lose = false; throw new Error('lost reply') }; return result }
    await assert.rejects(deliverInbox({ ...w, now }), /lost reply/)
    const repair = enqueueDecision(w.home, { kind: 'repair', subject: 'Higher priority repair', body: 'Independent suggestion.' }, w.env, now)
    const reservation = prepareDelivery(w.home, w.env, now)
    assert.equal(reservation.id, repair.id)
    const recovered = await deliverInbox({ ...w, now, ...(callerOwnsToken ? { token: reservation.token } : {}) })
    assert.equal(recovered.recovered, true)
    assert.equal(readState(w.home, w.env).deliveryReservation?.token || null, callerOwnsToken ? null : reservation.token)
  }
})

test('empty Ideas control is read-only and zero-limit approval names every proactive card category', async () => {
  const w = world(); const session = fakeSession(w)
  mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'fixture')
  w.orca.addItem(7)
  const t = Object.fromEntries(allTools({ ...w, env: session.env, clock: () => now }).map(t => [t.name, t.handler]))
  assert.equal((await t.ideas_control({ item: 7 })).no_change, true)
  assert.equal(readState(w.home, w.env).approvals, undefined)
  const request = await t.ideas_control({ item: 7, limit: 0 })
  assert.match(request.context, /lead, proposal, and repair cards/)
  assert.doesNotMatch(request.context, /memory-removal cards/)
  assert.match(request.context, /Owner action approvals and tools on request remain available/)
})

test('an idea created for a goal is already fenced when that goal closes before delivery', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'active' } } }), w.env)
  const c = write(w, { ...idea(), goal: 'example' }).ideas[0]
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'closed' } } }), w.env)
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold')
  assert.equal(readState(w.home, w.env).inbox[c.decision].status, 'closed')
  assert.equal(w.orca.calls.length, 0)
})

test('an unrecoverable post warning cannot hide a newer failed automation or missing report', () => {
  const w = world()
  updateState(w.home, s => ({ ...s, inbox: { lost: { id: 'lost', status: 'unrecoverable', item: 1, recoveryError: { attempts: 3 } } }, health: { 'inbox-delivery': { status: 'no_change', started: now.getTime(), finished: now.getTime() } } }), w.env)
  for (const status of ['failed', 'completed']) {
    const health = jobHealth(w.home, 'inbox-delivery', { status, startedAt: now.getTime() + 1000, error: 'Provider failure' }, w.env)
    assert.equal(health.status, status === 'failed' ? 'failed_run' : 'missing_report')
    assert.match(health.reason, /recovery failed after 3 attempts/)
  }
})

test('paused goal Ideas are held, including an old stale card, and deliver after resume', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'active' } } }), w.env)
  const c = write(w, { ...idea(), goal: 'example' }).ideas[0]
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'paused' } }, inbox: { ...s.inbox, [c.decision]: { ...s.inbox[c.decision], status: 'stale' } } }), w.env)
  assert.equal((await deliverInbox({ ...w, now: later })).status, 'hold')
  let state = readState(w.home, w.env)
  assert.equal(state.ideas[c.id].status, 'open')
  assert.equal(state.inbox[c.decision].status, 'pending')
  assert.equal(state.inbox[c.decision].ideaHeld, true)
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'active' } } }), w.env)
  w.orca.state.now = later.getTime()
  assert.equal((await deliverInbox({ ...w, now: later })).status, 'delivered')
  state = readState(w.home, w.env)
  assert.equal(state.inbox[c.decision].ideaHeld, false)
})

test('closed goal Ideas leave the live bank and enter the cited archive', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'active' } } }), w.env)
  const c = write(w, { ...idea(), goal: 'example' }).ideas[0]
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'closed' } } }), w.env)
  await deliverInbox({ ...w, now: later })
  assert.equal(readState(w.home, w.env).ideas[c.id], undefined)
  const record = JSON.parse(readFileSync(join(w.home, `mind/ideas/archive/${c.id}.json`)))
  assert.equal(record.status, 'closed'); assert.deepEqual(record.evidence, idea().evidence)
  assert.equal(write(w, idea()).ideas[0].status, 'closed')
})

function useLegacyIdeaReceipt(w, id) {
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [id]: { ...s.inbox[id], deliveredAt: null } } }), w.env)
}

for (const mode of ['goal closure', 'archive deadline', 'changed snapshot']) test(`retired Idea closes its dedicated item after ${mode}`, async () => {
  const { maintainIdeas } = await import('../lib/idea-lifecycle.mjs')
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'active' } } }), w.env)
  const card = write(w, { ...idea(), goal: 'example' }).ideas[0]
  const posted = await deliverInbox({ ...w, now })
  useLegacyIdeaReceipt(w, card.decision)
  if (mode === 'goal closure') updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'closed' } } }), w.env)
  if (mode === 'changed snapshot') updateState(w.home, s => ({ ...s, ideas: { ...s.ideas, [card.id]: { ...s.ideas[card.id], snapshot: 'updated' } } }), w.env)
  const archivedAt = mode === 'archive deadline' ? new Date(now.getTime() + 30 * 86400000) : later
  const deadline = mode === 'goal closure' ? archivedAt : new Date(archivedAt.getTime() + 30 * 86400000)
  if (mode !== 'goal closure') {
    maintainIdeas(w.home, w.env, archivedAt)
    assert.equal(readState(w.home, w.env).inbox[card.decision].itemClose, undefined)
    assert.equal(w.orca.state.itemStatuses[posted.item], 'needs-you')
    if (mode === 'archive deadline') {
      const grace = new Date(deadline.getTime() - 1)
      assert.equal((await resolveDecision({ ...w, id: card.decision, now: grace })).status, 'awaiting-owner')
    }
  }

  const precheck = await runPrecheck({ ...w, job: 'inbox-delivery', now: deadline })
  assert.equal(precheck.reason, 'resolved decision items ready to close')
  assert.deepEqual(readState(w.home, w.env).inbox[card.decision].itemClose, { item: posted.item })
  await deliverInbox({ ...w, now: deadline })
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
  const status = mode === 'goal closure' ? 'closed' : mode === 'archive deadline' ? 'expired' : 'stale'
  assert.equal((await resolveDecision({ ...w, id: card.decision, now: deadline })).status, status)
  maintainIdeas(w.home, w.env, deadline)
  assert.equal(readState(w.home, w.env).inbox[card.decision].itemClose, null)
})

test('capacity eviction retains dedicated Ideas for background answers', async () => {
  const { maintainIdeas, IDEA_RETENTION, lookupIdea } = await import('../lib/idea-lifecycle.mjs')
  const w = world()
  const card = write(w, idea()).ideas[0]
  const posted = await deliverInbox({ ...w, now })
  useLegacyIdeaReceipt(w, card.decision)
  const expired = new Date(now.getTime() + 31 * 86400000)
  const limit = IDEA_RETENTION.maxArchive
  try {
    IDEA_RETENTION.maxArchive = 0
    maintainIdeas(w.home, w.env, expired)
  } finally { IDEA_RETENTION.maxArchive = limit }
  assert.equal(existsSync(join(w.home, `mind/ideas/archive/${card.id}.json`)), false)
  answer(w, posted, 'No', { at: expired.toISOString() })
  await deliverInbox({ ...w, now: new Date(expired.getTime() + 60000) })
  assert.equal(lookupIdea(w.home, readState(w.home, w.env), card.id).status, 'rejected')
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
})

test('expired Ideas reject answers after goal closure, not the later scan', async () => {
  const { maintainIdeas, markGoalIdeasClosed } = await import('../lib/idea-lifecycle.mjs')
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'active' } } }), w.env)
  const card = write(w, { ...idea(), goal: 'example' }).ideas[0]
  const posted = await deliverInbox({ ...w, now })
  useLegacyIdeaReceipt(w, card.decision)
  const closed = now.getTime() + 31 * 86400000
  maintainIdeas(w.home, w.env, new Date(closed - 60000))
  updateState(w.home, s => markGoalIdeasClosed({ ...s, goals: { ...s.goals, example: { status: 'closed' } } }, 'example', closed), w.env)
  answer(w, posted, 'No', { at: new Date(closed + 1000).toISOString() })
  await deliverInbox({ ...w, now: new Date(closed + 60000) })
  assert.equal(readState(w.home, w.env).inbox[card.decision].status, 'expired')
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
})

test('the final archive scan preserves an in-window answer despite a newer late answer', async () => {
  const { maintainIdeas } = await import('../lib/idea-lifecycle.mjs')
  const w = world()
  const card = write(w, idea('Answer before the archive deadline')).ideas[0]
  const posted = await deliverInbox({ ...w, now })
  useLegacyIdeaReceipt(w, card.decision)
  const archived = new Date(now.getTime() + 30 * 86400000)
  const deadline = new Date(archived.getTime() + 30 * 86400000)
  maintainIdeas(w.home, w.env, archived)
  await runPrecheck({ ...w, job: 'inbox-delivery', now: new Date(deadline.getTime() - 60000) })
  const owner = answer(w, posted, 'No', { at: new Date(deadline.getTime() - 1000).toISOString() })
  answer(w, posted, "Yes, let's talk", { at: new Date(deadline.getTime() + 1000).toISOString() })
  const after = new Date(deadline.getTime() + 2000)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: after })).reason, 'resolved decision items ready to close')
  const saved = readState(w.home, w.env).inbox[card.decision]
  assert.equal(saved.status, 'rejected')
  assert.equal(saved.answer.event, owner.id)
  await deliverInbox({ ...w, now: after })
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
})

test('unanswered Ideas expire after 30 days; pruning full archives keeps posted answers and rejection identities', async () => {
  const { maintainIdeas, IDEA_RETENTION } = await import('../lib/idea-lifecycle.mjs')
  const w = world(); const [expired, rejected] = write(w, idea('Unanswered'), idea('Rejected identity')).ideas
  const d = await legacyBatch(w)
  const ask = w.orca.state.items[d.item].find(e => e.data.ask)
  const q = ask.data.ask.questions.find(q => q.prompt.includes(rejected.decision.slice(0, 8)))
  const ownerEvent = answer(w, d, `${q.prompt} → ${q.options[1].label}`)
  await resolveDecision({ ...w, id: rejected.decision, now: later })
  const day31 = new Date(now.getTime() + 31 * 86400000)
  maintainIdeas(w.home, w.env, day31)
  assert.equal(readState(w.home, w.env).inbox[expired.decision].status, 'expired')
  assert.equal(readState(w.home, w.env).ideas[expired.id], undefined)
  const afterArchive = new Date(day31.getTime() + IDEA_RETENTION.archiveMs + 1)
  maintainIdeas(w.home, w.env, afterArchive)
  assert.equal(existsSync(join(w.home, `mind/ideas/archive/${expired.id}.json`)), false)
  assert.equal(existsSync(join(w.home, `mind/ideas/archive/${rejected.id}.json`)), false)
  assert.equal((await import('../lib/idea-lifecycle.mjs')).readArchivedIdeaDecision(w.home, rejected.decision).answer.event, ownerEvent.id)
  assert.equal(writeIdeas(w.home, { ideas: [idea('Rejected identity')] }, w.env, afterArchive).ideas[0].status, 'rejected')
  // Legacy shared items stay open for other questions, even after pruning.
  assert.equal(w.orca.calls.some(args => args[2] === 'set' && Number(args[3]) === d.item && args.includes('done')), false)
  // A late owner answer still binds to the exact original posted question.
  const lateQuestion = ask.data.ask.questions.find(q => q.prompt.includes(expired.decision.slice(0, 8)))
  const late = w.orca.comment(d.item, `${lateQuestion.prompt} → ${lateQuestion.options[0].label}`, { at: new Date(afterArchive.getTime() + 1000).toISOString() }); late.data.answers = d.askEvent
  assert.equal((await resolveDecision({ ...w, id: expired.decision, now: afterArchive })).status, 'confirmed')
  assert.equal(readState(w.home, w.env).inbox[expired.decision].answer.event, late.id)
})

test('500 stranded Ideas plus 100 later writes never block; archive count and age stay bounded', async () => {
  const { maintainIdeas, IDEA_RETENTION, ideaDecisionId } = await import('../lib/idea-lifecycle.mjs')
  const { readdirSync } = await import('node:fs')
  const w = world(); const old = now.getTime() - 31 * 86400000
  // Reproduce a full pre-fix bank of stranded, closed-goal cards in one legacy fixture.
  const records = Array.from({ length: 500 }, (_, n) => {
    const input = idea(`Stranded ${n}`); const id = ideaIdentity(input.title)
    return { ...input, id, goal: 'closed-goal', status: 'open', createdAt: old, snapshot: id }
  })
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, 'closed-goal': { status: 'closed' } }, ideas: Object.fromEntries(records.map(i => [i.id, i])), inbox: Object.fromEntries(records.map(i => { const id = ideaDecisionId(i.id); return [id, { id, kind: 'idea', goal: i.goal, source: { kind: 'idea', id: i.id, snapshot: i.id }, subject: i.title, body: 'A cited legacy discussion card.', status: 'stale', createdAt: old }] })) }), w.env)
  for (let day = 0; day < 100; day++) {
    writeIdeas(w.home, { ideas: [idea(`Later ${day}`)] }, w.env, new Date(now.getTime() + day * 86400000))
    assert.ok(Object.values(readState(w.home, w.env).ideas).filter(i => i.status === 'open').length <= 30)
    assert.ok(readdirSync(join(w.home, 'mind/ideas/archive')).length <= IDEA_RETENTION.maxArchive)
  }
  const final = new Date(now.getTime() + 131 * 86400000)
  maintainIdeas(w.home, w.env, final)
  assert.equal(Object.keys(readState(w.home, w.env).ideas).length, 0)
  assert.equal(readdirSync(join(w.home, 'mind/ideas/identities')).length, 600)
  assert.equal(writeIdeas(w.home, { ideas: [idea('Stranded 0')] }, w.env, final).ideas[0].status, 'closed')
  maintainIdeas(w.home, w.env, new Date(final.getTime() + IDEA_RETENTION.archiveMs + 1))
  assert.equal(readdirSync(join(w.home, 'mind/ideas/archive')).length, 0)
  assert.equal(Object.keys(readState(w.home, w.env).inbox).length, 0)
})

for (const mode of ['owner', 'gone']) test(`owner-chat inspection clears recovery health after ${mode}, without re-posting or applying anything`, async () => {
  const w = world(); const session = fakeSession(w)
  w.orca.addItem(7)
  updateState(w.home, s => ({ ...s, inbox: { lost: { id: 'lost', item: 7, status: 'unrecoverable', recoveryError: { at: now.getTime(), attempts: 3 } } } }), w.env)
  const t = Object.fromEntries(allTools({ ...w, env: session.env, clock: () => now }).map(t => [t.name, t.handler]))
  assert.equal(jobHealth(w.home, 'inbox-delivery', null, w.env).status, 'source_failure')
  if (mode === 'owner') {
    w.orca.comment(7, 'Bot comment is not owner acknowledgement', { actor: { kind: 'bot' }, at: later.toISOString() })
    assert.equal((await t.decision_resolve({ id: 'lost' })).recovery_acknowledged, false)
    w.orca.comment(7, 'I have handled this item.', { at: later.toISOString() })
  } else { delete w.orca.state.items[7]; w.orca.state.missingItems.add('7') }
  assert.equal((await t.decision_resolve({ id: 'lost' })).recovery_acknowledged, true)
  assert.equal(jobHealth(w.home, 'inbox-delivery', null, w.env), null)
  assert.equal(readState(w.home, w.env).inbox.lost.status, 'unrecoverable')
  assert.ok(!w.orca.calls.some(a => a[2] === 'set' || a[2] === 'add'))
})

test('archive cleanup preserves owner-edited files and reports the retention exception', async () => {
  const { maintainIdeas, IDEA_RETENTION } = await import('../lib/idea-lifecycle.mjs')
  const w = world(); const c = write(w, idea('Keep owner text')).ideas[0]
  maintainIdeas(w.home, w.env, new Date(now.getTime() + 31 * 86400000))
  const archive = join(w.home, `mind/ideas/archive/${c.id}.json`)
  const ownerText = readFileSync(archive, 'utf8') + '\nOwner annotation\n'
  writeFileSync(archive, ownerText)
  const markdown = join(w.home, `mind/ideas/${c.id}.md`)
  writeFileSync(markdown, 'Owner replacement.\n')
  maintainIdeas(w.home, w.env, new Date(now.getTime() + 31 * 86400000 + IDEA_RETENTION.archiveMs + 1))
  assert.equal(readFileSync(archive, 'utf8'), ownerText)
  assert.equal(readFileSync(markdown, 'utf8'), 'Owner replacement.\n')
  assert.match(jobHealth(w.home, 'ideas', null, w.env).reason, /archive was edited/)
})

test('maintenance serializes archive writes and pruning, and recovers an expired maintenance lease', async () => {
  const { maintainIdeas } = await import('../lib/idea-lifecycle.mjs')
  const w = world(); const c = write(w, idea()).ideas[0]
  const expired = new Date(now.getTime() + 31 * 86400000)
  updateState(w.home, s => ({ ...s, ideaMaintenance: { token: 'another-writer', until: expired.getTime() + 60000 } }), w.env)
  maintainIdeas(w.home, w.env, expired)
  assert.equal(readState(w.home, w.env).ideas[c.id].status, 'open')
  maintainIdeas(w.home, w.env, new Date(expired.getTime() + 60001))
  assert.equal(readState(w.home, w.env).ideas[c.id], undefined)
  assert.equal(readState(w.home, w.env).ideaMaintenance, null)
})

test('owner pause/resume and close tools reconcile Idea lifecycle immediately', async () => {
  const { withApproval } = await import('./helpers.mjs')
  const w = world(); const session = fakeSession(w)
  mkdirSync(join(w.home, 'goals/example'), { recursive: true })
  writeFileSync(join(w.home, 'goals/example/GOAL.md'), '---\ntitle: Example\nkind: project\n---\nRead only.\n')
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'active', item: 7, title: 'Example', kind: 'project', files: true, checkin: null } } }), w.env)
  w.orca.addItem(7)
  const c = write(w, { ...idea(), goal: 'example' }).ideas[0]
  const t = Object.fromEntries(allTools({ ...w, env: session.env, clock: () => now }).map(t => [t.name, t.handler]))
  for (const action of ['pause', 'resume']) {
    await withApproval(() => t.goal_control({ slug: 'example', action }), w.orca, 7, later.toISOString())
    assert.equal(readState(w.home, w.env).inbox[c.decision].ideaHeld, action === 'pause')
  }
  const list = w.orca.listAutomations.bind(w.orca)
  let cleanupObserved = false
  w.orca.listAutomations = async () => {
    if (readState(w.home, w.env).goals.example.status === 'closed') {
      cleanupObserved = Boolean(readState(w.home, w.env).ideas[c.id])
    }
    return list()
  }
  await withApproval(() => t.goal_close({ slug: 'example', reason: 'Finished this example.' }), w.orca, 7, later.toISOString())
  assert.equal(cleanupObserved, true, 'automation cleanup runs before fallible Idea archival')
  assert.equal(readState(w.home, w.env).ideas[c.id], undefined)
  assert.equal(readState(w.home, w.env).inbox[c.decision].status, 'closed')
})

test('retention repairs a crash between archive pruning and the state checkpoint', async () => {
  const { maintainIdeas } = await import('../lib/idea-lifecycle.mjs')
  const { removeInHome } = await import('../lib/files.mjs')
  const w = world(); const c = write(w, idea('Prune checkpoint')).ideas[0]
  const at = new Date(now.getTime() + 31 * 86400000)
  maintainIdeas(w.home, w.env, at)
  removeInHome(w.home, `mind/ideas/archive/${c.id}.json`, w.env)
  assert.ok(readState(w.home, w.env).inbox[c.decision])
  maintainIdeas(w.home, w.env, at)
  assert.equal(readState(w.home, w.env).inbox[c.decision], undefined)
  assert.equal(writeIdeas(w.home, { ideas: [idea('Prune checkpoint')] }, w.env, at).ideas[0].status, 'expired')
})

test('a late owner deferral during archive grace still snoozes the original Idea and can be decided later', async () => {
  const { maintainIdeas } = await import('../lib/idea-lifecycle.mjs')
  const w = world(); const c = write(w, idea('Late deferral')).ideas[0]
  const d = await deliverInbox({ ...w, now })
  useLegacyIdeaReceipt(w, c.decision)
  maintainIdeas(w.home, w.env, new Date(now.getTime() + 31 * 86400000))
  const lateTime = new Date(now.getTime() + 45 * 86400000)
  maintainIdeas(w.home, w.env, lateTime)
  assert.equal(existsSync(join(w.home, `mind/ideas/archive/${c.id}.json`)), true)
  const deferred = w.orca.comment(d.item, 'Not now', { at: lateTime.toISOString() }); deferred.data.answers = d.askEvent
  assert.equal((await resolveDecision({ ...w, id: c.decision, now: lateTime })).status, 'snoozed')
  assert.equal(writeIdeas(w.home, { ideas: [idea('Late deferral')] }, w.env, lateTime).ideas[0].status, 'pending')
  assert.equal((await deliverInbox({ ...w, now: new Date(lateTime.getTime() + 86400000) })).status, 'hold')
  const next = new Date(lateTime.getTime() + 8 * 86400000); w.orca.state.now = next.getTime()
  const again = await deliverInbox({ ...w, now: next })
  assert.equal(again.status, 'delivered')
  const reply = w.orca.comment(again.item, 'No', { at: new Date(next.getTime() + 1000).toISOString() }); reply.data.answers = again.askEvent
  assert.equal((await resolveDecision({ ...w, id: c.decision, now: next })).status, 'rejected')
  assert.deepEqual(readState(w.home, w.env).inbox[c.decision].answerHistory.map(a => a.event), [deferred.id, reply.id])
})

test('archived Idea answer polling has a per-run cap, daily spacing and a deadline', async () => {
  const w = world(); const c = write(w, idea('Bounded archived scan')).ideas[0]
  const posted = await deliverInbox({ ...w, now })
  useLegacyIdeaReceipt(w, c.decision)
  const at = new Date(now.getTime() + 31 * 86400000)
  const { maintainIdeas } = await import('../lib/idea-lifecycle.mjs')
  maintainIdeas(w.home, w.env, at)
  const original = readState(w.home, w.env).inbox[c.decision]
  updateState(w.home, s => ({ ...s, inbox: Object.fromEntries(Array.from({ length: 120 }, (_, i) => { const id = i ? `expired-${String(i).padStart(3, '0')}` : c.decision; return [id, { ...original, id }] })) }), w.env)
  let reads = 0; const show = w.orca.itemShow.bind(w.orca)
  w.orca.itemShow = async (...args) => { reads++; return show(...args) }
  await deliverInbox({ ...w, now: at })
  assert.ok(reads > 0 && reads <= 4, `read ${reads} archived items`)
  const scanned = Object.values(readState(w.home, w.env).inbox).filter(e => e.lastAnswerScan).map(e => e.id)
  assert.equal(scanned.length, 4)
  reads = 0; await deliverInbox({ ...w, now: at })
  assert.ok(reads <= 4)
  assert.equal(Object.values(readState(w.home, w.env).inbox).filter(e => e.lastAnswerScan).length, 8)
  reads = 0; const late = new Date(at.getTime() + 31 * 86400000)
  await deliverInbox({ ...w, now: late })
  assert.equal(reads, 0)
  const reply = w.orca.comment(posted.item, 'No', { at: late.toISOString() }); reply.data.answers = posted.askEvent
  assert.equal((await resolveDecision({ ...w, id: c.decision, now: late })).status, 'rejected')
})

test('held Ideas do not fill deliverable capacity', () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, paused: { status: 'paused' } }, ideas: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`held-${i}`, { id: `held-${i}`, title: `Held ${i}`, status: 'open', goal: 'paused', createdAt: now.getTime(), snapshot: 'held' }])) }), w.env)
  assert.equal(write(w, idea('Deliverable despite held bank')).ideas[0].status, 'pending')
  assert.equal(Object.values(readState(w.home, w.env).ideas).filter(i => i.goal === 'paused').length, 500)
})

test('retention warnings preserve newer failures and clear after an archive is repaired', async () => {
  const { maintainIdeas } = await import('../lib/idea-lifecycle.mjs')
  const w = world(); const c = write(w, idea('Repair archive')).ideas[0]
  const expired = new Date(now.getTime() + 31 * 86400000)
  maintainIdeas(w.home, w.env, expired)
  const path = join(w.home, `mind/ideas/archive/${c.id}.json`), original = readFileSync(path, 'utf8')
  writeFileSync(path, `${original}\nOwner edit`)
  const prune = new Date(expired.getTime() + 91 * 86400000)
  maintainIdeas(w.home, w.env, prune)
  updateState(w.home, s => ({ ...s, health: { ...s.health, ideas: { status: 'ok', started: now.getTime(), finished: now.getTime() } } }), w.env)
  const run = { status: 'failed', startedAt: later.toISOString(), error: 'new failure' }
  assert.equal(jobHealth(w.home, 'ideas', run, w.env, prune.getTime()).status, 'failed_run')
  assert.match(jobHealth(w.home, 'ideas', run, w.env, prune.getTime()).reason, /new failure/)
  assert.equal(jobHealth(w.home, 'ideas', { ...run, status: 'completed' }, w.env, prune.getTime()).status, 'missing_report')
  writeFileSync(path, original); maintainIdeas(w.home, w.env, prune)
  assert.deepEqual(readState(w.home, w.env).ideaRetentionErrors, [])
  assert.equal(jobHealth(w.home, 'ideas', null, w.env, prune.getTime()).status, 'ok')
})

test('recreating delivery retains the last observed custom trigger', async () => {
  const w = world()
  await apply(await plan({ ...w, pluginRoot, nodePath: process.execPath }), { ...w, pluginRoot })
  const delivery = w.orca.state.automations.find(a => a.name.endsWith('inbox-delivery'))
  assert.ok(delivery)
  const trigger = 'FREQ=HOURLY;BYMINUTE=37'
  delivery.rrule = trigger
  await apply(await plan({ ...w, pluginRoot, nodePath: process.execPath }), { ...w, pluginRoot })
  assert.equal(readState(w.home, w.env).deliveryPolicy.trigger, trigger)
  w.orca.state.automations = w.orca.state.automations.filter(a => a.id !== delivery.id)
  await apply(await plan({ ...w, pluginRoot, nodePath: process.execPath }), { ...w, pluginRoot })
  assert.equal(w.orca.state.automations.find(a => a.name.endsWith('inbox-delivery')).rrule, trigger)
})

test('a brief outage cannot quarantine a retirement; a sustained failure permits a fresh source ask', async () => {
  const w = world(); seedRetirement(w)
  const call = w.orca.call; let fail = true
  w.orca.call = async args => { const result = await call(args); if (fail && args[2] === 'set') { fail = false; throw new Error('lost retirement reply') }; return result }
  await assert.rejects(deliverInbox({ ...w, now }), /lost retirement reply/)
  const original = Object.values(readState(w.home, w.env).inbox)[0]
  const show = w.orca.itemShow; w.orca.itemShow = async () => { throw new Error('brief outage') }
  await deliverInbox({ ...w, now })
  for (let i = 1; i <= 4; i++) await deliverInbox({ ...w, now: new Date(now.getTime() + i * 60000) })
  assert.equal(readState(w.home, w.env).inbox[original.id].status, 'pending')
  assert.equal(readState(w.home, w.env).inbox[original.id].recoveryError.attempts, 3)
  w.orca.itemShow = show
  const afterHour = new Date(now.getTime() + 3600001)
  assert.equal((await deliverInbox({ ...w, now: afterHour })).recovered, true)
  assert.equal(Object.values(w.orca.state.items).flat().filter(e => e.data.ask).length, 1)
  // A genuinely unrecoverable lead must not suppress its source forever.
  const lead = { id: 'retry-lead', status: 'open', statement: 'A recurring synthetic check', confidence: 'high', evidence: ['[chat:synthetic]'] }
  updateState(w.home, s => ({ ...s, leads: { [lead.id]: lead } }), w.env)
  const { enqueueLead } = await import('../lib/inbox.mjs')
  const first = enqueueLead(w.home, lead, w.env, now)
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [first.id]: { ...s.inbox[first.id], status: 'unrecoverable', recoveryError: { attempts: 6, firstAt: now.getTime(), at: now.getTime() + 86400000 } } } }), w.env)
  const retry = enqueueLead(w.home, lead, w.env, now)
  assert.notEqual(retry.id, first.id)
  assert.equal(retry.status, 'pending')
  assert.equal(enqueueLead(w.home, lead, w.env, now).id, retry.id)
  assert.equal(jobHealth(w.home, 'inbox-delivery', null, w.env).status, 'source_failure')
})

test('posted Idea bodies leave state under archive retention while late batch answers remain verifiable', async () => {
  const { maintainIdeas, readArchivedIdeaDecision, ideaDecisionId } = await import('../lib/idea-lifecycle.mjs')
  const w = world(); const cards = write(w, idea('Retained first'), idea('Retained second')).ideas
  const posted = await legacyBatch(w)
  const expired = new Date(now.getTime() + 31 * 86400000)
  maintainIdeas(w.home, w.env, expired)
  const originals = readState(w.home, w.env).inbox
  // Simulate many posted terminal days, each with the maximum card body.
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, ...Object.fromEntries(Array.from({ length: 600 }, (_, i) => { const id = i.toString(16).padStart(32, '0'); const decision = ideaDecisionId(id); return [decision, { ...originals[cards[0].decision], id: decision, source: { kind: 'idea', id, snapshot: 'old' }, batch: null, body: 'x'.repeat(4000) }] })) } }), w.env)
  // Identities normally precede pruning. Seed synthetic immutable receipts.
  const { createAtomicExclusiveInHome } = await import('../lib/files.mjs')
  for (let i = 0; i < 600; i++) { const id = i.toString(16).padStart(32, '0'); createAtomicExclusiveInHome(w.home, `mind/ideas/identities/${id}.json`, JSON.stringify({ id, status: 'expired', archivedAt: expired.getTime() }), w.env) }
  const old = new Date(expired.getTime() + 91 * 86400000)
  maintainIdeas(w.home, w.env, old)
  assert.deepEqual(readState(w.home, w.env).ideaRetentionErrors, [])
  assert.equal(Object.keys(readState(w.home, w.env).inbox).length, 0)
  assert.ok(Buffer.byteLength(JSON.stringify(readState(w.home, w.env))) < 20000)
  maintainIdeas(w.home, w.env, new Date(old.getTime() + 86400000))
  assert.equal(Object.keys(readState(w.home, w.env).inbox).length, 0)
  assert.ok(readArchivedIdeaDecision(w.home, cards[0].decision))
  const ask = w.orca.state.items[posted.item].find(e => e.data.ask)
  const q = ask.data.ask.questions.find(q => q.prompt.includes(cards[0].decision.slice(0, 8)))
  const reply = w.orca.comment(posted.item, `${q.prompt} → ${q.options[1].label}`, { at: old.toISOString() }); reply.data.answers = posted.askEvent
  assert.equal((await resolveDecision({ ...w, id: cards[0].decision, now: old })).status, 'rejected')
  maintainIdeas(w.home, w.env, old)
  assert.equal(Object.keys(readState(w.home, w.env).inbox).length, 0)
  assert.equal(writeIdeas(w.home, { ideas: [idea('Retained first')] }, w.env, old).ideas[0].status, 'rejected')
})


test('Feed suppresses legacy forget deliveries and answers by kind or source before retirement', () => {
  const w = fakeWorld()
  const entry = { id: 'legacy', kind: 'forget', subject: 'Stale question', body: 'Old memory question.', deliveredAt: Date.now(), item: 7, askEvent: 'ask', status: 'delivered', answer: { answer: 'Review', event: 'answer', at: new Date().toISOString() } }
  updateState(w.home, s => ({ ...s, inbox: { kindOnly: entry, sourceOnly: { ...entry, kind: 'repair', source: { kind: 'forget' } }, repair: { ...entry, id: 'repair', kind: 'repair' } } }), w.env)
  const cards = feedPage(w.home, {}, w.env).cards
  assert.equal(cards.length, 2)
  assert.ok(cards.every(card => card.decision === 'repair'))
})

test('Ideas require an active goal and cannot use report messages as another delivery path', () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, paused: { status: 'paused' }, closed: { status: 'closed' } } }), w.env)
  for (const goal of [undefined, 'unknown', 'paused', 'closed']) {
    assert.throws(() => write(w, { ...idea(), goal }), /active goal/)
  }
  assert.throws(() => tools(w).run_report({
    job: 'ideas', status: 'ok', no_change: true, summary: 'Checked for new proposals.',
    message: { kind: 'repair', subject: 'Review the open change', body: 'This review is waiting.' },
  }), /use idea_write/)
  assert.deepEqual(Object.keys(readState(w.home, w.env).inbox || {}), [])
  assert.equal(write(w, idea()).ideas[0].status, 'pending')
})

test('unlinked legacy Ideas stay out of delivery while already posted asks keep their owner buttons', async () => {
  const w = world()
  const posted = write(w, idea('Discuss the prior design')).ideas[0]
  const ask = await deliverInbox({ ...w, now })
  const reminder = write(w, idea('Review the open change')).ideas[0]
  const proposal = write(w, idea('Try a faster verification step')).ideas[0]
  updateState(w.home, s => {
    const ideas = { ...s.ideas }
    const inbox = { ...s.inbox }
    for (const { id, decision } of [posted, reminder]) {
      ideas[id] = { ...ideas[id], goal: null }
      inbox[decision] = { ...inbox[decision], goal: null }
    }
    return { ...s, ideas, inbox }
  }, w.env)
  answer(w, ask, "Yes, let's talk")
  assert.equal((await resolveDecision({ ...w, id: posted.decision, now: later })).status, 'confirmed')
  assert.equal((await deliverInbox({ ...w, now: later })).id, proposal.decision)
  assert.notEqual(readState(w.home, w.env).inbox[reminder.decision].status, 'delivered')
})

test('enrollment refreshes the job split and applies or revokes the Dream forget opt-in', async () => {
  const w = world()
  const preview = settings => plan({ ...w, pluginRoot, nodePath: process.execPath, settings, now })
  const reconcile = async settings => apply(await preview(settings), { ...w, pluginRoot, now })
  await reconcile({})
  assert.notEqual(readState(w.home, w.env).dreamForgetCommands, true)
  const ideas = readFileSync(join(w.home, 'mind/jobs/ideas.md'), 'utf8')
  const delivery = readFileSync(join(w.home, 'mind/jobs/inbox-delivery.md'), 'utf8')
  assert.match(ideas, /failing checks, and open reviews/)
  assert.match(delivery, /Orca Look around/)
  assert.match(readFileSync(join(w.home, 'mind/jobs/dream.md'), 'utf8'), /Tidy-up on or unknown, the report records review notes only/)
  await reconcile({ dreamForgetBots: w.bot })
  assert.equal(readState(w.home, w.env).dreamForgetCommands, true)
  assert.ok(!(await preview({ dreamForgetBots: w.bot })).steps.some(s => s.kind === 'record-dream-forget'))
  await reconcile({ dreamForgetBots: '' })
  assert.equal(readState(w.home, w.env).dreamForgetCommands, false)
})

test('archived scans rotate past identity-pending answers and retry them when sign-in returns', async () => {
  const { maintainIdeas } = await import('../lib/idea-lifecycle.mjs')
  const { recordInboxAnswers } = await import('../lib/inbox.mjs')
  const w = world()
  const card = write(w, idea('Archived reply rotation')).ideas[0]
  const posted = await deliverInbox({ ...w, now })
  useLegacyIdeaReceipt(w, card.decision)
  const archivedAt = new Date(now.getTime() + 31 * 86400000)
  maintainIdeas(w.home, w.env, archivedAt)
  const entry = readState(w.home, w.env).inbox[card.decision]
  const laterId = 'zz-legacy'
  const legacyItem = w.orca.addItem(posted.item + 1)
  w.orca.state.items[legacyItem] = [...w.orca.state.items[posted.item]]
  const addReply = (item, actor) => {
    const answer = w.orca.comment(item, 'No', { actor, at: archivedAt.toISOString() })
    answer.data.answers = posted.askEvent
    return answer.id
  }
  const pending = addReply(posted.item, { kind: 'owner', person: { accountId: 'fixture-owner' } })
  const legacy = addReply(legacyItem, { kind: 'owner' })
  const pendingIds = ['first', 'second', 'third', 'fourth']
  updateState(w.home, s => ({
    ...s,
    inbox: Object.fromEntries([
      ...pendingIds.map(id => [id, { ...entry, id, source: null }]),
      [laterId, { ...entry, id: laterId, item: legacyItem, source: null }],
    ]),
  }), w.env)
  let signedIn = false
  const call = w.orca.call
  w.orca.call = async args => args[0] === 'auth'
    ? signedIn ? { state: 'signed-in', userId: 'fixture-owner' } : { state: 'signed-out' }
    : call(args)
  const scan = offset => recordInboxAnswers({ ...w, now: new Date(+archivedAt + offset) })
  const entries = () => readState(w.home, w.env).inbox
  await scan(1)
  assert.ok(pendingIds.every(id => entries()[id].answerScanAt && !entries()[id].answer))
  assert.equal(entries()[laterId].answer, undefined)
  await scan(2)
  assert.equal(entries()[laterId].answer?.event, legacy)
  signedIn = true
  await scan(3)
  assert.ok(pendingIds.every(id => entries()[id].answer?.event === pending))
})
