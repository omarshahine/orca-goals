import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs, { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'
import { enqueueDecision, enqueueLead, deliverInbox, pendingDecisions, prepareDelivery, shortHeadline, resolveDecision, deferredDecisions, pausedSubjects } from '../lib/inbox.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { syncBuiltinESMExports } from 'node:module'
import { readState, updateState } from '../lib/state.mjs'
const now = new Date('2026-12-05T10:00:00Z')
function world() {
  const w = { ...fakeWorld(), orca: fakeOrca() }
  w.orca.state.now = now.getTime()
  updateState(w.home, s => ({ ...s, goals: { fixture: { status: 'active' } }, deliveryPolicy: { limit: 1, start: '08:00', end: '20:00', timezone: 'UTC' } }), w.env)
  return w
}
const entry = (w, subject = 'Add a check for a blocked prompt') => enqueueDecision(w.home, { kind: 'idea', goal: 'fixture', subject, body: 'Why now: A recent check failed.\n\nExpected value: Easier recovery.\n\nEvidence:\n- A full evidence record.' }, w.env, now)

test('one card, word-bounded title, short named ask and three-line context without decision codes', async () => {
  const w = world()
  const c = entry(w, 'Add a check for a blocked prompt with a helpful explanation that gives you useful next steps')
  entry(w, 'An unrelated idea'); entry(w, 'Another unrelated idea')
  const delivered = await deliverInbox({ ...w, now })
  const add = w.orca.calls.find(a => a[2] === 'add')
  const title = add[add.indexOf('--title') + 1]
  assert.ok(title.length <= 70)
  assert.ok(c.subject.startsWith(title + ' '))
  const ask = w.orca.state.items[delivered.item].find(e => e.data.ask).data.ask
  assert.equal(ask.questions.length, 1)
  const q = ask.questions[0]
  assert.ok(q.prompt.length <= 140); assert.match(q.prompt, /^Discuss the idea "Add a check.*"\?$/)
  assert.deepEqual(q.options.map(o => o.label), ["Yes, let's talk", 'Not now', 'No'])
  assert.equal(ask.context.split('\n').length, 3)
  assert.ok(ask.context.split('\n').every(line => line.length <= 110))
  assert.match(ask.context, /Yes opens a discussion only/)
  assert.doesNotMatch(ask.context, /Evidence|Expected value/)
  assert.doesNotMatch(JSON.stringify({ title, ask }), /[a-f0-9]{8,}/)
  const evidence = readFileSync(add[add.indexOf('--description-file') + 1], 'utf8')
  assert.match(evidence, /A full evidence record/)
  assert.equal(Object.keys(w.orca.state.items).length, 1)
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold', 'daily allowance is shared across runs')
  assert.equal(Object.keys(w.orca.state.items).length, 1)
})

test('headlines strip formatting and codes and never end inside a word', () => {
  assert.equal(shortHeadline('**A useful idea** (5aa52db9)'), 'A useful idea')
  assert.equal(shortHeadline('Useful words with more words', 15), 'Useful words')
  assert.ok(shortHeadline('x'.repeat(200)).length <= 70)
})

for (const kind of ['idea', 'lead']) for (const location of ['index', 'file', 'bank']) test(`${kind} defers a parked subject from ${location} and reports it without spending a slot`, async () => {
  const w = world()
  const text = 'The owner parked the example project.'
  if (location === 'index') writeFileSync(join(w.home, 'MEMORY.md'), text)
  if (location === 'file') writeFileSync(join(w.home, 'memory', 'rules.md'), 'Example project is paused.')
  if (location === 'bank') updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims: { hold: { id: 'hold', bank: 'world', scope: 'owner', text, date: '2026-12-05' } }, exclusions: {} } }), w.env)
  const lead = { id: 'example', statement: 'Improve the example project', kind: 'project', status: 'open', confidence: 'high', evidence: ['A repeated owner request.'] }
  if (kind === 'lead') updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  const c = kind === 'idea' ? entry(w, 'Improve the example project') : enqueueLead(w.home, lead, w.env, now)
  assert.equal(pendingDecisions(w.home, w.env, now).length, 0)
  const held = await deliverInbox({ ...w, now })
  assert.equal(held.status, 'hold'); assert.equal(held.deferred.length, 1)
  assert.match(held.deferred[0].reason, /paused or parked/)
  assert.equal(w.orca.calls.length, 0)
  assert.equal(readState(w.home, w.env).inbox[c.id].status, 'pending')
  entry(w, 'An unrelated discussion')
  const next = await deliverInbox({ ...w, now })
  assert.equal(next.status, 'delivered'); assert.notEqual(next.id, c.id)
  assert.equal(next.deferred.length, 1)
})

test('a pause added after reservation still prevents the ask', async () => {
  const w = world(); entry(w, 'Improve the example project')
  const reservation = prepareDelivery(w.home, w.env, now)
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is paused.')
  assert.equal((await deliverInbox({ ...w, now, token: reservation.token })).status, 'hold')
  assert.equal(Object.keys(w.orca.state.items).length, 0)
})

test('paused goal cards remain pending and send no notification', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, example: { status: 'paused' } } }), w.env)
  enqueueDecision(w.home, { kind: 'idea', subject: 'Improve the example', body: 'Discuss only.', goal: 'example' }, w.env, now)
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold')
  assert.equal(w.orca.calls.length, 0)
})


test('an updated owner hold releases the pending card and cannot match part of another word', async () => {
  const w = world(); entry(w, 'Start the example project')
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is parked.')
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold')
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is active. Art is paused.')
  assert.deepEqual(pausedSubjects(w.home, w.env, now), ['art'], 'the second sentence really supplies a hold, which must not match inside Start')
  assert.equal((await deliverInbox({ ...w, now })).status, 'delivered')
})

test('maximum-length source headlines still produce one complete question under 140 characters', async () => {
  const w = world(); entry(w, ('Discuss a useful improvement ').repeat(6).trim())
  const d = await deliverInbox({ ...w, now })
  const q = w.orca.state.items[d.item].find(e => e.data.ask).data.ask.questions[0].prompt
  assert.ok(q.length <= 140); assert.ok(q.endsWith('"?'))
})


test('memory dates ignore the home folder and file holds survive newer banks', () => {
  const w = fakeWorld({ folder: 'fixture-2025-01-01' })
  writeFileSync(join(w.home, 'memory/a-2026-02-01.md'), 'Example project is paused.')
  writeFileSync(join(w.home, 'memory/b-2026-01-01.md'), 'Example project is active.')
  assert.deepEqual(pausedSubjects(w.home, w.env, now), ['example project'])
  updateState(w.home, s => ({ ...s, memoryBank: { schema: 999 } }), w.env)
  assert.deepEqual(pausedSubjects(w.home, w.env, now), ['example project'])
})

test('deferred reports use the policy day and skip unchanged snoozes', async () => {
  const w = world(); const c = entry(w)
  const time = new Date('2026-12-05T12:00:00Z')
  const timezone = time.getDate() === 5 ? 'Pacific/Kiritimati' : 'UTC'
  updateState(w.home, s => ({ ...s, deliveryPolicy: { ...s.deliveryPolicy, timezone }, inbox: {
    [c.id]: { ...c, snoozeUntil: time.getTime() + 86400000 },
  } }), w.env)
  const first = await runPrecheck({ ...w, job: 'inbox-delivery', now: time })
  assert.ok(first.report.includes(time.getDate() === 5 ? '2026-12-06' : '2026-12-05'))
  const path = join(w.home, first.report); const original = readFileSync(path, 'utf8')
  await runPrecheck({ ...w, job: 'inbox-delivery', now: new Date(time.getTime() + 60000) })
  assert.equal(readFileSync(path, 'utf8'), original)
})

test('unposted batch cleanup closes only its abandoned item', async () => {
  const w = world(); const ids = [entry(w).id, entry(w, 'Other idea').id]
  const item = w.orca.addItem(10)
  updateState(w.home, s => ({ ...s, inbox: Object.fromEntries(ids.map(id => [id, { ...s.inbox[id], item, batch: { ids } }])) }), w.env)
  const d = await deliverInbox({ ...w, now })
  assert.equal(w.orca.state.itemStatuses[item], 'done')
  assert.notEqual(d.item, item)
  assert.equal(d.ids.length, 1)
})

test('a pending legacy batch with a retained ask recovers for single delivery', async () => {
  const w = world(); const c = entry(w); const item = w.orca.addItem(10)
  updateState(w.home, s => ({ ...s, inbox: { [c.id]: { ...c, item, askEvent: 'previous', batch: { ids: [c.id] } } } }), w.env)
  const { token } = prepareDelivery(w.home, w.env, now)
  assert.equal((await deliverInbox({ ...w, now, token })).status, 'hold')
  const pending = readState(w.home, w.env).inbox[c.id]
  assert.ok(!pending.posting && !pending.batch && !pending.item && !pending.askEvent)
  const d = await deliverInbox({ ...w, now })
  assert.equal(d.status, 'delivered')
  assert.deepEqual(d.ids, [c.id])
  assert.notEqual(d.item, item)
  assert.equal(w.orca.state.items[d.item].find(e => e.data.ask).data.ask.questions.length, 1)
})

test('an unreadable pending batch backs off without blocking another card', async () => {
  const w = world(); const c = entry(w); const item = w.orca.addItem(10)
  const other = entry(w, 'Another discussion')
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [c.id]: {
    ...c, priority: 3, item, askEvent: 'previous', batch: { ids: [c.id] },
  } } }), w.env)
  const show = w.orca.itemShow.bind(w.orca)
  w.orca.itemShow = async (number, after) => {
    if (number === item) throw new Error('unavailable')
    return show(number, after)
  }
  assert.equal((await deliverInbox({ ...w, now })).id, other.id)
  const pending = readState(w.home, w.env).inbox[c.id]
  assert.ok(pending.recoveryError.retryAt > now.getTime())
  assert.equal(pending.item, item)
  assert.ok(!pending.posting)
})

test('an unposted legacy batch dissolves before a single-card delivery', async () => {
  const w = world(); const a = entry(w, 'First idea'); const b = entry(w, 'Second idea')
  const ids = [a.id, b.id]
  updateState(w.home, s => ({ ...s, inbox: Object.fromEntries(Object.entries(s.inbox).map(([id, e]) => [id, { ...e, batch: { ids } }])) }), w.env)
  const d = await deliverInbox({ ...w, now })
  assert.equal(d.ids.length, 1)
  assert.equal(Object.keys(w.orca.state.items).length, 1)
  assert.equal(w.orca.state.items[d.item].find(e => e.data.ask).data.ask.questions.length, 1)
  assert.equal(Object.values(readState(w.home, w.env).inbox).filter(e => e.status === 'pending').length, 1)
})


test('lead evidence files retain every citation outside the short question', async () => {
  const w = world()
  assert.match(allTools(w).find(t => t.name === 'idea_write').description, /Yes opens a discussion only/)
  const lead = { id: 'example', statement: 'Improve a recurring workflow', kind: 'project', status: 'open', confidence: 'high', evidence: ['First source.', 'Second source.', 'Third source.'] }
  updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  enqueueLead(w.home, lead, w.env, now)
  const d = await deliverInbox({ ...w, now })
  const add = w.orca.calls.find(a => a[2] === 'add')
  const evidence = readFileSync(add[add.indexOf('--description-file') + 1], 'utf8')
  for (const citation of lead.evidence) assert.ok(evidence.includes(citation))
  const context = w.orca.state.items[d.item].find(e => e.data.ask).data.ask.context
  assert.match(w.orca.state.items[d.item].find(e => e.data.ask).data.ask.questions[0].prompt, /^Discuss the lead /)
  assert.doesNotMatch(context, /Second source|Third source/)
  assert.equal(context.split('\n').length, 3)
})


test('an old item created before a failed ask upgrades to readable labels before posting', async () => {
  const w = world(); const c = entry(w)
  const item = w.orca.addItem(1)
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [c.id]: { ...s.inbox[c.id], item } } }), w.env)
  const d = await deliverInbox({ ...w, now })
  assert.equal(d.item, item)
  const ask = w.orca.state.items[item].find(e => e.data.ask).data.ask
  assert.deepEqual(ask.questions[0].options.map(o => o.label), ["Yes, let's talk", 'Not now', 'No'])
  assert.doesNotMatch(JSON.stringify(ask), /[a-f0-9]{8,}/)
  assert.equal(ask.context.split('\n').length, 3)
})


for (const text of ['This is paused.', 'That is parked.', 'Everything is parked.', 'Work is paused.', 'The project is paused.', 'Our work is parked.', 'This one is paused.', 'The current project is parked.']) test(`generic pause statements hold no named subject: ${text}`, async () => {
  const w = world(); entry(w, 'Improve this project and its work')
  writeFileSync(join(w.home, 'MEMORY.md'), text)
  assert.equal((await deliverInbox({ ...w, now })).status, 'delivered')
})

for (const scope of ['owner', 'owner:preferences', 'owner-chat:example', 'third-party:example', 'project:example', 'ownerish']) test(`pause claims only apply in owner scopes: ${scope}`, async () => {
  const w = world(); entry(w, 'Improve the example project')
  updateState(w.home, s => ({ ...s, memoryBank: { schema: 1, revision: 1, claims: { hold: { id: 'hold', bank: 'world', scope, text: 'Example project is paused.', date: '2026-12-05' } }, exclusions: {} } }), w.env)
  assert.equal((await deliverInbox({ ...w, now })).status, scope === 'owner' || scope.startsWith('owner:') || scope.startsWith('owner-chat:') ? 'hold' : 'delivered')
})

test('an unreadable memory directory is skipped and delivery reads the memory tree only once', async t => {
  const w = world(); entry(w)
  const read = fs.readdirSync; let reads = 0
  t.mock.method(fs, 'readdirSync', (path, ...args) => {
    if (String(path) === join(w.home, 'memory')) { reads++; throw Object.assign(new Error('Unreadable directory'), { code: 'EACCES' }) }
    return read(path, ...args)
  })
  syncBuiltinESMExports()
  try { assert.equal((await deliverInbox({ ...w, now })).status, 'delivered'); assert.equal(reads, 1) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})

test('deferred cards report snoozed or paused reasons and exclude unavailable sources', () => {
  const w = world()
  const paused = entry(w, 'Paused example project')
  const snoozed = entry(w, 'Snoozed example project')
  const stale = entry(w, 'Stale example project')
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is paused.')
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [snoozed.id]: { ...s.inbox[snoozed.id], snoozeUntil: now.getTime() + 86400000 }, [stale.id]: { ...s.inbox[stale.id], source: { kind: 'idea', id: '0'.repeat(32), snapshot: 'missing' } } } }), w.env)
  const reasons = Object.fromEntries(deferredDecisions(w.home, w.env, now).map(e => [e.subject, e.reason]))
  assert.match(reasons[paused.subject], /paused or parked/)
  assert.match(reasons[snoozed.subject], /^Snoozed until/)
  assert.equal(reasons[stale.subject], undefined)
  updateState(w.home, s => ({ ...s, inbox: { [stale.id]: { ...s.inbox[stale.id], snoozeUntil: now.getTime() + 1000 } } }), w.env)
  assert.deepEqual(deferredDecisions(w.home, w.env, now), [])
})

test('the skipped delivery run still writes all held subjects and reasons to its daily report', async () => {
  const w = world(); entry(w, 'Improve the example project')
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is paused.')
  const result = await runPrecheck({ ...w, job: 'inbox-delivery', now })
  assert.equal(result.run, false); assert.equal(result.nothingToDeliver, true)
  assert.equal(result.deferred.length, 1)
  assert.match(readFileSync(join(w.home, result.report), 'utf8'), /Improve the example project: Subject paused or parked/)
  assert.equal(Object.keys(w.orca.state.items).length, 0)
})

function legacySingle(w, kind) {
  const lead = { id: 'example', statement: 'Improve a recurring workflow', kind: 'project', status: 'open', confidence: 'high', evidence: ['A cited owner request.'] }
  if (kind === 'lead') updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  const card = kind === 'idea' ? entry(w) : enqueueLead(w.home, lead, w.env, now)
  const item = w.orca.addItem(1); const askEvent = 'legacy-single-ask'
  const prompt = `${kind === 'idea' ? 'Review this suggestion' : 'Explore this standing goal'} (${card.id.slice(0, 8)})?`
  const context = `${card.subject}\n\n${card.body}\n\nDecision ${card.id}`
  const options = kind === 'idea' ? ['Accept', 'Dismiss', 'Not now'] : ['Yes', 'No', 'Not now']
  w.orca.state.items[item].push({ id: askEvent, at: now.getTime() + 1000, kind: 'commented', actor: { kind: 'bot', botId: BOT_ID }, data: { ask: { context, questions: [{ prompt, options: options.map(label => ({ label })) }] } } })
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [card.id]: { ...s.inbox[card.id], item, askEvent, status: 'delivered', deliveredAt: now.getTime() + 1000 } } }), w.env)
  return { ...card, item, askEvent }
}

for (const [kind, label, status] of [['idea', 'Accept', 'confirmed'], ['idea', 'Dismiss', 'rejected'], ['lead', 'Yes', 'confirmed'], ['lead', 'No', 'rejected']]) test(`already-delivered legacy single ${kind} resolves ${label}`, async () => {
  const w = world(); const card = legacySingle(w, kind)
  const event = w.orca.comment(card.item, label, { at: new Date(now.getTime() + 2000).toISOString() }); event.data.answers = card.askEvent
  const result = await resolveDecision({ ...w, id: card.id, now: new Date(now.getTime() + 3000) })
  assert.equal(result.status, status); assert.equal(result.answer.event, event.id)
  assert.equal(result.answer.askEvent, card.askEvent)
})

for (const kind of ['idea', 'lead']) test(`an authenticated old single ${kind} snooze reposts with new labels`, async () => {
  const w = world(); const card = legacySingle(w, kind)
  const answerAt = new Date(now.getTime() + 2000)
  const event = w.orca.comment(card.item, 'Not now', { at: answerAt.toISOString() }); event.data.answers = card.askEvent
  assert.equal((await resolveDecision({ ...w, id: card.id, now: answerAt })).status, 'snoozed')
  const next = new Date(answerAt.getTime() + 8 * 86400000); w.orca.state.now = next.getTime()
  const posted = await deliverInbox({ ...w, now: next })
  assert.equal(posted.status, 'delivered'); assert.notEqual(posted.askEvent, card.askEvent)
  const ask = w.orca.state.items[posted.item].find(e => e.id === posted.askEvent).data.ask
  assert.deepEqual(ask.questions[0].options.map(o => o.label), ["Yes, let's talk", 'Not now', 'No'])
  assert.doesNotMatch(JSON.stringify(ask), /[a-f0-9]{8,}/)
  assert.equal(ask.context.split('\n').length, 3)
})


test('a lead snooze is reported as snoozed rather than a stale source', async () => {
  const w = world(); const card = legacySingle(w, 'lead')
  const event = w.orca.comment(card.item, 'Not now', { at: new Date(now.getTime() + 2000).toISOString() }); event.data.answers = card.askEvent
  await resolveDecision({ ...w, id: card.id, now: new Date(now.getTime() + 3000) })
  assert.match(deferredDecisions(w.home, w.env, new Date(now.getTime() + 4000))[0].reason, /^Snoozed until/)
})


test('a pause in the second sentence on one memory line holds its named card', async () => {
  const w = world(); entry(w, 'Discuss Art')
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is active. Art is paused.')
  const result = await deliverInbox({ ...w, now })
  assert.equal(result.status, 'hold')
  assert.deepEqual(result.deferred.map(e => e.subject), ['Discuss Art'])
  assert.equal(Object.keys(w.orca.state.items).length, 0)
})

test('an old stale card alone writes no deferred report', async () => {
  const w = world(); const c = entry(w, 'An obsolete idea')
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [c.id]: { ...s.inbox[c.id], status: 'stale' } } }), w.env)
  assert.deepEqual(deferredDecisions(w.home, w.env, now), [])
  const result = await runPrecheck({ ...w, job: 'inbox-delivery', now })
  assert.equal(result.run, false); assert.equal(result.report, undefined)
  assert.equal(result.deferred, undefined)
  const delivered = await deliverInbox({ ...w, now })
  assert.deepEqual(delivered.deferred, [])
})

test('an outdated snoozed source does not suppress the report for a held card', async () => {
  const w = world(); const held = entry(w, 'Improve the example project')
  const old = entry(w, 'Obsolete discussion')
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is paused.')
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [old.id]: {
    ...old, snoozeUntil: now.getTime() + 86400000, source: { kind: 'idea', id: '0'.repeat(32), snapshot: 'missing' },
  } } }), w.env)
  const result = await runPrecheck({ ...w, job: 'inbox-delivery', now })
  assert.equal(result.run, false)
  assert.deepEqual(result.deferred.map(e => e.subject), [held.subject])
  assert.ok(result.report)
  const report = readFileSync(join(w.home, result.report), 'utf8')
  assert.ok(report.includes(held.subject))
  assert.ok(!report.includes(old.subject))
})

test('a deferred report requires every pending card to be held', async () => {
  const w = world(); entry(w, 'Improve the example project'); entry(w, 'An available discussion')
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is paused.')
  const result = await runPrecheck({ ...w, job: 'inbox-delivery', now: new Date('2026-12-05T23:00:00Z') })
  assert.equal(result.run, false); assert.equal(result.deferred.length, 1)
  assert.equal(result.report, undefined, 'a closed window does not make the available card held')
})

test('ordinary numbers and hex-like words survive titles and questions', async () => {
  const w = world(); const subject = 'Discuss 12345678 and deadbeef'
  assert.equal(shortHeadline(subject), subject)
  assert.equal(shortHeadline(`Keep this ${'a'.repeat(32)} (${'b'.repeat(8)}) ${'c'.repeat(64)}`), 'Keep this')
  entry(w, subject)
  const d = await deliverInbox({ ...w, now })
  const add = w.orca.calls.find(a => a[2] === 'add')
  assert.equal(add[add.indexOf('--title') + 1], subject)
  const q = w.orca.state.items[d.item].find(e => e.data.ask).data.ask.questions[0].prompt
  assert.ok(q.includes(subject))
})


for (const resume of ['resumed', 'unpaused', 'picked up again', 'restarted', 'is active']) test(`a newer dated ${resume} statement releases an older file pause`, async () => {
  const w = world(); entry(w, 'Improve the example project')
  writeFileSync(join(w.home, 'memory', '2026-12-01.md'), 'Example project is paused.')
  writeFileSync(join(w.home, 'memory', '2026-12-02.md'), `Example project ${resume}.`)
  assert.deepEqual(pausedSubjects(w.home, w.env, now), [])
  assert.equal((await deliverInbox({ ...w, now })).status, 'delivered')
})

test('a newer dated pause holds after an older resume', async () => {
  const w = world(); entry(w, 'Improve the example project')
  writeFileSync(join(w.home, 'memory', '2026-12-01.md'), 'Example project resumed.')
  writeFileSync(join(w.home, 'memory', '2026-12-02.md'), 'Example project is paused.')
  assert.deepEqual(pausedSubjects(w.home, w.env, now), ['example project'])
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold')
})

test('line dates outrank traversal order and an undated pause', () => {
  const w = world()
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is paused.\n2026-12-04 Example project resumed.')
  writeFileSync(join(w.home, 'memory', '2026-12-03.md'), 'Example project is paused.')
  assert.deepEqual(pausedSubjects(w.home, w.env, now), [])
  writeFileSync(join(w.home, 'memory', '2026-12-03.md'), '2026-12-05 Example project is parked.')
  assert.deepEqual(pausedSubjects(w.home, w.env, now), ['example project'])
})

test('a dated resume supersedes an undated pause and later equal-date lines win', () => {
  const w = world()
  writeFileSync(join(w.home, 'MEMORY.md'), 'Example project is paused.\n2026-12-04 Example project resumed.')
  assert.deepEqual(pausedSubjects(w.home, w.env, now), [])
  writeFileSync(join(w.home, 'MEMORY.md'), '2026-12-04 Example project resumed.\n2026-12-04 Example project is paused.')
  assert.deepEqual(pausedSubjects(w.home, w.env, now), ['example project'])
})

for (const subject of ['Release 2.0', 'example.test']) test(`pause statements preserve dots inside ${subject}`, async () => {
  const w = world(); entry(w, `Discuss ${subject}`)
  writeFileSync(join(w.home, 'MEMORY.md'), `${subject} is paused.`)
  assert.deepEqual(pausedSubjects(w.home, w.env, now), [subject.toLowerCase()])
  assert.equal((await deliverInbox({ ...w, now })).status, 'hold')
})

test('an unsupported memory bank cannot break delivery, precheck or Dream pending decisions', async () => {
  const w = world(); entry(w)
  updateState(w.home, s => ({ ...s, memoryBank: { schema: 999, claims: {} } }), w.env)
  assert.deepEqual(pausedSubjects(w.home, w.env, now), [])
  assert.equal(pendingDecisions(w.home, w.env, now).length, 1)
  const precheck = await runPrecheck({ ...w, job: 'inbox-delivery', now })
  assert.equal(precheck.run, true)
  const report = allTools({ ...w, clock: () => now }).find(t => t.name === 'run_report').handler
  assert.doesNotThrow(() => report({ job: 'dream', status: 'ok', no_change: true, summary: 'Checked the pending inbox.' }))
  assert.equal((await deliverInbox({ ...w, now })).status, 'delivered')
})
