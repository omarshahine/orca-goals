// Regression tests for the PR #3 round 3 review (findings 4, 5 and 8; finding
// 1 is covered in approval.test.mjs). Everything here is synthetic.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, plan, setPaused } from '../lib/enroll.mjs'
import { lastRuns } from '../lib/overview.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { fakeOrca, fakeSession, fakeWorld, withApproval } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const clock = () => new Date('2026-11-30T10:00:00')
const SLUG = 'learn-swift-concurrency'
const JOB = `orca-goals: goal-checkin ${SLUG}`
const DAILY = 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0'

function world() {
  const w = fakeWorld()
  const orca = fakeOrca()
  const chat = fakeSession(w)
  const tools = (session = chat) => Object.fromEntries(allTools({ bot: w.bot, home: w.home, env: session.env, clock, session: {}, nodePath: '/usr/local/bin/node', orca }).map((x) => [x.name, x.handler]))
  return { ...w, orca, t: tools(), tools }
}

async function goal(w) {
  w.t.goal_search({ query: 'swift concurrency' })
  await withApproval(() => w.t.goal_create({ title: 'Learn Swift concurrency', kind: 'learning', outcome: 'Ship it.', item: 12 }), w.orca, 12)
}

async function enroll(w) {
  const p = await plan({ bot: w.bot, orca: w.orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  await apply(p, { orca: w.orca, pluginRoot, now: clock() })
  return p
}

test('R3 #4: a check-in scheduled while the bot is paused is created disabled; reconcile fixes a drifted enabled flag', async () => {
  const w = world()
  await enroll(w)
  await goal(w)
  await setPaused({ bot: w.bot, orca: w.orca, paused: true })
  const s = await withApproval(() => w.t.goal_checkin_schedule({ slug: SLUG, schedule: DAILY }), w.orca, 12)
  assert.deepEqual(s.done, ['create-automation'])
  const job = () => w.orca.state.automations.find((a) => a.name === JOB)
  assert.equal(job().enabled, false)

  // Reconcile corrects the flag when it drifts from the pause state.
  job().enabled = true
  await enroll(w)
  assert.equal(job().enabled, false)
  // Resume enables it; a job disabled behind Orca's back is enabled again.
  await setPaused({ bot: w.bot, orca: w.orca, paused: false })
  assert.equal(job().enabled, true)
  job().enabled = false
  await enroll(w)
  assert.equal(job().enabled, true)
  assert.equal((await enroll(w)).steps.filter((x) => /automation/.test(x.kind)).length, 0)
})

test('R3 #5: a close that lands while the scheduler waits on Orca removes the job just created; a later close is idempotent', async () => {
  const w = world()
  await goal(w)
  const first = await w.t.goal_checkin_schedule({ slug: SLUG, schedule: DAILY })
  w.orca.comment(first.item, first.phrase)
  // goal_close commits and finishes its cleanup while `automations create` is
  // in flight, so the job appears only after the close.
  const call = w.orca.call
  w.orca.call = async (args) => {
    if (args[0] === 'automations' && args[1] === 'create') {
      updateState(w.home, (st) => ({ ...st, goals: { ...st.goals, [SLUG]: { ...st.goals[SLUG], status: 'closed', checkin: null } } }))
    }
    return call(args)
  }
  const r = await w.t.goal_checkin_schedule({ slug: SLUG, schedule: DAILY })
  w.orca.call = call
  assert.equal(r.closed, true)
  assert.equal(r.done, undefined)
  assert.equal(r.removed.length, 1)
  assert.deepEqual(w.orca.state.automations, [])
  assert.equal(readState(w.home).goals[SLUG].status, 'closed')

  // A job that still shows up after the close's cleanup is removed by another
  // close, with no new approval.
  await w.orca.call(['automations', 'create', '--name', JOB, '--bot', w.bot, '--trigger', DAILY, '--prompt', 'p', '--item', '12'])
  const again = await w.t.goal_close({ slug: SLUG, reason: 'Dropped.' })
  assert.deepEqual([again.status, again.removed.length, again.needs_approval], ['closed', 1, undefined])
  assert.deepEqual(w.orca.state.automations, [])
  const third = await w.t.goal_close({ slug: SLUG, reason: 'Dropped.' })
  assert.deepEqual([third.status, third.removed], ['closed', []])
})

test('R3 #8: on a same-day upgrade the report counter continues past legacy dream-2.md, and the panel shows the new report', () => {
  const w = world()
  const dir = join(w.home, 'mind', 'reports')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '2026-11-30-dream.md'), '# dream\n\n- status: ok\n')
  writeFileSync(join(dir, '2026-11-30-dream-2.md'), '# dream\n\n- status: ok\n')
  const run = w.tools(fakeSession(w, { title: 'orca-goals: dream run 1' }))
  const r = run.run_report({ job: 'dream', status: 'failed', summary: 'crashed' })
  assert.equal(r.report, 'mind/reports/2026-11-30-dream~3.md')
  assert.deepEqual(lastRuns(w.home).dream, { date: '2026-11-30', status: 'failed', file: r.report })
  assert.equal(run.run_report({ job: 'dream', status: 'ok', summary: 'fine' }).report, r.report)
})

test('R3 #8: the panel ranks a legacy -n and a current ~n report of the same day in one order', () => {
  const w = world()
  const dir = join(w.home, 'mind', 'reports')
  mkdirSync(dir, { recursive: true })
  // Written in either order, ~2 (current format, written later) wins the tie.
  writeFileSync(join(dir, '2026-11-30-dream~2.md'), '# dream\n\n- status: failed\n')
  writeFileSync(join(dir, '2026-11-30-dream-2.md'), '# dream\n\n- status: ok\n')
  assert.equal(lastRuns(w.home).dream.file, 'mind/reports/2026-11-30-dream~2.md')
  writeFileSync(join(dir, '2026-11-30-dream-3.md'), '# dream\n\n- status: ok\n')
  assert.equal(lastRuns(w.home).dream.file, 'mind/reports/2026-11-30-dream-3.md')
})
