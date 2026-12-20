// Regression tests for Codex round 2 on PR #3 (each failed at 3fef0c8).
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, plan } from '../lib/enroll.mjs'
import { botOverview } from '../lib/overview.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { keyFromAutomationName, parseReportName, reportKey } from '../lib/reports.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { listGoals } from '../lib/tools/goals.mjs'
import { readLeads } from '../lib/tools/study.mjs'
import { fakeOrca, fakeSession, fakeWorld, withApproval } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const clock = () => new Date('2026-11-30T10:00:00')
const SLUG = 'learn-swift-6'

function world() {
  const w = fakeWorld()
  const orca = fakeOrca()
  const chat = fakeSession(w)
  const tools = (session = chat, extra = {}) => Object.fromEntries(allTools({ bot: w.bot, home: w.home, env: session.env, clock, session: {}, nodePath: '/usr/local/bin/node', orca, ...extra }).map((x) => [x.name, x.handler]))
  return { ...w, orca, chat, t: tools(), tools, run: () => tools(fakeSession(w, { title: 'orca-goals: study run 1' })) }
}

async function goal(w, item = 12) {
  w.t.goal_search({ query: 'swift' })
  await withApproval(() => w.t.goal_create({ title: 'Learn Swift 6', slug: SLUG, kind: 'learning', outcome: 'Ship it.', item }), w.orca, item)
}


const lead = { statement: 'You are learning Swift 6', kind: 'learning', confidence: 'medium', evidence: ['Asked twice [digest:2026-11-29]'], confirm_if: 'He says so', reject_if: 'He says no' }
const LEAD_ID = 'you-are-learning-swift-6'

test('R2 P2: a lead changed after the challenge needs a new approval', async () => {
  const w = world()
  await w.run().lead_upsert(lead)
  const first = await w.t.lead_decide({ id: LEAD_ID, decision: 'yes', item: 40 })
  await w.run().lead_upsert({ ...lead, id: LEAD_ID, statement: 'You are learning Swift 6 and Kotlin', confidence: 'high' })
  w.orca.comment(40, first.phrase)
  const again = await w.t.lead_decide({ id: LEAD_ID, decision: 'yes', item: 40 })
  assert.equal(again.needs_approval, true)
  assert.notEqual(again.phrase, first.phrase)
  assert.equal(readLeads(w.home)[0].status, 'open')
})

test('R2 P2: a lead changed between the approval and the commit is not decided', async () => {
  const w = world()
  await w.run().lead_upsert(lead)
  const t = w.tools(w.chat, {
    stateHooks: {
      beforeCommit: (attempt) => {
        if (attempt === 0) updateState(w.home, (s) => ({ ...s, leads: { ...s.leads, [LEAD_ID]: { ...s.leads[LEAD_ID], statement: 'Something else entirely' } } }))
      },
    },
  })
  const first = await t.lead_decide({ id: LEAD_ID, decision: 'yes', item: 40 })
  w.orca.comment(40, first.phrase)
  await assert.rejects(t.lead_decide({ id: LEAD_ID, decision: 'yes', item: 40 }), /changed after the owner approved it/)
  assert.deepEqual([readLeads(w.home)[0].status, readLeads(w.home)[0].statement], ['open', 'Something else entirely'])
})

test('R2 P2: a deleted goal folder stops its check-in: reconcile removes the job, precheck skips, nothing recreates the folder (R16)', async () => {
  const w = world()
  await apply(await plan({ bot: w.bot, orca: w.orca, pluginRoot, nodePath: '/usr/local/bin/node' }), { orca: w.orca, pluginRoot, now: clock() })
  await goal(w)
  await withApproval(() => w.t.goal_checkin_schedule({ slug: SLUG, schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }), w.orca, 12)
  assert.ok(w.orca.state.automations.some((a) => a.name === `orca-goals: goal-checkin ${SLUG}`))
  rmSync(join(w.home, 'goals', SLUG), { recursive: true })
  assert.deepEqual([listGoals(w.home)[0].status, listGoals(w.home)[0].flags], ['deleted', ['deleted']])
  const r = await runPrecheck({ bot: w.bot, job: 'goal-checkin', goal: SLUG, home: w.home, orca: w.orca })
  assert.deepEqual([r.run, r.reason], [false, `goal ${SLUG} is deleted`])
  assert.throws(() => w.t.goal_checkin_save_pending({ slug: SLUG, source_id: 'm1', source: 'mail', content: 'x' }), /folder is gone/)
  assert.throws(() => w.t.goal_checkin_advance({ slug: SLUG, status: 'advanced', checkpoint: 'cp', inputs: [] }), /folder is gone/)
  assert.equal(existsSync(join(w.home, 'goals', SLUG)), false)
  await apply(await plan({ bot: w.bot, orca: w.orca, pluginRoot, nodePath: '/usr/local/bin/node' }), { orca: w.orca, pluginRoot, now: clock() })
  assert.equal(w.orca.state.automations.some((a) => a.name.includes('goal-checkin')), false)
  assert.equal(existsSync(join(w.home, 'goals', SLUG)), false)
  assert.equal(botOverview(w.bot).goals.length, 0)
})

test('R2 P2: the job templates read status, checkpoint and current state where the tools write them', async () => {
  const w = world()
  await goal(w)
  w.t.goal_checkin_advance({ slug: SLUG, status: 'advanced', checkpoint: 'Through msg-1', inputs: [], current_state: 'One week in.' })
  const goalMd = readFileSync(join(w.home, 'goals', SLUG, 'GOAL.md'), 'utf8')
  const status = readFileSync(join(w.home, 'goals', SLUG, 'STATUS.md'), 'utf8')
  const front = goalMd.slice(0, goalMd.indexOf('\n---', 4))
  for (const f of ['status:', 'checkpoint:', 'item:', 'checkin:']) assert.ok(!front.includes(f), `GOAL.md frontmatter has no ${f}`)
  assert.ok(!goalMd.includes('## Checkpoint') && !goalMd.includes('## Current state'))
  for (const f of ['- Status: active', '## Current state\n\nOne week in.', '## Checkpoint\n\nThrough msg-1']) assert.ok(status.includes(f), `STATUS.md has ${f}`)
  const read = (f) => readFileSync(new URL(`../templates/jobs/${f}`, import.meta.url), 'utf8')
  const checkin = read('goal-checkin.md')
  const readSection = checkin.slice(checkin.indexOf('## Read'), checkin.indexOf('## Write'))
  assert.match(readSection, /1\. `goals\/<slug>\/STATUS\.md`.*status.*current state.*checkpoint/)
  assert.match(readSection, /since the checkpoint in STATUS\.md/)
  assert.doesNotMatch(readSection, /GOAL\.md`: the outcome, the current state/)
  const study = read('study.md')
  assert.doesNotMatch(study, /`status` is `active`/)
  assert.match(study, /`goal_search`/)
  assert.match(study, /STATUS\.md/)
  // goal_search, which Study uses to find them, reports kind and status, and no quiz flag.
  const found = w.run().goal_search({ query: 'learning' }).active
  assert.deepEqual(found.map((g) => [g.slug, g.kind, g.status]), [[SLUG, 'learning', 'active']])
  assert.ok(found.every((g) => !('quiz' in g)))
})

test('R2 P2: one report key for writing, parsing and the panel job row (failed check-in, slug with digits)', async () => {
  const w = world()
  await goal(w)
  await withApproval(() => w.t.goal_checkin_schedule({ slug: SLUG, schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }), w.orca, 12)
  const run = w.tools(fakeSession(w, { title: `orca-goals: goal-checkin ${SLUG} run 1` }))
  const r1 = run.run_report({ job: 'goal-checkin', goal: SLUG, status: 'ok', summary: 'fine' })
  const r2 = run.run_report({ job: 'goal-checkin', goal: SLUG, status: 'failed', summary: 'mail down' })
  assert.deepEqual([r1.report, r2.report], [`mind/reports/2026-11-30-goal-checkin--${SLUG}.md`, `mind/reports/2026-11-30-goal-checkin--${SLUG}.md`])
  // The panel's rows come from the cron.d mirrors the precheck refreshes.
  await runPrecheck({ bot: w.bot, job: 'goal-checkin', goal: SLUG, home: w.home, orca: w.orca })
  const o = botOverview(w.bot)
  const row = o.jobs.find((j) => j.name === `orca-goals: goal-checkin ${SLUG}`)
  assert.equal(row.key, `goal-checkin ${SLUG}`)
  assert.deepEqual([row.lastRun.status, row.lastRun.file], ['failed', r2.report])
  assert.equal(o.lastRuns[reportKey('goal-checkin', SLUG)].status, 'failed')
  assert.equal(keyFromAutomationName(`orca-goals: goal-checkin ${SLUG}`), reportKey('goal-checkin', SLUG))
  assert.deepEqual(parseReportName('2026-11-30-dream-2.md'), { date: '2026-11-30', job: 'dream', goal: null, key: 'dream', n: 2 })
  assert.deepEqual(parseReportName('2026-11-30-skill-review.md').key, 'skill-review')
  assert.deepEqual(parseReportName('2026-11-30-goal-checkin--a1--b2~3.md'), { date: '2026-11-30', job: 'goal-checkin', goal: 'a1--b2', key: 'goal-checkin a1--b2', n: 3 })
  assert.equal(keyFromAutomationName('Weekly tidy'), null)
})
