import assert from 'node:assert/strict'
import { test } from 'node:test'
import { enqueueDecision, prepareDelivery, deliverInbox, enqueueLead, resolveDecision, pendingDecisions, deliveryDue, recordInboxAnswers } from '../lib/inbox.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { BOT_ID, fakeWorld, fakeOrca, fakeSession, withApproval } from './helpers.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
const morning = new Date('2026-12-04T08:05:00')
const early = new Date('2026-12-04T04:30:00')

function world() {
  const w = fakeWorld()
  const orca = fakeOrca()
  orca.state.now = morning.getTime()
  return { ...w, orca }
}

test('a goal decision leaves its historical item alone and closes each delivery after an answer', async () => {
  const w = world()
  w.orca.commandSchema = async () => ({ commands: [{ command: 'automations create', usage: '--once --by' }] })
  const historical = w.orca.addItem(20)
  w.orca.state.itemStatuses[historical] = 'done'
  updateState(w.home, s => ({ ...s, goals: { sample: { title: 'Sample goal', status: 'active', item: historical } } }), w.env)
  const entry = enqueueDecision(w.home, { goal: 'sample', kind: 'repair', subject: 'Choose a next step', body: 'Cited evidence.' }, w.env, early)
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...entry, item: historical } } }), w.env)
  const first = await deliverInbox({ ...w, now: morning })
  assert.equal(first.status, 'delivered')
  assert.notEqual(first.item, historical)
  const add = w.orca.calls.find(args => args[2] === 'add')
  assert.equal(add[add.indexOf('--title') + 1], 'Sample goal: Choose a next step')
  const answer = w.orca.comment(first.item, 'Not now', { at: '2026-12-04T08:06:00' })
  answer.data.answers = first.askEvent
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: morning })).status, 'snoozed')
  assert.equal(w.orca.state.itemStatuses[first.item], 'done')
  const [wake] = w.orca.state.automations
  assert.equal(wake.once.by, morning.getTime() + 7 * 86400000)
  assert.match(wake.prompt, /inbox-delivery/)
  assert.equal(wake.bot.resultsTo, 'none')
  const later = new Date(morning.getTime() + 8 * 86400000)
  w.orca.state.now = later.getTime()
  const second = await deliverInbox({ ...w, now: later })
  assert.equal(second.status, 'delivered')
  assert.notEqual(second.item, first.item)
  assert.equal(w.orca.calls.some(args => args[2] === 'set' && Number(args[3]) === historical), false)
})

test('an answered archived Idea reports a failed item close retry without replaying the answer', async () => {
  const w = world()
  const item = w.orca.addItem(20)
  const entry = { id: 'archived', kind: 'idea', status: 'expired', item, askEvent: 'ask', answer: { askEvent: 'ask', answer: 'No' }, itemClose: { item, retryAt: early.getTime() } }
  updateState(w.home, s => ({ ...s, inbox: { [entry.id]: entry } }), w.env)
  w.orca.state.failOn = args => args[2] === 'set' && args.includes('done')
  const result = await resolveDecision({ ...w, id: entry.id, now: morning })
  assert.equal(result.status, 'expired')
  assert.match(result.item_close_error, /failed bot item set/)
  assert.deepEqual(readState(w.home, w.env).inbox[entry.id].answer, entry.answer)
})

test('redelivery retains both failed closes and closure-only runs report failures', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Review a change', body: 'Evidence.' }, w.env, early)
  w.orca.state.failOn = args => args[2] === 'set' && args.includes('done')
  const items = []
  for (const [day, label] of [[0, 'Not now'], [8, 'Review']]) {
    const now = new Date(morning.getTime() + day * 86400000)
    w.orca.state.now = now.getTime()
    const d = await deliverInbox({ ...w, now })
    items.push(d.item)
    w.orca.comment(d.item, label, { at: new Date(now.getTime() + 60000) }).data.answers = d.askEvent
    await resolveDecision({ ...w, id: entry.id, now })
  }
  assert.notEqual(items[0], items[1])
  const retry = new Date(morning.getTime() + 9 * 86400000)
  const result = await deliverInbox({ ...w, now: retry })
  assert.match(result.item_close_error, /failed bot item set/)
  w.orca.state.failOn = null
  await deliverInbox({ ...w, now: new Date(retry.getTime() + 3600000) })
  for (const item of items) assert.equal(w.orca.state.itemStatuses[item], 'done')
})

test('a decision answer survives a failed close, which a later inbox precheck retries', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Track a decision', body: 'Cited evidence.' }, w.env, early)
  const posted = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(posted.item, 'Review', { at: '2026-12-04T08:06:00' })
  answer.data.answers = posted.askEvent
  w.orca.state.failOn = args => args[2] === 'set' && args.includes('done')
  const result = await resolveDecision({ ...w, id: entry.id, now: morning })
  assert.equal(result.status, 'confirmed')
  assert.match(result.item_close_error, /failed bot item set/)
  w.orca.state.failOn = null
  const retry = new Date(morning.getTime() + 6 * 60000)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: retry })).reason, 'resolved decision items ready to close')
  assert.equal(w.orca.state.itemStatuses[posted.item], 'needs-you')
  await deliverInbox({ ...w, now: retry })
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
  assert.equal(readState(w.home, w.env).inbox[entry.id].itemClose, null)
})

for (const kind of ['skill', 'soul']) test(`an independently resolved ${kind} proposal closes normally after the answer window`, async () => {
  const w = world()
  const t = Object.fromEntries(allTools({ ...w, clock: () => early }).map(t => [t.name, t.handler]))
  t.proposal_write({
    kind,
    markdown: '# Example\n\nA proposed convention.',
    ...(kind === 'skill' ? {
      name: 'review-checks', description: 'Review saved checks.',
      evidence: ['2026-12-01 reviewed checks [chat:example 2026-12-01]', '2026-12-02 reviewed checks [chat:example 2026-12-02]'],
    } : {}),
  })
  const posted = await deliverInbox({ ...w, now: morning })
  const entry = readState(w.home, w.env).inbox[posted.id]
  updateState(w.home, s => ({ ...s, proposals: { ...s.proposals, [entry.source.key]: { ...s.proposals?.[entry.source.key], status: 'applied' } } }), w.env)
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: new Date(morning.getTime() + 7 * 86400000) })).status, 'closed')
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
  assert.equal(readState(w.home, w.env).retiredSuggestions, undefined)
})

for (const decision of ['yes', 'no']) test(`lead_decide ${decision} closes the delivered lead card without a second answer`, async () => {
  const w = world()
  const lead = { id: 'example', statement: 'Explore an example', kind: 'project', confidence: 'high', evidence: ['[chat:example 2026-12-04]'], confirmIf: 'Repeated request', rejectIf: 'One-off', status: 'open' }
  updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  enqueueLead(w.home, lead, w.env, early)
  const posted = await deliverInbox({ ...w, now: morning })
  assert.equal(posted.status, 'delivered')

  const expiry = new Date(morning.getTime() + 7 * 86400000)
  const chat = fakeSession(w)
  const t = Object.fromEntries(allTools({ ...w, env: chat.env, clock: () => expiry }).map(tool => [tool.name, tool.handler]))
  const review = w.orca.addItem(20)
  const decided = await withApproval(() => t.lead_decide({ id: lead.id, decision, item: review }), w.orca, review, new Date(expiry.getTime() + 60000).toISOString())
  assert.equal(decided.status, decision === 'yes' ? 'confirmed' : 'rejected')
  const checked = new Date(expiry.getTime() + 120000)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: checked })).reason, 'resolved decision items ready to close')
  await deliverInbox({ ...w, now: checked })
  assert.equal(readState(w.home, w.env).inbox[posted.id].status, 'closed')
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
  assert.equal(readState(w.home, w.env).retiredSuggestions, undefined)
})

test('a budget-limited owner answer retries in minutes instead of waiting a day', async t => {
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const reading = Promise.withResolvers()
  const w = world(); const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Evidence.' }, w.env, early)
  const posted = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(posted.item, 'Review', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  const show = w.orca.itemShow.bind(w.orca); let release
  w.orca.itemShow = () => new Promise(resolve => { release = resolve; reading.resolve() })
  const pending = runPrecheck({ ...w, job: 'inbox-delivery', now: morning, answerBudgetMs: 100 })
  await reading.promise
  elapsed = 100
  t.mock.timers.tick(100)
  await pending
  assert.equal(readState(w.home, w.env).inbox[entry.id].answerRetryAt, morning.getTime() + 5 * 60000)
  w.orca.itemShow = show
  await runPrecheck({ ...w, job: 'inbox-delivery', now: new Date(morning.getTime() + 6 * 60000) })
  assert.equal(readState(w.home, w.env).inbox[entry.id].status, 'confirmed')
  assert.equal(typeof release, 'function')
  release(await show(posted.item))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readState(w.home, w.env).inbox[entry.id].status, 'confirmed')
})

test('a transient unreadable proposal retains its owner answer until evidence can be read', async () => {
  const fs = await import('node:fs'); const { syncBuiltinESMExports } = await import('node:module'); const { join } = await import('node:path')
  const w = world(); const t = Object.fromEntries(allTools({ ...w, clock: () => early }).map(t => [t.name, t.handler]))
  t.proposal_write({ kind: 'soul', markdown: '# Example\n\nA convention.' })
  const posted = await deliverInbox({ ...w, now: morning }); const entry = readState(w.home, w.env).inbox[posted.id]
  const answer = w.orca.comment(posted.item, 'Dismiss', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  const read = fs.default.readFileSync
  fs.default.readFileSync = (path, ...args) => { if (String(path) === join(fs.realpathSync(w.home), entry.source.path)) throw new Error('Temporary proposal read failure'); return read(path, ...args) }
  syncBuiltinESMExports()
  try { await assert.rejects(resolveDecision({ ...w, id: posted.id, now: morning }), /Temporary proposal read failure/) }
  finally { fs.default.readFileSync = read; syncBuiltinESMExports() }
  assert.equal(readState(w.home, w.env).inbox[posted.id].status, 'delivered')
  assert.equal((await resolveDecision({ ...w, id: posted.id, now: morning })).status, 'rejected')
})

test('legacy proposal key/path mismatches cannot reject a different proposal', async () => {
  const w = world(); const t = Object.fromEntries(allTools({ ...w, clock: () => early }).map(t => [t.name, t.handler]))
  t.proposal_write({ kind: 'soul', markdown: '# Example\n\nA convention.' })
  const posted = await deliverInbox({ ...w, now: morning }); const entry = readState(w.home, w.env).inbox[posted.id]
  const answer = w.orca.comment(posted.item, 'Dismiss', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], source: { ...entry.source, key: 'soul/other.md' } } } }), w.env)
  await assert.rejects(resolveDecision({ ...w, id: entry.id, now: morning }), /key and path disagree/)
  assert.equal(readState(w.home, w.env).proposals?.['soul/other.md'], undefined)
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], source: entry.source } } }), w.env)
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: morning })).status, 'rejected')
})

test('a deleted proposal becomes stale and retains its authenticated owner answer', async () => {
  const { unlinkSync } = await import('node:fs'); const { join } = await import('node:path')
  const w = world(); const t = Object.fromEntries(allTools({ ...w, clock: () => early }).map(t => [t.name, t.handler]))
  t.proposal_write({ kind: 'soul', markdown: '# Example\n\nA convention.' })
  const posted = await deliverInbox({ ...w, now: morning }); const entry = readState(w.home, w.env).inbox[posted.id]
  const answer = w.orca.comment(posted.item, 'Dismiss', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  unlinkSync(join(w.home, entry.source.path))
  assert.equal((await resolveDecision({ ...w, id: posted.id, now: morning })).status, 'stale')
  assert.equal(readState(w.home, w.env).inbox[posted.id].answer.event, answer.id)
  assert.equal((await resolveDecision({ ...w, id: posted.id, now: morning })).status, 'stale')
})

test('a proposal whose parent folder was replaced by a file becomes stale', async () => {
  const { renameSync, writeFileSync } = await import('node:fs'); const { join } = await import('node:path')
  const w = world(); const t = Object.fromEntries(allTools({ ...w, clock: () => early }).map(t => [t.name, t.handler]))
  t.proposal_write({ kind: 'soul', markdown: '# Example\n\nA convention.' })
  const posted = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(posted.item, 'Dismiss', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  const parent = join(w.home, 'proposals/soul')
  renameSync(parent, parent + '-retained'); writeFileSync(parent, 'Synthetic replacement')
  assert.equal((await resolveDecision({ ...w, id: posted.id, now: morning })).status, 'stale')
  assert.equal(readState(w.home, w.env).inbox[posted.id].answer.event, answer.id)
})

for (const code of ['ENOTDIR', 'EACCES', 'EIO']) test(`proposal answer resolution distinguishes ${code} from temporary read failures`, async () => {
  const fs = await import('node:fs'); const { syncBuiltinESMExports } = await import('node:module'); const { join } = await import('node:path')
  const w = world(); const t = Object.fromEntries(allTools({ ...w, clock: () => early }).map(t => [t.name, t.handler]))
  t.proposal_write({ kind: 'soul', markdown: '# Example\n\nA convention.' })
  const posted = await deliverInbox({ ...w, now: morning }); const entry = readState(w.home, w.env).inbox[posted.id]
  const answer = w.orca.comment(posted.item, 'Dismiss', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  const read = fs.default.readFileSync
  fs.default.readFileSync = (path, ...args) => { if (String(path) === join(fs.realpathSync(w.home), entry.source.path)) throw Object.assign(new Error(`Synthetic ${code}`), { code }); return read(path, ...args) }
  syncBuiltinESMExports()
  try {
    if (code === 'ENOTDIR') assert.equal((await resolveDecision({ ...w, id: entry.id, now: morning })).status, 'stale')
    else await assert.rejects(resolveDecision({ ...w, id: entry.id, now: morning }), { code })
  } finally { fs.default.readFileSync = read; syncBuiltinESMExports() }
  assert.equal(readState(w.home, w.env).inbox[entry.id].status, code === 'ENOTDIR' ? 'stale' : 'delivered')
})

for (const path of ['proposals/soul/2026-12-04-legacy.md', 'legacy-unparseable']) test(`terminal legacy proposal results stay readable for ${path}`, async () => {
  const w = world(); const entry = enqueueDecision(w.home, { kind: 'proposal', subject: 'Legacy proposal', body: 'Synthetic evidence.' }, w.env, early)
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], status: 'rejected', source: { kind: 'proposal', path, key: 'soul/other.md' } } } }), w.env)
  assert.deepEqual(await resolveDecision({ ...w, id: entry.id, now: morning }), { id: entry.id, status: 'rejected' })
})

test('slow owner-answer reads cannot stall a due delivery precheck and save backoff before reading', async t => {
  let elapsed = 0
  t.mock.method(performance, 'now', () => elapsed)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const reading = Promise.withResolvers()
  const w = world(); let release; let reads = 0
  const old = enqueueDecision(w.home, { kind: 'repair', subject: 'Old ask', body: 'Old evidence.' }, w.env, early)
  const next = enqueueDecision(w.home, { kind: 'repair', subject: 'Next old ask', body: 'Other evidence.' }, w.env, early)
  enqueueDecision(w.home, { kind: 'repair', subject: 'Due card', body: 'Fresh evidence.' }, w.env, early)
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, ...Object.fromEntries([old, next].map(e => [e.id, { ...e, status: 'delivered', item: 1, askEvent: 'slow-ask' }])) } }), w.env)
  w.orca.itemShow = () => {
    reads++
    assert.ok(readState(w.home, w.env).inbox[old.id].answerRetryAt > morning.getTime())
    reading.resolve()
    return new Promise(resolve => { release = resolve })
  }
  const precheck = runPrecheck({ ...w, job: 'inbox-delivery', now: morning, answerBudgetMs: 100 })
  await reading.promise
  // Expire the shared deadline only once the first read is pending.
  elapsed = 100
  t.mock.timers.tick(100)
  const result = await precheck
  assert.equal(result.run, true)
  assert.equal(reads, 1)
  const state = readState(w.home, w.env)
  assert.match(state.inbox[old.id].answerError.message, /budget exceeded/)
  assert.equal(state.inbox[next.id].answerRetryAt, undefined)
  release({ item: { number: 1 }, events: [] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readState(w.home, w.env).inbox[old.id].answerRetryAt, state.inbox[old.id].answerRetryAt)
})

test('precheck records an answer and starts a turn only while the resolved item needs closure', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review evidence.' }, w.env, early)
  const posted = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(posted.item, 'Review', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  const now = new Date('2026-12-04T08:07:00')
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now })).reason, 'resolved decision items ready to close')
  assert.equal(readState(w.home, w.env).inbox[entry.id].status, 'confirmed')
  await deliverInbox({ ...w, now })
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now })).run, false)
})

test('unreadable delivered asks back off while explicit resolution can still retry', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review evidence.' }, w.env, early)
  const posted = await deliverInbox({ ...w, now: morning }); const show = w.orca.itemShow.bind(w.orca); let reads = 0
  w.orca.itemShow = async (...args) => { reads++; throw new Error('temporarily unavailable') }
  await deliverInbox({ ...w, now: morning }); const first = reads
  await deliverInbox({ ...w, now: new Date(morning.getTime() + 60000) })
  assert.equal(reads, first)
  w.orca.itemShow = show
  const answer = w.orca.comment(posted.item, 'Review', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: morning })).status, 'confirmed')
})

test('dismissing a proposal updates the authoritative panel status', async () => {
  const { pendingProposals } = await import('../lib/tools/proposals.mjs')
  const w = world(); const t = Object.fromEntries(allTools({ ...w, clock: () => early }).map(t => [t.name, t.handler]))
  t.proposal_write({ kind: 'soul', markdown: '# Example\n\nA proposed convention.' })
  const posted = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(posted.item, 'Dismiss', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  assert.equal((await resolveDecision({ ...w, id: posted.id, now: morning })).status, 'rejected')
  assert.deepEqual(pendingProposals(w.home), [])
  const { readFileSync } = await import('node:fs'); const { join } = await import('node:path')
  const entry = readState(w.home, w.env).inbox[posted.id]
  assert.match(readFileSync(join(w.home, entry.source.path), 'utf8'), /status: rejected/)
})

test('dismissing a file-only proposal advances its file revision and materializes rejection', async () => {
  const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs'); const { join } = await import('node:path')
  const { enqueueProposal } = await import('../lib/inbox.mjs')
  const w = world(); const rel = 'proposals/soul/2026-12-04-legacy.md'
  mkdirSync(join(w.home, 'proposals/soul'), { recursive: true })
  writeFileSync(join(w.home, rel), '---\nstatus: proposed\nrev: 7\n---\nLegacy synthetic convention.\n')
  const entry = enqueueProposal(w.home, rel, 'soul/2026-12-04-legacy.md', w.env, early)
  const posted = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(posted.item, 'Dismiss', { at: '2026-12-04T08:06:00' }); answer.data.answers = posted.askEvent
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: morning })).status, 'rejected')
  assert.equal(readState(w.home, w.env).proposals[entry.source.key].rev, 8)
  assert.match(readFileSync(join(w.home, rel), 'utf8'), /status: rejected\nrev: 8/)
})

test('extra message fields cannot inject inbox item numbers or source bindings', () => {
  const w = world()
  const report = allTools({ ...w, clock: () => early }).find(t => t.name === 'run_report')
  report.handler({ job: 'dream', status: 'ok', no_change: true, summary: 'Suggestion', message: { kind: 'repair', subject: 'Example', body: 'Review this example.', item: 999, source: { kind: 'lead', id: 'other' }, identity: 'override' } })
  const entry = Object.values(readState(w.home, w.env).inbox)[0]
  assert.equal(entry.item, undefined)
  assert.equal(entry.source, null)
})

test('delivery precheck runs on a quiet morning and honors the shared quota', async () => {
  const w = world()
  enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review an example.' }, w.env, early)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: early })).run, false)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: morning })).run, true)
  await deliverInbox({ ...w, now: morning })
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: morning })).run, false)
  assert.ok(!w.orca.calls.some(args => args[0] === 'bot' && args[1] === 'chats'))
})

test('concurrent deliveries share one receipt and choose the highest-value decision', async () => {
  const w = world()
  enqueueDecision(w.home, { kind: 'proposal', subject: 'Proposal', body: 'Review a proposal.' }, w.env, early)
  const repair = enqueueDecision(w.home, { kind: 'repair', subject: 'Repair', body: 'Review an interaction.' }, w.env, early)
  const results = await Promise.all([deliverInbox({ ...w, now: morning }), deliverInbox({ ...w, now: morning })])
  assert.equal(results.filter(r => r.status === 'delivered').length, 1)
  assert.equal(readState(w.home, w.env).deliveryReceipts['2026-12-04'].id, repair.id)
})

test('report suggestions deduplicate proposals; memory removals never enter the owner inbox', () => {
  const w = world()
  const tools = Object.fromEntries(allTools({ ...w, clock: () => early }).map(t => [t.name, t.handler]))
  tools.proposal_write({ kind: 'soul', markdown: '# Example\n\nA proposed working convention.' })
  tools.proposal_write({ kind: 'soul', markdown: '# Example\n\nA proposed working convention.' })
  for (let i = 0; i < 2; i++) tools.run_report({ job: 'dream', status: 'ok', summary: 'Suggested review', no_change: true, forget: ['The owner likes tea.'], message: { kind: 'proposal', subject: 'Review proposal', body: 'A proposed working convention.' } })
  const inbox = Object.values(readState(w.home, w.env).inbox)
  assert.equal(inbox.filter(e => e.kind === 'proposal').length, 1)
  assert.equal(inbox.filter(e => e.kind === 'forget').length, 0)
})

test('memory removals cannot be enqueued, and legacy queued ones are never delivered', async () => {
  const w = world()
  assert.throws(() => enqueueDecision(w.home, { kind: 'forget', subject: 'Review a proposed memory removal', body: 'Suggested removal.', source: { kind: 'forget', fact: 'The owner likes tea.' } }, w.env, early), /unknown inbox kind/)
  const legacy = { id: 'legacyforget', kind: 'forget', source: { kind: 'forget', fact: 'The owner likes tea.' }, subject: 'Review a proposed memory removal', body: 'Suggested removal.', status: 'pending', createdAt: early.getTime(), priority: 1 }
  updateState(w.home, s => ({ ...s, inbox: { ...(s.inbox || {}), [legacy.id]: legacy } }), w.env)
  assert.equal(pendingDecisions(w.home, w.env, morning).length, 0)
  assert.equal(deliveryDue(w.home, w.env, morning), false)
  const delivery = await deliverInbox({ ...w, now: morning })
  assert.notEqual(delivery.status, 'delivered')
  assert.equal(delivery.item, undefined)
  assert.equal(readState(w.home, w.env).inbox[legacy.id].status, 'stale')
})

test('a background run cannot resolve even a genuine owner answer', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review an example.' }, w.env, early)
  const delivery = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(delivery.item, 'Review', { at: '2026-12-04T08:06:00' })
  answer.data.answers = delivery.askEvent
  const run = fakeSession(w, { title: 'orca-goals: study run 1' })
  const tool = allTools({ ...w, env: run.env }).find(t => t.name === 'decision_resolve')
  await assert.rejects(tool.handler({ id: entry.id }), /background run/)
  assert.equal(readState(w.home, w.env).inbox[entry.id].status, 'delivered')
})

test('04:30 hold is durable and delivers exactly once after 08:00', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Discuss an example', body: 'Review an example interaction.' }, w.env, early)
  assert.equal(prepareDelivery(w.home, w.env, early), null)
  assert.equal((await deliverInbox({ ...w, now: morning })).status, 'delivered')
  assert.equal((await deliverInbox({ ...w, now: morning })).status, 'hold')
  assert.equal(readState(w.home, w.env).inbox[entry.id].status, 'delivered')
  assert.equal(w.orca.calls.filter(args => args[0] === 'bot' && args[1] === 'item' && args[2] === 'set').length, 1)
})

test('failed send releases reservation; an uncertain completed ask is recovered without posting twice', async () => {
  const w = world()
  enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review this example.' }, w.env, early)
  const call = w.orca.call
  let mode = 'before'
  w.orca.call = async args => {
    if (args[2] === 'set' && mode === 'before') throw new Error('send failed')
    const result = await call(args)
    if (args[2] === 'set' && mode === 'after') throw new Error('response lost')
    return result
  }
  await assert.rejects(deliverInbox({ ...w, now: morning }), /send failed/)
  assert.equal(readState(w.home, w.env).lastMessageDate, null)
  mode = 'after'
  await assert.rejects(deliverInbox({ ...w, now: morning }), /response lost/)
  mode = 'ok'
  assert.equal((await deliverInbox({ ...w, now: morning })).status, 'delivered')
  assert.equal(Object.values(w.orca.state.items).flat().filter(e => e.data.ask).length, 1)
})

for (const change of ['changed', 'rejected']) test(`${change} leads are not delivered from a stale queue entry`, async () => {
  const w = world()
  const lead = { id: 'example', statement: 'Explore an example', kind: 'project', confidence: 'high', evidence: ['[chat:example 2026-12-04]'], confirmIf: 'Repeated request', rejectIf: 'One-off', status: 'open' }
  updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  enqueueLead(w.home, lead, w.env, early)
  updateState(w.home, s => ({ ...s, leads: { example: { ...lead, ...(change === 'rejected' ? { status: 'rejected' } : { confidence: 'low' }) } } }), w.env)
  assert.equal((await deliverInbox({ ...w, now: morning })).status, 'hold')
  assert.equal(w.orca.calls.length, 0)
})

for (const invalid of ['bot', 'unbound', 'other-ask']) test(`inbox answers fail closed: ${invalid}`, async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review an example.' }, w.env, early)
  const delivery = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(delivery.item, 'Review', { actor: { kind: invalid === 'bot' ? 'bot' : 'owner' }, at: '2026-12-04T08:06:00' })
  if (invalid !== 'unbound') answer.data.answers = invalid === 'other-ask' ? 'another-ask' : delivery.askEvent
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: new Date('2026-12-04T08:06:01') })).status, 'awaiting-owner')
})

test('a replaced delivery reservation cannot overwrite the saved item or receipt', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review an example.' }, w.env, early)
  const call = w.orca.call
  w.orca.call = async args => {
    const result = await call(args)
    if (args[2] === 'add') updateState(w.home, s => ({ ...s, deliveryReservation: { ...s.deliveryReservation, token: 'replacement-token' } }), w.env)
    return result
  }
  await assert.rejects(deliverInbox({ ...w, now: morning }), /reservation changed/)
  assert.equal(readState(w.home, w.env).inbox[entry.id].item, undefined)
  assert.equal(readState(w.home, w.env).lastMessageDate, null)
})

test('a lead resolved elsewhere closes its card during a sign-in outage', async () => {
  const w = world()
  const lead = { id: 'example', statement: 'Explore an example', kind: 'project', confidence: 'high',
    evidence: ['[chat:example 2026-12-04]'], confirmIf: 'Repeated request', rejectIf: 'One-off', status: 'open' }
  updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  const entry = enqueueLead(w.home, lead, w.env, early)
  const posted = await deliverInbox({ ...w, now: morning })
  w.orca.comment(posted.item, 'Not now', {
    at: '2026-12-04T08:06:00', actor: { kind: 'owner', person: { accountId: 'account-owner' } },
  }).data.answers = posted.askEvent
  w.orca.state.failOn = args => args[0] === 'auth'
  updateState(w.home, s => ({ ...s, leads: { example: { ...lead, status: 'confirmed' } } }), w.env)

  const result = await resolveDecision({ ...w, id: entry.id, now: new Date('2026-12-04T08:07:00') })
  assert.equal(result.status, 'closed')
  assert.equal(w.orca.state.itemStatuses[posted.item], 'done')
  assert.equal(readState(w.home, w.env).inbox[entry.id].answer, undefined)
})

test('owner-bound Not now snoozes a lead and a rejection suppresses repeat inference', async () => {
  const w = world()
  const lead = { id: 'example', statement: 'Explore an example', kind: 'project', confidence: 'high', evidence: ['[chat:example 2026-12-04]'], confirmIf: 'Repeated request', rejectIf: 'One-off', status: 'open' }
  updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  const entry = enqueueLead(w.home, lead, w.env, early)
  const delivery = await deliverInbox({ ...w, now: morning })
  const reply = w.orca.comment(delivery.item, 'Not now', { at: '2026-12-04T08:06:00' })
  reply.data.answers = delivery.askEvent
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: new Date('2026-12-04T08:06:01') })).status, 'snoozed')
  assert.equal(prepareDelivery(w.home, w.env, new Date('2026-12-05T08:05:00')), null)
  const next = new Date('2026-12-12T08:05:00')
  w.orca.state.now = next.getTime()
  const again = await deliverInbox({ ...w, now: next })
  const answer = w.orca.comment(again.item, 'No', { at: '2026-12-12T08:06:00' })
  answer.data.answers = again.askEvent
  await resolveDecision({ ...w, id: entry.id, now: new Date('2026-12-12T08:06:01') })
  assert.equal(readState(w.home, w.env).leads.example.status, 'rejected')
  enqueueLead(w.home, readState(w.home, w.env).leads.example, w.env, next)
  assert.equal(prepareDelivery(w.home, w.env, new Date('2026-12-13T08:05:00')), null)
})

for (const response of ['No', 'Not now']) test(`refreshed lead preserves owner ${response} by identity before next delivery`, async () => {
  const w = world()
  const lead = { id: 'example', statement: 'Explore an example', kind: 'project', confidence: 'high', evidence: ['[chat:example 2026-12-04]'], confirmIf: 'Repeated request', rejectIf: 'One-off', status: 'open' }
  updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  enqueueLead(w.home, lead, w.env, early)
  const delivery = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(delivery.item, response, { at: '2026-12-04T08:06:00' })
  answer.data.answers = delivery.askEvent
  updateState(w.home, s => ({ ...s, leads: { example: { ...s.leads.example, evidence: ['[chat:refresh 2026-12-05]'] } } }), w.env)
  const tomorrow = new Date('2026-12-05T08:05:00')
  assert.equal((await deliverInbox({ ...w, now: tomorrow })).status, 'hold')
  assert.equal(readState(w.home, w.env).leads.example.status, response === 'No' ? 'rejected' : 'open')
  if (response === 'Not now') {
    // Another Study refresh during the snooze must remain eligible after expiry.
    updateState(w.home, s => ({ ...s, leads: { example: { ...s.leads.example, evidence: ['[chat:refresh2 2026-12-06]'] } } }), w.env)
    assert.equal((await deliverInbox({ ...w, now: new Date('2026-12-06T08:05:00') })).status, 'hold')
    w.orca.state.now = new Date('2026-12-14T08:05:00').getTime()
    assert.equal((await deliverInbox({ ...w, now: new Date(w.orca.state.now) })).status, 'delivered')
  }
})

test('a report without a message does not reserve the pending inbox delivery', () => {
  const w = world()
  enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review an example.' }, w.env, early)
  allTools({ ...w, clock: () => morning }).find(t => t.name === 'run_report').handler({ job: 'dream', status: 'ok', no_change: true, summary: 'Nothing changed' })
  assert.equal(readState(w.home, w.env).deliveryReservation, undefined)
  assert.ok(prepareDelivery(w.home, w.env, morning))
})

test('real CLI trailing context whitespace is normalized and retry recovers one ask', async () => {
  const w = world()
  enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review an example.' }, w.env, early)
  const call = w.orca.call
  let lose = true
  w.orca.call = async args => {
    const result = await call(args)
    if (args[2] === 'set') {
      for (const e of Object.values(w.orca.state.items).flat()) if (e.data.ask) e.data.ask.context += '\n  '
      if (lose) { lose = false; throw new Error('lost response') }
    }
    return result
  }
  await assert.rejects(deliverInbox({ ...w, now: morning }), /lost response/)
  assert.equal((await deliverInbox({ ...w, now: morning })).status, 'delivered')
  assert.equal(w.orca.calls.filter(a => a[2] === 'set').length, 1)
})

test('background delivery records only the authenticated owner Yes for its bound lead ask', async () => {
  const w = world()
  const lead = { id: 'example', statement: 'Explore an example', kind: 'project', confidence: 'high', evidence: ['[chat:example 2026-12-04]'], confirmIf: 'Repeated request', rejectIf: 'One-off', status: 'open' }
  updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  const entry = enqueueLead(w.home, lead, w.env, early)
  const delivery = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(delivery.item, "Yes, let's talk", { at: '2026-12-04T08:06:00' })
  answer.data.answers = delivery.askEvent
  await deliverInbox({ ...w, now: new Date('2026-12-05T08:05:00') })
  const state = readState(w.home, w.env)
  assert.equal(state.leads.example.status, 'confirmed')
  assert.equal(state.inbox[entry.id].answer.event, answer.id)
  assert.equal(state.leads.example.approval.askEvent, delivery.askEvent)
  assert.deepEqual(state.goals || {}, {})
})

test('an unreadable delivered item does not block an unrelated decision on later days', async () => {
  const w = world()
  const old = enqueueDecision(w.home, { kind: 'repair', subject: 'Earlier', body: 'Earlier review.' }, w.env, early)
  const delivered = await deliverInbox({ ...w, now: morning })
  const show = w.orca.itemShow
  w.orca.itemShow = async n => {
    if (n === delivered.item) throw new Error('item inaccessible')
    return show(n)
  }
  for (const day of [5, 6]) {
    const now = new Date(`2026-12-0${day}T08:05:00`)
    w.orca.state.now = now.getTime()
    enqueueDecision(w.home, { kind: 'repair', subject: `Later ${day}`, body: 'Unrelated review.' }, w.env, now)
    assert.equal((await deliverInbox({ ...w, now })).status, 'delivered')
  }
  assert.match(readState(w.home, w.env).inbox[old.id].answerError.message, /item inaccessible/)
})

test('failed set with a changed item version recovers on a later day without a permanent marker wedge', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review an example.' }, w.env, early)
  const call = w.orca.call
  let fail = true
  w.orca.call = async args => {
    if (args[2] === 'set' && fail) {
      fail = false
      w.orca.comment(Number(args[3]), 'An unrelated comment', { at: '2026-12-04T08:05:01' })
      throw new Error('expected-version conflict')
    }
    return call(args)
  }
  await assert.rejects(deliverInbox({ ...w, now: morning }), /expected-version conflict/)
  assert.ok(readState(w.home, w.env).inbox[entry.id].posting)
  const next = new Date('2026-12-05T08:05:00')
  w.orca.state.now = next.getTime()
  assert.equal((await deliverInbox({ ...w, now: next })).status, 'delivered')
  assert.equal((await deliverInbox({ ...w, now: new Date('2026-12-06T08:05:00') })).status, 'hold')
  assert.equal(Object.values(w.orca.state.items).flat().filter(e => e.data.ask).length, 1)
})


for (const answered of [false, true]) {
  test(`delivered legacy forget cards retire before reading answers (answered: ${answered})`, async () => {
    const w = world()
    const repair = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Review example.' }, w.env, early)
    const posted = await deliverInbox({ ...w, now: morning })
    const legacy = { ...readState(w.home, w.env).inbox[repair.id], id: 'legacyforget', kind: 'forget', source: { kind: 'forget', fact: 'Synthetic stale fact.' }, answerRetryAt: morning.getTime() + 86400000 }
    if (answered) {
      const answer = w.orca.comment(posted.item, 'Review', { at: '2026-12-04T08:06:00' })
      answer.data.answers = posted.askEvent
      legacy.answer = { answer: 'Review', event: answer.id }
    }
    updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [legacy.id]: legacy } }), w.env)
    const calls = w.orca.calls.length
    assert.deepEqual(await resolveDecision({ ...w, id: legacy.id, now: morning }), { id: legacy.id, status: 'stale' })
    assert.equal(w.orca.calls.length, calls)
    const saved = readState(w.home, w.env).inbox[legacy.id]
    assert.deepEqual(saved.retirementAudit, { item: posted.item, askEvent: posted.askEvent, note: 'Previously posted memory question retired internally; no owner answer is required. The original item question may remain visible.' })
    assert.equal(saved.answer, undefined)
    assert.equal(saved.answerRetryAt, undefined)
    assert.equal(readState(w.home, w.env).inbox[repair.id].status, 'delivered')
    assert.equal((await resolveDecision({ ...w, id: repair.id, now: morning })).status, answered ? 'confirmed' : 'awaiting-owner')
  })
}


test('legacy forget cards with delayed retries retire during scans and stay out of decision_list', async () => {
  const w = world()
  const legacy = { id: 'legacyforget', kind: 'forget', source: { kind: 'forget', fact: 'Synthetic stale fact.' }, status: 'delivered', item: 7, askEvent: 'old-ask', answerRetryAt: morning.getTime() + 86400000 }
  updateState(w.home, s => ({ ...s, inbox: { [legacy.id]: legacy } }), w.env)
  const calls = w.orca.calls.length
  await recordInboxAnswers({ ...w, now: morning, budgetMs: 0 })
  assert.equal(readState(w.home, w.env).inbox[legacy.id].status, 'stale')
  assert.equal(w.orca.calls.length, calls)
  updateState(w.home, s => ({ ...s, inbox: { [legacy.id]: legacy } }), w.env)
  const list = allTools({ ...w, clock: () => morning }).find(t => t.name === 'decision_list').handler({})
  assert.deepEqual(list.decisions, [])
  assert.equal(readState(w.home, w.env).inbox[legacy.id].status, 'stale')
})

test('a chat-moved decision is restored once and accepts a bound owner button on the replacement', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Track a decision', body: 'Cited evidence.' }, w.env, early)
  const posted = await deliverInbox({ ...w, now: morning })
  const { item } = posted
  const originalCall = w.orca.call
  w.orca.call = async args => args[0] === 'auth'
    ? { state: 'signed-in', userId: 'account-owner' }
    : originalCall(args)
  const joined = { kind: 'owner', person: { accountId: 'slack:example', name: 'Example member' } }
  w.orca.comment(item, 'Review', { actor: joined, at: '2026-12-04T08:06:00' }).data.answers = posted.askEvent
  w.orca.comment(item, 'You said in chat: review it', { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-04T08:07:00' })
  w.orca.state.itemStatuses[item] = 'in_progress'
  const now = new Date('2026-12-04T08:08:00')
  w.orca.state.now = now.getTime()
  await recordInboxAnswers({ ...w, now })
  const restored = w.orca.state.items[item].at(-1)
  assert.match(restored.data.ask.context, /Use the buttons on this card/)
  assert.equal(w.orca.state.itemStatuses[item], 'needs-you')
  await recordInboxAnswers({ ...w, now })
  assert.equal(w.orca.state.items[item].at(-1).id, restored.id)
  assert.equal(readState(w.home, w.env).inbox[entry.id].askEvent, posted.askEvent)
  w.orca.comment(item, 'Review', {
    actor: { kind: 'owner', person: { accountId: 'account-owner' } }, at: '2026-12-04T08:09:00',
  }).data.answers = restored.id
  const result = await resolveDecision({ ...w, id: entry.id, now })
  assert.equal(result.status, 'confirmed')
  assert.equal(result.answer.askEvent, restored.id)
  assert.equal(result.answer.originalAskEvent, posted.askEvent)
})

test('a teammate does not acknowledge a quarantined decision as the owner', async () => {
  const w = world()
  const item = w.orca.addItem(20)
  updateState(w.home, s => ({ ...s, inbox: { example: { id: 'example', item, status: 'unrecoverable', recoveryError: { at: early.getTime() } } } }), w.env)
  const chat = fakeSession(w)
  const run = allTools({ ...w, env: chat.env, orca: w.orca }).find(tool => tool.name === 'decision_resolve').handler
  w.orca.comment(item, 'Saw this', { actor: { kind: 'owner', person: { accountId: 'example-member', name: 'Example member' } }, at: morning })
  assert.equal((await run({ id: 'example' })).recovery_acknowledged, false)
  w.orca.comment(item, 'Saw this', { at: morning })
  assert.equal((await run({ id: 'example' })).recovery_acknowledged, true)
})

for (const supported of [false, true]) test(`lead recommendation keeps original buttons (supported: ${supported})`, async () => {
  const w = world()
  w.orca.supportsFlag = async (_command, flag) => supported && flag === 'recommended'
  const lead = { id: 'example', statement: 'Explore an example', kind: 'project', confidence: 'medium', evidence: ['[chat:example 2026-12-04]'], status: 'open' }
  updateState(w.home, s => ({ ...s, leads: { example: lead } }), w.env)
  enqueueLead(w.home, lead, w.env, early)
  const posted = await deliverInbox({ ...w, now: morning })
  assert.equal(posted.status, 'delivered')
  const set = w.orca.calls.find(args => args[2] === 'set')
  assert.equal(set.includes('--recommended'), supported)
  if (supported) assert.equal(set[set.indexOf('--recommended') + 1], '2')
  const ask = w.orca.state.items[posted.item].at(-1).data.ask
  assert.deepEqual(ask.questions[0].options.map(option => option.label), ["Yes, let's talk", 'Not now', 'No'])
})

test('restoring a legacy grouped decision preserves an answered sibling and asks only the pending question', async () => {
  const w = world()
  const a = enqueueDecision(w.home, { kind: 'repair', subject: 'First change', body: 'First evidence.' }, w.env, early)
  const b = enqueueDecision(w.home, { kind: 'repair', subject: 'Second change', body: 'Second evidence.' }, w.env, early)
  const item = w.orca.addItem(10)
  const questions = [a, b].map(e => ({
    prompt: `Review this suggestion (${e.id.slice(0, 8)})?`,
    options: ['Review', 'Dismiss', 'Not now'].map(label => ({ label: `${label} (${e.id.slice(0, 8)})` })),
  }))
  const context = [a, b].map(e => `${e.subject}\n\n${e.body}\n\nDecision ${e.id}`).join('\n\n---\n\n')
  const original = w.orca.comment(item, context, { actor: { kind: 'bot', botId: BOT_ID }, at: morning })
  original.data.ask = { context, questions }
  const ids = [a.id, b.id]
  updateState(w.home, s => ({ ...s, inbox: Object.fromEntries([a, b].map(e => [e.id, {
    ...e, batch: { ids }, item, status: 'delivered', askEvent: original.id, deliveredAt: +morning,
  }])) }), w.env)
  w.orca.comment(item, `${questions[1].prompt} → ${questions[1].options[0].label}`, { at: '2026-12-04T08:06:00' }).data.answers = original.id
  w.orca.state.itemStatuses[item] = 'in_progress'
  const now = new Date('2026-12-04T08:07:00')
  w.orca.state.now = +now
  await recordInboxAnswers({ ...w, now })
  const restored = w.orca.state.items[item].at(-1)
  assert.deepEqual(restored.data.ask.questions, [questions[0]])
  assert.equal(readState(w.home, w.env).inbox[b.id].status, 'confirmed')
  w.orca.comment(item, questions[0].options[0].label, { at: '2026-12-04T08:08:00' }).data.answers = restored.id
  const result = await resolveDecision({ ...w, id: a.id, now })
  assert.equal(result.status, 'confirmed')
  assert.equal(result.answer.askEvent, restored.id)
})

test('a quiet precheck detects a moved card without writing and the real turn reports retryable restore errors', async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Track a decision', body: 'Cited evidence.' }, w.env, early)
  const { item } = await deliverInbox({ ...w, now: morning })
  const now = new Date(+morning + 60000)
  w.orca.state.now = +now
  w.orca.state.itemStatuses[item] = 'in_progress'
  w.orca.calls.length = 0
  w.orca.state.failOn = args => args[2] === 'set'
  const precheck = await runPrecheck({ ...w, job: 'inbox-delivery', now })
  assert.equal(precheck.reason, 'unanswered item cards ready to restore')
  assert.ok(!w.orca.calls.some(args => args[2] === 'set'))
  const failure = await deliverInbox({ ...w, now })
  assert.match(failure.item_restore_error, /Could not restore decision item/)
  const retryAt = readState(w.home, w.env).inbox[entry.id].answerRetryAt
  assert.equal(retryAt, +now + 5 * 60000)
  w.orca.state.failOn = null
  w.orca.state.now = retryAt
  await deliverInbox({ ...w, now: new Date(retryAt) })
  assert.equal(w.orca.state.itemStatuses[item], 'needs-you')
})

for (const precheck of [true, false]) test(`delivery reports a failed wake creation ${precheck ? 'after a read-only precheck' : 'while recording a new answer'}`, async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Choose a next step', body: 'Cited evidence.' }, w.env, early)
  const first = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(first.item, 'Not now', { at: '2026-12-04T08:06:00' })
  answer.data.answers = first.askEvent
  w.orca.commandSchema = async () => ({ commands: [{ command: 'automations create', usage: '--once --by' }] })
  w.orca.state.failOn = args => args.includes('--once')
  const now = new Date('2026-12-04T08:06:01')
  if (precheck) {
    const check = await runPrecheck({ ...w, job: 'inbox-delivery', now })
    assert.equal(check.run, true)
    assert.equal(check.warnings, undefined)
    assert.equal(w.orca.calls.filter(args => args.includes('--once')).length, 0)
  }
  const result = await deliverInbox({ ...w, now })
  assert.equal(w.orca.calls.filter(args => args.includes('--once')).length, 1)
  assert.match(result.warnings.join(' '), /A later delivery will retry the exact wake/)
  assert.match(readFileSync(join(w.home, result.report), 'utf8'), /A later delivery will retry the exact wake/)
  const saved = readState(w.home, w.env).inbox[entry.id]
  assert.equal(saved.snoozeUntil, now.getTime() + 7 * 86400000)
  assert.equal(saved.snoozeWakePending, first.askEvent)
  assert.equal(saved.snoozeWakeRetryAt, now.getTime() + 5 * 60000)

  w.orca.state.failOn = null
  await deliverInbox({ ...w, now: new Date(saved.snoozeWakeRetryAt - 1) })
  assert.equal(w.orca.calls.filter(args => args.includes('--once')).length, 1)
  const retryAt = new Date(saved.snoozeWakeRetryAt)
  assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now: retryAt })).reason, 'decision snooze wakes ready to schedule')
  const retry = await deliverInbox({ ...w, now: retryAt })
  assert.equal(retry.warnings, undefined)
  const attempts = w.orca.calls.filter(args => args.includes('--once'))
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[1], attempts[0])
  const finished = readState(w.home, w.env).inbox[entry.id]
  assert.equal(finished.snoozeWakePending, null)
  assert.equal(finished.snoozeWakeRetryAt, null)
})

for (const discovery of ['failed', 'unsupported']) test(`a snooze wake handles ${discovery} capability discovery`, async () => {
  const w = world()
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Choose a next step', body: 'Cited evidence.' }, w.env, early)
  const first = await deliverInbox({ ...w, now: morning })
  const answer = w.orca.comment(first.item, 'Not now', { at: '2026-12-04T08:06:00' })
  answer.data.answers = first.askEvent
  w.orca.commandSchema = async () => {
    if (discovery === 'failed') throw new Error('Discovery unavailable')
    return { commands: [{ command: 'automations create', usage: '--schedule' }] }
  }
  const now = new Date('2026-12-04T08:06:01')
  const result = await deliverInbox({ ...w, now })
  const saved = readState(w.home, w.env).inbox[entry.id]
  const attempts = () => w.orca.calls.filter(args => args.includes('--once')).length
  assert.equal(attempts(), 0)
  if (discovery === 'unsupported') {
    assert.equal(result.warnings, undefined)
    assert.equal(saved.snoozeWakePending, null)
    assert.equal(saved.snoozeWakeRetryAt, null)
    return
  }
  assert.match(result.warnings.join(' '), /retry the exact wake/)
  assert.equal(saved.snoozeWakePending, first.askEvent)
  assert.equal(saved.snoozeWakeRetryAt, now.getTime() + 5 * 60000)
  w.orca.commandSchema = async () => ({ commands: [{ command: 'automations create', usage: '--once --by' }] })
  await deliverInbox({ ...w, now: new Date(saved.snoozeWakeRetryAt) })
  assert.equal(attempts(), 1)
  assert.equal(readState(w.home, w.env).inbox[entry.id].snoozeWakePending, null)
})

for (const transition of ['answered', 'muted', 'invalidated']) test(`an early ${transition} decision removes only its snooze wait`, async () => {
  const w = world()
  const { syncWakes } = await import('../lib/wakes.mjs')
  const goal = { title: 'Sample goal', status: 'active' }
  updateState(w.home, s => ({ ...s, goals: { sample: goal } }), w.env)
  const entry = enqueueDecision(w.home, { goal: 'sample', kind: 'repair', subject: 'Choose a next step', body: 'Fixture evidence.' }, w.env, early)
  const first = await deliverInbox({ ...w, now: morning })
  const snoozedAt = new Date('2026-12-04T08:06:00')
  w.orca.comment(first.item, 'Not now', { at: snoozedAt.toISOString() }).data.answers = first.askEvent
  w.orca.commandSchema = async () => ({ commands: [{ command: 'automations create', usage: '--once --by' }] })
  assert.equal((await resolveDecision({ ...w, id: entry.id, now: snoozedAt })).status, 'snoozed')
  const [wake] = w.orca.state.automations
  const sibling = { id: 'unrelated', snoozeUntil: wake.once.by + 86400000, status: 'pending' }
  await syncWakes({ ...w, now: morning, botId: BOT_ID, decision: sibling.id, snoozes: [sibling] })
  const sameBot = w.orca.state.automations.find(a => a.id !== wake.id)
  const otherBot = { ...wake, id: 'other-wake', bot: { ...wake.bot, botId: 'other-bot' } }
  w.orca.state.automations.push(otherBot)
  updateState(w.home, s => ({
    ...s,
    goals: { sample: { ...goal, muted: transition === 'muted', status: transition === 'invalidated' ? 'closed' : 'active' } },
    inbox: { ...s.inbox, [sibling.id]: sibling },
  }), w.env)
  let now = new Date(+snoozedAt + 60000)
  if (transition === 'answered') {
    // Orca can still be dispatching the wait while ordinary delivery posts
    // the next ask after the snooze deadline.
    now = new Date(wake.once.by + 60000)
    w.orca.state.now = +now
    const next = await deliverInbox({ ...w, now })
    assert.equal(next.status, 'delivered')
    now = new Date(+now + 1000)
    w.orca.comment(next.item, 'Review', { at: now.toISOString() }).data.answers = next.askEvent
    assert.ok(w.orca.state.automations.some(a => a.id === wake.id))
    assert.equal((await resolveDecision({ ...w, id: entry.id, now })).status, 'confirmed')
  } else {
    assert.equal((await runPrecheck({ ...w, job: 'inbox-delivery', now })).run, true)
    await recordInboxAnswers({ ...w, now })
  }
  assert.deepEqual(w.orca.state.automations, [sameBot, otherBot])
})
