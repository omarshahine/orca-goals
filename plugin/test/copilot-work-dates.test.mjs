// Codex and Copilot bots: Orca's chat reads carry no time per message, so
// before this fix every work-ledger entry from their chats was undated and the
// Skill review two-workday rule could never pass. A message first seen between
// two reads on the same local day is now dated to that day.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState } from '../lib/state.mjs'
import { collectWork, observeWork, workEvidence } from '../lib/work.mjs'
import { BOT_ID, fakeOrca, fakeWorld } from './helpers.mjs'

const CHAT = 'cccccccc-0000-4000-8000-000000000001'
const at = value => new Date(value).getTime()
const session = (texts, extra = {}) => ({ id: CHAT, title: 'Build chat', lastActivityAt: 0, messages: texts.map(text => ({ at: null, role: 'assistant', text })), ...extra })

function copilotWorld() {
  const w = fakeWorld({ bot: 'Pilot' })
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'Pilot', agent: 'copilot' }))
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '1.2.0\n')
  return w
}

test('a work message first seen between two same-day reads gets that day; the first read and older messages stay undated', () => {
  const w = copilotWorld()
  observeWork(w.home, [session(['Completed the nightly build.'])], w.env, { readStart: at('2026-12-04T09:00:00'), readEnd: at('2026-12-04T09:00:05') })
  observeWork(w.home, [session(['Completed the nightly build.', 'Fixed and tested the release script.'])], w.env, { readStart: at('2026-12-04T10:00:00'), readEnd: at('2026-12-04T10:00:05') })
  const records = collectWork(w.home, [session(['Completed the nightly build.', 'Fixed and tested the release script.'])], w.env, new Date('2026-12-04T11:00:00'))
  const byText = Object.fromEntries(records.map(r => [r.summary, r]))
  assert.equal(byText['Completed the nightly build.'].date, null)
  assert.equal(byText['Completed the nightly build.'].basis, 'undated-observation')
  assert.equal(byText['Fixed and tested the release script.'].date, '2026-12-04')
  assert.equal(byText['Fixed and tested the release script.'].basis, 'read-window')
  assert.match(readFileSync(join(w.home, 'mind/work.md'), 'utf8'), /Date: 2026-12-04 \(read-window\)/)
})

test('read-window dates satisfy the two-workday rule through work_ids', () => {
  const w = copilotWorld()
  const read = (texts, day, hour) => observeWork(w.home, [session(texts)], w.env, { readStart: at(`${day}T${hour}:00:00`), readEnd: at(`${day}T${hour}:00:05`) })
  read(['Completed the release checklist.'], '2026-12-03', '09')
  read(['Completed the release checklist.', 'Built and verified release 1 of the app.'], '2026-12-03', '10')
  read(['Completed the release checklist.', 'Built and verified release 1 of the app.'], '2026-12-04', '09')
  read(['Completed the release checklist.', 'Built and verified release 1 of the app.', 'Built and verified release 2 of the app.'], '2026-12-04', '10')
  const now = new Date('2026-12-05T10:00:00')
  const all = ['Completed the release checklist.', 'Built and verified release 1 of the app.', 'Built and verified release 2 of the app.']
  const records = collectWork(w.home, [session(all)], w.env, now).filter(r => r.date)
  assert.deepEqual(records.map(r => r.date).sort(), ['2026-12-03', '2026-12-04'])
  const lines = workEvidence(w.home, records.map(r => r.id), w.env, now)
  assert.equal(lines.length, 2)
})

test('a read window that crosses local midnight, a cached read and an older baseline date nothing', () => {
  const w = copilotWorld()
  observeWork(w.home, [session(['Completed task A.'])], w.env, { readStart: at('2026-12-04T23:30:00'), readEnd: at('2026-12-04T23:30:05') })
  observeWork(w.home, [session(['Completed task A.', 'Completed task B.'])], w.env, { readStart: at('2026-12-05T00:30:00'), readEnd: at('2026-12-05T00:30:05') })
  // Cached reads may hold a filtered subset, so they neither date nor rebase.
  observeWork(w.home, [session(['Completed task A.', 'Completed task B.', 'Completed task C.'], { transportCached: true })], w.env, { readStart: at('2026-12-05T01:30:00'), readEnd: at('2026-12-05T01:30:05') })
  assert.equal(readState(w.home, w.env).workSeen[CHAT].at, at('2026-12-05T00:30:00'))
  // A concurrent job's read that started before the stored baseline keeps that baseline.
  observeWork(w.home, [session(['Completed task A.', 'Completed task B.', 'Completed task D.'])], w.env, { readStart: at('2026-12-05T00:10:00'), readEnd: at('2026-12-05T00:40:00') })
  assert.equal(readState(w.home, w.env).workSeen[CHAT].at, at('2026-12-05T00:30:00'))
  const records = collectWork(w.home, [session(['Completed task A.', 'Completed task B.', 'Completed task C.', 'Completed task D.'])], w.env, new Date('2026-12-05T10:00:00'))
  assert.deepEqual(records.map(r => r.date), [null, null, null, null])
})

test('an earlier undated ledger entry is upgraded once a read window dates it', () => {
  const w = copilotWorld()
  observeWork(w.home, [session(['Completed task A.'])], w.env, { readStart: at('2026-12-04T09:00:00'), readEnd: at('2026-12-04T09:00:05') })
  const texts = ['Completed task A.', 'Merged the fix for task B.']
  assert.equal(collectWork(w.home, [session(texts)], w.env, new Date('2026-12-04T09:30:00')).find(r => r.summary.startsWith('Merged')).date, null)
  observeWork(w.home, [session(texts)], w.env, { readStart: at('2026-12-04T10:00:00'), readEnd: at('2026-12-04T10:00:05') })
  assert.equal(collectWork(w.home, [session(texts)], w.env, new Date('2026-12-04T11:00:00')).find(r => r.summary.startsWith('Merged')).date, '2026-12-04')
})

test('hourly upkeep prechecks on a Copilot bot date the work that Skill review later reads', async () => {
  const w = copilotWorld()
  const orca = fakeOrca()
  const chat = { id: CHAT, title: 'Build chat', lastActivityAt: at('2026-12-04T08:30:00'), lastAsked: 'run the build' }
  orca.state.chats = [chat]
  orca.state.reads[CHAT] = { entries: [{ kind: 'message', role: 'user', text: 'run the build' }, { kind: 'message', role: 'assistant', text: 'Completed the first build.' }] }
  let clockNow = at('2026-12-04T09:00:00')
  const clock = () => clockNow
  await runPrecheck({ bot: 'Pilot', job: 'memory-upkeep', home: w.home, orca, now: new Date(clockNow), env: w.env, clock, force: true })
  chat.lastActivityAt = at('2026-12-04T09:40:00')
  orca.state.reads[CHAT].entries.push({ kind: 'message', role: 'user', text: 'again please' }, { kind: 'message', role: 'assistant', text: 'Fixed the flaky step and the second build passed.' })
  clockNow = at('2026-12-04T10:00:00')
  await runPrecheck({ bot: 'Pilot', job: 'memory-upkeep', home: w.home, orca, now: new Date(clockNow), env: w.env, clock, force: true })
  clockNow = at('2026-12-04T11:00:00')
  await runPrecheck({ bot: 'Pilot', job: 'skill-review', home: w.home, orca, now: new Date(clockNow), env: w.env, clock, force: true })
  const work = readFileSync(join(w.home, 'mind/work.md'), 'utf8')
  assert.match(work, /- Date: 2026-12-04 \(read-window\)[\s\S]*?Fixed the flaky step and the second build passed\./)
  assert.match(work, /- Date: unknown \(undated-observation\)[\s\S]*?Completed the first build\./)
})

test('Skill review treats undated work evidence as no proposal, not a reason to stop as blocked', () => {
  const text = readFileSync(new URL('../templates/jobs/skill-review.md', import.meta.url), 'utf8')
  assert.match(text, /Undated work evidence, or no task with two dated workdays, is not a blocker\. Keep reading and receipting every selected chunk, then report `ok` with `no_change`\./)
  assert.match(text, /Report `blocked` only when a tool refuses to continue/)
  assert.ok(text.indexOf('is not a blocker') < text.indexOf('NO_REPLY'))
})
