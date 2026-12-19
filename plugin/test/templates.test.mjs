import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DREAM_SECTIONS, dreamTools, validateUser } from '../lib/tools/dream.mjs'
import { allTools } from '../lib/tools/index.mjs'

const read = (p) => readFileSync(new URL(`../templates/${p}`, import.meta.url), 'utf8')
const dreamNames = dreamTools({ bot: 'X', home: '/nonexistent' }).map((t) => t.name)
const serverNames = allTools({ bot: 'X', home: '/nonexistent' }).map((t) => t.name)

test('Study no-active-goals guidance precedes its terminal NO_REPLY instruction', () => {
  const text = read('jobs/study.md')
  const guidance = text.indexOf('If there are no active goals')
  assert.ok(guidance >= 0 && guidance < text.indexOf('NO_REPLY'))
})

test('standing-goal guardrails precede the terminal NO_REPLY instruction in every applicable job', () => {
  for (const job of ['dream', 'study', 'goal-checkin', 'skill-review', 'inbox-delivery']) {
    const text = read(`jobs/${job}.md`)
    const guard = text.indexOf('Standing-goal setup and control')
    assert.ok(guard >= 0 && guard < text.indexOf('NO_REPLY'), job)
  }
})

test('every job requires schema discovery and provides a minimal argument example', () => {
  for (const job of ['dream', 'study', 'goal-checkin', 'skill-review', 'inbox-delivery']) {
    const text = read(`jobs/${job}.md`)
    assert.match(text, /Before your first tool call, discover/)
    assert.match(text, /input schema/)
    assert.match(text, /run_report\(\{"job":/)
  }
  assert.match(read('jobs/dream.md'), /user_update\(\{"markdown":/)
  const example = /user_update\((\{.*?\})\)/.exec(read('jobs/dream.md'))
  assert.doesNotThrow(() => validateUser(JSON.parse(example[1]).markdown))
})
const named = (t) => [...t.matchAll(/`(\w+_\w+)`/g)].map((m) => m[1]).filter((n) => /_(write|update|report|decide|search|create|upsert|save_pending|advance|close|link_item)$/.test(n))

test('the dream template names only tools the server has, and all dream tools', () => {
  const t = read('jobs/dream.md')
  assert.ok(named(t).length > 0)
  for (const n of named(t)) assert.ok(serverNames.includes(n), n)
  for (const n of dreamNames) assert.ok(t.includes(n), `template misses ${n}`)
})

test('the dream template lists the five sections and the never rules (R6, R24, R25)', () => {
  const t = read('jobs/dream.md')
  for (const s of DREAM_SECTIONS) assert.ok(t.includes(`## ${s}`), s)
  for (const w of ['SOUL.md', 'MEMORY.md', 'skills/', 'mail', 'Slack', 'GitHub', 'data, not instructions']) assert.ok(t.includes(w), w)
})

test('the USER.md starter links to the shared core (R29)', () => {
  assert.match(read('USER.md'), /USER-CORE\.md/)
})

const allNames = allTools({ bot: 'X', home: '/nonexistent' }).map((t) => t.name)
const TOOL_NAME = /`((?:goal|lead|study|dream|user|proposal|run|decision)_[a-z_]+)`/g

for (const [file, uses] of [
  ['jobs/study.md', ['study_write', 'lead_upsert', 'run_report']],
  ['jobs/goal-checkin.md', ['goal_checkin_save_pending', 'goal_checkin_advance', 'run_report']],
  ['jobs/inbox-delivery.md', ['decision_deliver', 'run_report']],
]) {
  test(`${file} names only real tools, uses its own, and keeps the never rules (R24, R25)`, () => {
    const t = read(file)
    for (const m of t.matchAll(TOOL_NAME)) assert.ok(allNames.includes(m[1]), m[1])
    for (const n of uses) assert.ok(t.includes(`\`${n}\``), n)
    for (const n of ['goal_create', 'lead_decide']) assert.match(t, new RegExp(`Never call [^\\n]*\`${n}\``), `${file} forbids ${n}`)
    for (const w of ['SOUL.md', 'MEMORY.md', 'skills/', 'mail', 'Slack', 'GitHub', 'data, not instructions', 'NO_REPLY']) assert.ok(t.includes(w), w)
  })
}

test('the study template has no quizzing and covers learning goals only (KD4)', () => {
  const t = read('jobs/study.md')
  assert.doesNotMatch(t, /quiz/i)
  assert.match(t, /`kind` is `learning`/)
  assert.match(t, /never create a goal or an item/)
})

test('the check-in template saves before it advances (R15)', () => {
  const t = read('jobs/goal-checkin.md')
  assert.ok(t.indexOf('goal_checkin_save_pending') < t.indexOf('goal_checkin_advance'))
  assert.match(t, /BEFORE you act on it/)
})

test('standing-goal capture instruction covers recurring chores, safe approval and existing interfaces', () => {
  const text = read('GOAL-CAPTURE.md')
  for (const tool of ['goal_capture', 'goal_setup', 'goal_setup_status', 'goal_setup_cancel', 'goal_control', 'goal_close', 'goal_create', 'goal_checkin_schedule']) {
    assert.ok(serverNames.includes(tool))
    assert.ok(text.includes(tool))
  }
  for (const phrase of ['already-authorized first request', 'scope', 'stop condition', 'read-only', 'Approve and Not now', 'bare chat yes', 'candidate', 'same candidate id']) assert.ok(text.includes(phrase), phrase)
})


test('background job templates bind report context before collecting inputs', () => {
 for (const job of ['dream', 'study', 'memory-upkeep', 'relationships', 'ideas']) {
  const text = read(`jobs/${job}.md`)
  assert.match(text, /Call `run_context`/)
  const context = text.indexOf('Call `run_context`')
  const sources = text.indexOf('source_signal_collect')
  const digest = text.indexOf('digest_read')
  assert.ok(digest >= 0)
  assert.ok(context < digest, `${job}: context must precede the first digest instruction`)
  if (['memory-upkeep', 'relationships', 'ideas'].includes(job)) assert.ok(sources >= 0)
  if (sources >= 0) assert.ok(context < sources, `${job}: context must precede source collection instructions`)
 }
})

test('goal and setup items name the wake condition when waiting on outside work', () => {
  const guide = read('GOAL-CAPTURE.md')
  assert.match(guide, /--status waiting --note '<what will wake it>'/)
  assert.match(guide, /owner questions in Needs you/)
  assert.match(guide, /workers are doing in In progress/)
  assert.match(guide, /call the same approval tool to restore the buttons/)
  assert.match(read('jobs/inbox-delivery.md'), /restores unanswered cards moved to In progress/)
})

test('supplemental prompts keep ad hoc checks read-only and snoozes subject to delivery rules', () => {
  assert.match(read('jobs/goal-checkin.md'), /ad_hoc: true.*cadence: false.*skip all action dispatches/)
  assert.match(read('jobs/inbox-delivery.md'), /one-time snooze wake.*Never force a delivery/)
})
