// U11: what the panel and status bar read (R27, R28), against fake bot homes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, plan } from '../lib/enroll.mjs'
import { writeInHome } from '../lib/files.mjs'
import { writeMirrors } from '../lib/mirror.mjs'
import { botOverview, dailySchedule, overview, readPanelLeads, statusFor } from '../lib/overview.mjs'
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

test('dailySchedule summarizes models and efforts before jobs run, including goal check-ins, weekly cadence and pauses', async () => {
  const w = await enrolled()
  // Add three daily goal check-ins and one weekly check-in (Monday only).
  for (const slug of ['alpha', 'beta', 'gamma']) {
    await w.orca.call(['automations', 'create', '--name', `orca-goals: goal-checkin ${slug}`, '--bot', w.bot, '--trigger', 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', '--prompt', 'p', '--model', 'claude-opus-5-5', '--effort', 'high'])
  }
  await w.orca.call(['automations', 'create', '--name', 'orca-goals: goal-checkin monday-only', '--bot', w.bot, '--trigger', 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', '--prompt', 'p', '--model', 'claude-opus-5-5', '--effort', 'high'])
  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli: w.orca, env: w.env })
  deactivate()
  await requests['mind.overview']({})

  // Tuesday 2026-12-08: 4 daily judgment + 3 daily check-ins = 7 Opus high runs; monday-only is notToday.
  const tuesday = botOverview(w.bot, { env: w.env, now: new Date('2026-12-08T03:00:00') })
  assert.equal(tuesday.dailySchedule.preview, false)
  assert.equal(tuesday.dailySchedule.paused, false)
  assert.equal(tuesday.dailySchedule.groups.length, 2)
  assert.equal(tuesday.dailySchedule.groups[0].model, 'claude-opus-5-5')
  assert.equal(tuesday.dailySchedule.groups[0].effort, 'high')
  assert.equal(tuesday.dailySchedule.groups[0].dailyRuns, 7)
  assert.deepEqual(tuesday.dailySchedule.groups[0].judgmentJobs.sort(), ['dream', 'ideas', 'skill-review', 'study'])
  assert.deepEqual(tuesday.dailySchedule.groups[0].checkinJobs.sort(), ['goal-checkin alpha', 'goal-checkin beta', 'goal-checkin gamma'])
  assert.equal(tuesday.dailySchedule.groups[1].model, 'claude-sonnet-5-5')
  assert.equal(tuesday.dailySchedule.groups[1].effort, 'medium')
  assert.deepEqual(tuesday.dailySchedule.groups[1].hourlyJobs.sort(), ['memory-upkeep', 'relationships'])
  assert.deepEqual(tuesday.dailySchedule.groups[1].hourlyReadingJobs.sort(), ['memory-upkeep', 'relationships'])
  // Fresh enrollment inbox-delivery uses BYHOUR=8,16 which Orca's single-hour RRULE parser rejects -> customSchedule (not guessed as 2 runs).
  assert.equal(tuesday.dailySchedule.groups[1].deliveryRuns, 0)
  assert.ok(tuesday.dailySchedule.customSchedule.some(c => c.key === 'inbox-delivery' && c.schedule === 'FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5'))
  assert.deepEqual(tuesday.dailySchedule.notToday, [{ key: 'goal-checkin monday-only', schedule: 'MO' }])

  // Monday 2026-12-07: monday-only IS included -> 8 Opus high runs today.
  const monday = botOverview(w.bot, { env: w.env, now: new Date('2026-12-07T03:00:00') })
  assert.equal(monday.dailySchedule.groups[0].dailyRuns, 8)
  assert.deepEqual(monday.dailySchedule.notToday, [])

  // Paused bot reports 0 scheduled runs today.
  await requests['mind.pause']({ bot: w.bot, paused: true })
  const paused = botOverview(w.bot, { env: w.env, now: new Date('2026-12-08T03:00:00') })
  assert.equal(paused.dailySchedule.paused, true)
  assert.deepEqual(paused.dailySchedule.groups, [])
})

test('dailySchedule previews expected models before enrollment and reflects non-Claude defaults', () => {
  const w = fakeWorld()
  const preview = botOverview(w.bot, { env: w.env, now: new Date('2026-12-08T03:00:00') })
  assert.equal(preview.enrolled, false)
  assert.equal(preview.dailySchedule.preview, true)
  assert.equal(preview.dailySchedule.groups[0].model, 'claude-opus-5-5')
  assert.equal(preview.dailySchedule.groups[0].effort, 'high')
  assert.equal(preview.dailySchedule.groups[0].dailyRuns, 4)
  assert.equal(preview.dailySchedule.groups[1].model, 'claude-sonnet-5-5')
  assert.equal(preview.dailySchedule.groups[1].effort, 'medium')
  assert.deepEqual(preview.dailySchedule.groups[1].hourlyJobs.sort(), ['memory-upkeep', 'relationships'])
  assert.deepEqual(preview.dailySchedule.checkinDefault, { agent: null, model: 'claude-opus-5-5', effort: 'high', launchSource: 'explicit' })

  // Custom settings override preview without changing defaults.
  const custom = botOverview(w.bot, { env: w.env, now: new Date('2026-12-08T03:00:00'), settings: { dreamModel: 'claude-sonnet-5-5', dreamEffort: 'low' } })
  assert.ok(custom.dailySchedule.groups.some(g => g.model === 'claude-sonnet-5-5' && g.effort === 'low' && g.judgmentJobs.includes('dream')))

  // Non-Claude bots without agentModels inherit the bot's own model.
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000009', name: w.bot, agent: 'codex' }))
  const codex = botOverview(w.bot, { env: w.env, now: new Date('2026-12-08T03:00:00') })
  assert.equal(codex.dailySchedule.groups.length, 1)
  assert.equal(codex.dailySchedule.groups[0].model, null)
  assert.equal(codex.dailySchedule.groups[0].effort, null)
})

test('dailySchedule isolates bad settings per bot without breaking overview or enrolled bots', async () => {
  const enrolledBot = await enrolled()
  const unenrolledBot = fakeWorld({ bot: 'Unenrolled' })
  // Share the same bots root so overview() inspects both bots together.
  const secondHome = join(enrolledBot.env.ORCA_GOALS_BOTS_ROOT, 'unenrolled')
  writeInHome(enrolledBot.home, 'mind/reports/.keep', '', enrolledBot.env)
  const fs = await import('node:fs')
  fs.mkdirSync(secondHome, { recursive: true })
  fs.writeFileSync(join(secondHome, 'bot.json'), fs.readFileSync(join(unenrolledBot.home, 'bot.json')))

  const out = overview([enrolledBot.bot, 'Unenrolled'], {
    env: enrolledBot.env,
    now: new Date('2026-12-08T03:00:00'),
    settings: { agentModels: 'not-valid', dreamTime: '99:99' },
  })
  assert.equal(out.bots[0].ok, true)
  assert.equal(out.bots[0].dailySchedule.error, null)
  assert.ok(out.bots[0].dailySchedule.groups.length > 0)
  assert.equal(out.bots[1].ok, true)
  assert.equal(out.bots[1].dailySchedule.preview, true)
  assert.match(out.bots[1].dailySchedule.error, /bad|time|agent model/i)
  assert.deepEqual(out.bots[1].dailySchedule.groups, [])
})

test('dailySchedule handles Orca --agent bot reset, explicit agentSetup without model, event waits, strict RRULEs, cron and hourly categories', async () => {
  const w = await enrolled()
  const botId = w.orca.state.automations[0].bot.botId
  updateState(w.home, s => ({
    ...s,
    jobSettings: {
      dream: { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    },
  }), w.env)

  // Step 1: Real Orca automation shapes mirrored through writeMirrors (full cycle).
  const liveAutomations = [
    // After `--agent bot` reset: Orca removes bot.agentSetup and emits no model/effort.
    { id: 'a-dream', name: 'orca-goals: dream', enabled: true, rrule: '0 4 * * *', timezone: 'UTC', bot: { botId, runsIn: 'new', resultsTo: 'none' } },
    // Explicit agentSetup with another agent and no model -> agent default, NOT bot default.
    { id: 'a-study', name: 'orca-goals: study', enabled: true, rrule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=30', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'codex' } } },
    // Explicit agentSetup with effort only (no model) -> preserves both agent and effort.
    { id: 'a-ideas', name: 'orca-goals: ideas', enabled: true, rrule: 'FREQ=DAILY;BYHOUR=7;BYMINUTE=0', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { options: { effort: 'low' } } } } },
    // Reconfigured reading job running daily -> readingJobs, NOT hourlyJobs.
    { id: 'a-mem', name: 'orca-goals: memory-upkeep', enabled: true, rrule: 'FREQ=DAILY;BYHOUR=12;BYMINUTE=0', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-sonnet-5-5', options: { effort: 'medium' } } } } },
    // Delivery reconfigured hourly -> hourlyOtherJobs, NOT hourlyReadingJobs.
    { id: 'a-deliv', name: 'orca-goals: inbox-delivery', enabled: true, rrule: 'FREQ=HOURLY;BYMINUTE=5', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-sonnet-5-5', options: { effort: 'medium' } } } } },
    // Timezone boundary: 2026-12-08T01:00:00Z is Monday in LA and Tuesday in Tokyo.
    { id: 'a-la', name: 'orca-goals: goal-checkin west', enabled: true, rrule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', timezone: 'America/Los_Angeles', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    { id: 'a-tokyo', name: 'orca-goals: goal-checkin east', enabled: true, rrule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', timezone: 'Asia/Tokyo', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    // Invalid RRULE BYHOUR=99 -> customSchedule (not 1 run).
    { id: 'a-badhour', name: 'orca-goals: goal-checkin badhour', enabled: true, rrule: 'FREQ=DAILY;BYHOUR=99;BYMINUTE=0', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    // Multi-hour RRULE BYHOUR=8,16 -> customSchedule (Orca's RRULE parser rejects it).
    { id: 'a-multihour', name: 'orca-goals: goal-checkin multihour', enabled: true, rrule: 'FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    // Valid 5-field cron with two hours -> 2 daily runs.
    { id: 'a-cron2', name: 'orca-goals: goal-checkin cron2', enabled: true, rrule: '5 8,16 * * *', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    // Duplicate minute token in cron (5,5) -> customSchedule (not known).
    { id: 'a-dupmin', name: 'orca-goals: goal-checkin dupmin', enabled: true, rrule: '5,5 8,16 * * *', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    // Whitespace inside BYDAY ("MO, TU") is rejected by Orca -> customSchedule (not known), never counted.
    { id: 'a-badbyday', name: 'orca-goals: goal-checkin badbyday', enabled: true, rrule: 'FREQ=WEEKLY;BYDAY=MO, TU;BYHOUR=9;BYMINUTE=0', timezone: 'America/Los_Angeles', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    // Event wait (real Orca array shape on: [...]) with deadline tomorrow -> customSchedule, NOT notToday.
    { id: 'a-wait', name: 'orca-goals: goal-checkin wait', enabled: true, once: { by: Date.parse('2026-12-09T09:00:00Z') }, on: [{ kind: 'mail' }], timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    // Pure once deadline with empty on: [] -> once_event: false -> customSchedule (one-off, not counted as recurring).
    { id: 'a-once', name: 'orca-goals: goal-checkin once', enabled: true, once: { by: Date.parse('2026-12-09T09:00:00Z') }, on: [], timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
    // Unsupported cron step and missing schedule -> customSchedule.
    { id: 'a-step', name: 'orca-goals: relationships', enabled: true, rrule: '*/15 * * * *', timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-sonnet-5-5', options: { effort: 'medium' } } } } },
    { id: 'a-missing', name: 'orca-goals: skill-review', enabled: true, rrule: null, timezone: 'UTC', bot: { botId, runsIn: 'new', agentSetup: { agent: 'claude', launch: { model: 'claude-opus-5-5', options: { effort: 'high' } } } } },
  ]
  writeMirrors(w.home, botId, liveAutomations, { env: w.env })
  // Legacy once_by mirror written before once_event existed -> must show "not known", NOT notToday.
  writeInHome(w.home, 'cron.d/a-legacy-once.yaml', 'id: "a-legacy-once"\nname: "orca-goals: goal-checkin legacy-once"\nenabled: true\nonce_by: "2026-12-09T09:00:00.000Z"\ntimezone: "UTC"\nmodel: "claude-opus-5-5"\neffort: "high"\nlaunch_listed: true\n', w.env)

  const view = botOverview(w.bot, { env: w.env, now: new Date('2026-12-08T01:00:00Z') })
  // Dream after `--agent bot` reset MUST NOT resurrect state.jobSettings.dream!
  const dreamJob = view.jobs.find(j => j.key === 'dream')
  assert.equal(dreamJob.model, null)
  assert.equal(dreamJob.agent, null)
  assert.equal(dreamJob.launchSource, 'unknown')
  const unknownGroup = view.dailySchedule.groups.find(g => g.launchSource === 'unknown')
  assert.deepEqual(unknownGroup.judgmentJobs, ['dream'])
  assert.equal(unknownGroup.model, null)

  // Study has explicit agentSetup { agent: 'codex' } -> codex default, separate from bot default.
  const studyJob = view.jobs.find(j => j.key === 'study')
  assert.equal(studyJob.agent, 'codex')
  assert.equal(studyJob.model, null)
  assert.equal(studyJob.launchSource, 'explicit')
  const codexGroup = view.dailySchedule.groups.find(g => g.agent === 'codex' && g.model === null)
  assert.deepEqual(codexGroup.judgmentJobs, ['study'])

  // Ideas has explicit agentSetup with effort only -> preserves agent='claude' and effort='low'.
  const ideasJob = view.jobs.find(j => j.key === 'ideas')
  assert.equal(ideasJob.agent, 'claude')
  assert.equal(ideasJob.model, null)
  assert.equal(ideasJob.effort, 'low')
  const effortOnlyGroup = view.dailySchedule.groups.find(g => g.agent === 'claude' && g.model === null && g.effort === 'low')
  assert.deepEqual(effortOnlyGroup.judgmentJobs, ['ideas'])

  // Sonnet group: daily memory-upkeep in readingJobs, hourly inbox-delivery in hourlyOtherJobs (NOT hourlyReadingJobs!).
  const sonnetGroup = view.dailySchedule.groups.find(g => g.model === 'claude-sonnet-5-5')
  assert.deepEqual(sonnetGroup.readingJobs, ['memory-upkeep'])
  assert.deepEqual(sonnetGroup.hourlyReadingJobs, [])
  assert.deepEqual(sonnetGroup.hourlyOtherJobs, ['inbox-delivery'])
  assert.equal(sonnetGroup.dailyRuns, 1)

  // Opus group: LA Monday check-in (1) + valid 5-field cron2 (2) = 3 daily runs; Tokyo Tuesday check-in in notToday.
  const opusGroup = view.dailySchedule.groups.find(g => g.model === 'claude-opus-5-5')
  assert.deepEqual(opusGroup.checkinJobs.sort(), ['goal-checkin cron2', 'goal-checkin west'])
  assert.equal(opusGroup.dailyRuns, 3)
  assert.deepEqual(view.dailySchedule.notToday, [{ key: 'goal-checkin east', schedule: 'MO' }])

  // Unverified RRULEs, bad BYDAY spacing, dup-minute cron, all once/wait/legacy-once, step cron, and missing schedule land in customSchedule (never guessed).
  const customKeys = view.dailySchedule.customSchedule.map(x => x.key).sort()
  assert.deepEqual(customKeys, ['goal-checkin badbyday', 'goal-checkin badhour', 'goal-checkin dupmin', 'goal-checkin legacy-once', 'goal-checkin multihour', 'goal-checkin once', 'goal-checkin wait', 'relationships', 'skill-review'])
  assert.match(view.dailySchedule.customSchedule.find(x => x.key === 'goal-checkin wait').schedule, /^event wait/)
  assert.match(view.dailySchedule.customSchedule.find(x => x.key === 'goal-checkin once').schedule, /^one-off/)
  assert.match(view.dailySchedule.customSchedule.find(x => x.key === 'goal-checkin legacy-once').schedule, /^not known/)
})

test('dailySchedule preview shares enrollment normalization for skillReviewDaily and deliveryPolicy', () => {
  const w = fakeWorld()
  updateState(w.home, s => ({ ...s, deliveryPolicy: { limit: 1 } }), w.env)
  // Tuesday 2026-12-08 with skillReviewDay: SU, but skillReviewDaily: true forces DAILY just like enroll.mjs.
  const view = botOverview(w.bot, {
    env: w.env,
    now: new Date('2026-12-08T03:00:00'),
    settings: { skillReviewDaily: true, skillReviewDay: 'SU' },
  })
  const opus = view.dailySchedule.groups.find(g => g.model === 'claude-opus-5-5')
  assert.ok(opus.judgmentJobs.includes('skill-review'))
  assert.deepEqual(view.dailySchedule.notToday, [])
  const sonnet = view.dailySchedule.groups.find(g => g.model === 'claude-sonnet-5-5')
  assert.equal(sonnet.deliveryRuns, 1)
})

test('dailySchedule rejects empty cron weekday elements and uppercases ASCII RRULE keywords', () => {
  const mkJob = (key, schedule) => ({
    key,
    ours: true,
    enabled: true,
    schedule,
    timezone: 'UTC',
    onceEvent: null,
    agent: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
    launchSource: 'explicit',
  })
  // 2026-12-07 is a Monday in UTC.
  const summary = dailySchedule({
    bot: 'bot',
    home: '/tmp/unused',
    enrolled: true,
    paused: false,
    now: new Date('2026-12-07T10:00:00Z'),
    jobs: [
      mkJob('goal-checkin trailing-dow', '5 8 * * MON,'),
      mkJob('goal-checkin leading-dow', '5 8 * * ,MON'),
      mkJob('goal-checkin empty-mid-dow', '5 8 * * MON,,TUE'),
      mkJob('goal-checkin lower-weekly', 'FREQ=WEEKLY;BYDAY=mo;BYHOUR=9'),
      mkJob('goal-checkin lower-daily', 'freq=daily;interval=1;byhour=4;byminute=0'),
      mkJob('goal-checkin lower-bad-space', 'FREQ=WEEKLY;BYDAY=mo, tu;BYHOUR=9'),
      mkJob('goal-checkin lower-empty-byday', 'FREQ=WEEKLY;BYDAY=mo,;BYHOUR=9'),
    ],
  })
  const opus = summary.groups.find(g => g.model === 'claude-opus-5-5')
  assert.deepEqual(opus.checkinJobs.sort(), ['goal-checkin lower-daily', 'goal-checkin lower-weekly'])
  assert.equal(opus.dailyRuns, 2)
  assert.deepEqual(
    summary.customSchedule.map(x => x.key).sort(),
    [
      'goal-checkin empty-mid-dow',
      'goal-checkin leading-dow',
      'goal-checkin lower-bad-space',
      'goal-checkin lower-empty-byday',
      'goal-checkin trailing-dow',
    ],
  )
})
