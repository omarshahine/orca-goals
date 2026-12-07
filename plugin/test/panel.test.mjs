// U11: what the panel and status bar read (R27, R28), against fake bot homes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, plan } from '../lib/enroll.mjs'
import { writeInHome } from '../lib/files.mjs'
import { botOverview, overview, readPanelLeads, statusFor } from '../lib/overview.mjs'
import { updateState } from '../lib/state.mjs'
import { enqueueDecision } from '../lib/inbox.mjs'
import { allTools } from '../lib/tools/index.mjs'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost, fakeOrca, fakeSession, fakeWorld, withApproval } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const R2 = ['AGENTS.md', 'CLAUDE.md', 'bot.json', 'SOUL.md', 'MEMORY.md', 'skills/example/SKILL.md']
const fingerprint = (home) => Object.fromEntries(R2.map((f) => [f, createHash('sha256').update(readFileSync(join(home, f))).digest('hex') + statSync(join(home, f)).mtimeMs]))

test('snoozed leads stay visible without counting as fresh requests, alongside queued decisions', () => {
  const w = fakeWorld()
  const now = new Date('2026-12-04T10:00:00')
  updateState(w.home, s => ({ ...s, leads: { example: { id: 'example', statement: 'Example lead', kind: 'project', confidence: 'high', evidence: ['[chat:example 2026-12-04]'], confirmIf: 'Repeated', rejectIf: 'One-off', status: 'open', snoozeUntil: now.getTime() + 86400000 } } }), w.env)
  enqueueDecision(w.home, { kind: 'repair', subject: 'Review an interaction', body: 'An example to review.' }, w.env, now)
  const view = botOverview(w.bot, { env: w.env, now })
  assert.equal(view.leads.length, 1)
  assert.equal(view.leads[0].snoozed, true)
  assert.equal(view.decisions[0].title, 'Review an interaction')
  assert.equal(view.awaiting, 1)
})

test('legacy memory-removal entries never show as decisions awaiting the owner', () => {
  const w = fakeWorld()
  const now = new Date('2026-12-04T10:00:00')
  const legacy = id => ({ id, kind: 'forget', source: { kind: 'forget', fact: 'The owner likes tea.' }, subject: 'Review a proposed memory removal', body: 'Suggested removal.', status: id === 'queued' ? 'pending' : 'delivered', item: id === 'queued' ? null : 7, createdAt: now.getTime(), priority: 1 })
  updateState(w.home, s => ({ ...s, inbox: { queued: legacy('queued'), posted: legacy('posted'), sourceOnly: { ...legacy('posted'), kind: 'repair' } } }), w.env)
  const view = botOverview(w.bot, { env: w.env, now })
  assert.deepEqual(view.decisions, [])
  assert.equal(view.awaiting, 0)
})

async function enrolled() {
  const w = fakeWorld()
  const orca = fakeOrca()
  await apply(await plan({ bot: w.bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' }), { orca, pluginRoot, now: new Date('2026-11-30T09:00:00') })
  return { ...w, orca }
}

test('an empty bot: not enrolled, nothing awaiting', () => {
  const { bot } = fakeWorld()
  const o = botOverview(bot)
  assert.equal(o.ok, true)
  assert.equal(o.enrolled, false)
  assert.equal(o.awaiting, 0)
  assert.deepEqual([o.dream, o.studying, o.leads, o.goals, o.proposals, o.jobs], [null, null, [], [], [], []])
  assert.deepEqual(botOverview('Nobody'), { bot: 'Nobody', ok: false, error: 'no bot home on this host', awaiting: 0 })
})

test('a bot with a pending lead, a proposal and a goal without an item (real goal and lead records)', async () => {
  const w = await enrolled()
  const { bot, home } = w
  const clock = () => new Date('2026-11-30T10:00:00')
  const run = Object.fromEntries(allTools({ bot, home, env: fakeSession(w, { title: 'orca-goals: study run 1' }).env, clock, orca: w.orca }).map((x) => [x.name, x.handler]))
  const chatSession = fakeSession(w)
  const chat = Object.fromEntries(allTools({ bot, home, env: chatSession.env, clock, orca: w.orca }).map((x) => [x.name, x.handler]))
  run.proposal_write({ kind: 'skill', name: 'weekly-summary', description: 'Weekly summary.', markdown: '# Weekly summary\n', evidence: ['2026-11-22 [chat:a 2026-11-22]', '2026-11-29 [chat:b 2026-11-29]'] })
  const lead = { kind: 'learning', confidence: 'medium', evidence: ['Asked twice [digest:2026-11-29]'], confirm_if: 'He says so', reject_if: 'He says no' }
  run.lead_upsert({ ...lead, statement: 'Learning an example language' })
  run.lead_upsert({ ...lead, statement: 'Old idea', confidence: 'low' })
  await withApproval(() => chat.lead_decide({ id: 'old-idea', decision: 'no', item: 40 }), w.orca, 40)
  for (const [title, kind, item] of [['Read more', 'learning', 11], ['Ship it', 'project', 12], ['Old goal', 'habit', 14]]) {
    chat.goal_search({ query: title })
    await withApproval(() => chat.goal_create({ title, kind, outcome: 'Done.', item }), w.orca, item)
  }
  // "Read more" was recorded before items were required: it has none.
  updateState(home, (s) => ({ ...s, goals: { ...s.goals, 'read-more': { ...s.goals['read-more'], item: null } } }))
  await withApproval(() => chat.goal_close({ slug: 'old-goal', reason: 'Dropped.' }), w.orca, 14, '2026-11-30T10:06:00')
  writeInHome(home, 'goals/STUDYING.md', '# Studying\n')
  run.dream_write({ markdown: ['Portrait of the owner', 'How to work with the owner', 'Current frictions', 'Relationship guidance', 'Interactions to repair'].map((s) => `## ${s}\n\n- None.\n`).join('\n') })
  run.run_report({ job: 'dream', status: 'ok', summary: 'fine' })
  const o = botOverview(bot)
  assert.equal(o.enrolled, true)
  assert.deepEqual(o.leads.map((l) => [l.id, l.title, l.confidence]), [['learning-an-example-language', 'Learning an example language', 'medium']])
  assert.deepEqual(o.proposals.map((p) => p.path).sort(), ['proposals/skills/weekly-summary', 'proposals/soul/2026-11-30-enroll-soul-line.md'])
  assert.deepEqual(o.goals.map((g) => [g.slug, g.item, g.noItem]), [['read-more', null, true], ['ship-it', '12', false]])
  assert.equal(o.awaiting, 1 + 2 + 1)
  assert.equal(o.dream.date, '2026-11-30')
  assert.doesNotMatch(o.dream.markdown, /orca-goals: copy of/)
  assert.equal(o.studying, '# Studying\n')
  assert.deepEqual(o.jobs.map((j) => [j.name, j.enabled]), [['orca-goals: dream', true], ['orca-goals: study', true], ['orca-goals: skill-review', true], ['orca-goals: inbox-delivery', true], ['orca-goals: memory-upkeep', true], ['orca-goals: relationships', true], ['orca-goals: ideas', true]])
  assert.equal(o.lastRuns.dream.status, 'ok')
  const s = statusFor(overview([bot, 'Nobody']))
  assert.deepEqual([s.text, s.tone], ['Mind 4', 'accent'])
  assert.match(s.tooltip, /Testbot: 4/)
  assert.match(s.tooltip, /awaiting you on this host/)
  assert.equal(statusFor(overview([])).tooltip, 'orca-goals: nothing awaiting you on this host')
})

test('the panel reads leads from state, not from a hand-edited LEADS.md, and skips damaged records', () => {
  const { home } = fakeWorld()
  writeInHome(home, 'goals/LEADS.md', '# Leads\n\n## Planted lead\n\n- status: open\n')
  updateState(home, (s) => ({ ...s, leads: { broken: { id: 'broken' }, constructor: 'x' } }))
  assert.deepEqual(readPanelLeads(home), [])
})

test('panel requests: overview refreshes mirrors and the status bar, pause and run go through the worker', async () => {
  const { bot, home, orca } = await enrolled()
  const before = fingerprint(home)
  orca.state.automations.push({ id: 'other-1', name: 'Weekly tidy', enabled: true, rrule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', bot: { botId: orca.state.automations[0].bot.botId } })
  const { host, requests, status, posts } = fakeHost({ bots: `${bot},Ghost` })
  activate(host, { cli: orca })
  deactivate()
  const o = await requests['mind.overview']({})
  assert.deepEqual(o.bots.map((b) => [b.bot, b.ok]), [['Testbot', true], ['Ghost', false]])
  assert.ok(existsSync(join(home, 'cron.d/other-1.yaml')), 'panel open refreshes cron.d (KTD8)')
  assert.equal(o.bots[0].jobs.length, 8)
  assert.equal(status.at(-1).id, 'awaiting')
  assert.equal(status.at(-1).text, 'Mind 1')

  const r = await requests['mind.pause']({ bot, paused: true })
  assert.deepEqual(r, { paused: true, automations: 7 })
  assert.deepEqual(orca.state.automations.map((a) => [a.id, a.enabled]), [['auto-1', false], ['auto-2', false], ['auto-3', false], ['auto-4', false], ['auto-5', false], ['auto-6', false], ['auto-7', false], ['other-1', true]])
  assert.equal(botOverview(bot).paused, true)
  assert.deepEqual(posts, [{ event: 'mind.changed', payload: { bot } }])
  await requests['mind.pause']({ bot, paused: false })
  assert.deepEqual(orca.state.automations.map((a) => a.enabled), [true, true, true, true, true, true, true, true])

  await requests['mind.run']({ bot, job: 'skill-review' })
  assert.deepEqual(orca.calls.at(-1), ['automations', 'run', 'auto-3'])
  await requests['mind.run']({ bot, job: 'study' })
  assert.deepEqual(orca.calls.at(-1), ['automations', 'run', 'auto-2'])
  assert.ok(readdirSync(join(home, 'mind/digest')).some((f) => f.endsWith('-skill-review.md')))
  await assert.rejects(requests['mind.run']({ bot, job: 'rm -rf' }), /unknown job/)
  await assert.rejects(requests['mind.run']({ bot: 'Intruder', job: 'dream' }), /not a bot in the orca-goals Bots setting/)
  await assert.rejects(requests['mind.pause']({ bot: '../x', paused: true }), /not a bot/)
  assert.deepEqual(fingerprint(home), before)
})

test('a paused bot: reconcile creates a missing job disabled, and the panel shows paused', async () => {
  const { bot, home, orca } = await enrolled()
  const { host, requests } = fakeHost({ bots: bot })
  activate(host, { cli: orca })
  deactivate()
  await requests['mind.pause']({ bot, paused: true })
  orca.state.automations = orca.state.automations.filter((a) => a.name !== 'orca-goals: skill-review')
  await apply(await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' }), { orca, pluginRoot })
  const created = orca.state.automations.find((a) => a.name === 'orca-goals: skill-review')
  assert.equal(created.enabled, false)
  const o = await requests['mind.overview']({})
  assert.equal(o.bots[0].paused, true)
  assert.deepEqual(o.bots[0].jobs.map((j) => j.enabled), [false, false, false, false, false, false, false])
  assert.ok(existsSync(join(home, 'mind/state')))
})

test('upgraded runtime warns about missing delivery job and delivered entries stop increasing count', async () => {
  const w = await enrolled()
  const now = new Date('2026-12-04T10:00:00')
  assert.equal(botOverview(w.bot, { env: w.env, now }).deliveryJobMissing, false)
  const baseline = botOverview(w.bot, { env: w.env, now }).awaiting
  const entry = enqueueDecision(w.home, { kind: 'repair', subject: 'Example', body: 'Example review.' }, w.env, now)
  assert.equal(botOverview(w.bot, { env: w.env, now }).awaiting, baseline + 1)
  updateState(w.home, s => ({ ...s, inbox: { ...s.inbox, [entry.id]: { ...s.inbox[entry.id], status: 'delivered' } } }), w.env)
  assert.equal(botOverview(w.bot, { env: w.env, now }).awaiting, baseline)
  for (const name of readdirSync(join(w.home, 'cron.d'))) {
    const path = join(w.home, 'cron.d', name)
    if (readFileSync(path, 'utf8').includes('inbox-delivery')) writeInHome(w.home, `cron.d/${name}`, '', w.env)
  }
  assert.equal(botOverview(w.bot, { env: w.env, now }).deliveryJobMissing, true)
})
