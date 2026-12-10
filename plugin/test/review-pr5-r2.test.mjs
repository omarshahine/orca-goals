import { reportConsumed, selectedChunks } from './coverage-helpers.mjs'
// PR #5 review round 2 regressions. Each test fails on b03d078.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, plan } from '../lib/enroll.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { checkinLaunch } from '../lib/tools/goals.mjs'
import { BOT_ID, fakeOrca, fakeSession, fakeWorld, symlinkSkipReason } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const DAY = new Date('2026-11-30T04:00:00').getTime()
const HOUR = 3600000

function copilotWorld() {
  const w = fakeWorld({ bot: 'ResearchBot' })
  writeFileSync(path.join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'ResearchBot', agent: 'copilot' }))
  return w
}

const report = reportConsumed

// About 240 KB of chat text: more than the digest's 200 KiB cap on its own.
const big = (role) => Array.from({ length: 120 }, (_, i) => ({ kind: 'message', role, text: `${i} ${'x'.repeat(1990)}` }))

// P1: text the size cap leaves out keeps the watermark below it.
test('P1: oversized Orca backlog drains without starving newer text or losing messages', async () => {
  const w = copilotWorld()
  const older = 'cccccccc-0000-4000-8000-000000000001'
  const newer = 'cccccccc-0000-4000-8000-000000000002'
  const messages = Array.from({ length: 120 }, (_, i) => `${i} ${'x'.repeat(1990)}`)
  const orca = fakeOrca({ chats: [{ id: older, title: 'Long chat', lastActivityAt: DAY - 2 * HOUR }, { id: newer, title: 'New chat', lastActivityAt: DAY - HOUR }] })
  orca.state.reads[older] = { entries: messages.map(text => ({ kind: 'message', role: 'user', text })) }
  orca.state.reads[newer] = { entries: [{ kind: 'message', role: 'user', text: 'The newer chat text.' }] }
  const observed = []
  const ids = new Set()
  let quiet = false
  for (let night = 0; night < 16; night++) {
    const r = await runPrecheck({ ...w, orca, job: 'dream', now: new Date(DAY + night * 86400000) })
    if (!r.run) { quiet = true; break }
    const text = readFileSync(r.digest.path, 'utf8')
    if (night === 0) { assert.match(text, /The newer chat text\./); assert.ok(r.digest.backlog.characters > 0) }
    for (const chunk of selectedChunks(w)) {
      assert.ok(!ids.has(chunk.id), 'a consumed chunk must not be repeated')
      ids.add(chunk.id)
      if (chunk.chat === older) observed.push(chunk.text)
    }
    report(w, new Date(DAY + night * 86400000 + HOUR).toISOString())
  }
  assert.equal(quiet, true)
  assert.deepEqual(new Set(observed), new Set(messages))
  assert.equal(ids.size, 121)
})

test('P1: Claude backlog retains every message while newer text has a fresh slice', async () => {
  const w = fakeWorld()
  const long = fakeSession(w, { title: 'Long chat' })
  const short = fakeSession(w, { title: 'Short chat' })
  const t0 = DAY - 3 * HOUR
  const messages = Array.from({ length: 120 }, (_, i) => `${i} ${'y'.repeat(1990)}`)
  for (let i = 0; i < messages.length; i++) long.add({ type: 'user', timestamp: new Date(t0 + i * 1000).toISOString(), message: { content: messages[i] } })
  short.add({ type: 'user', timestamp: new Date(DAY - HOUR).toISOString(), message: { content: 'The later message.' } })
  const orca = fakeOrca({ chats: [{ id: 'c1', title: 'Long chat', lastActivityAt: t0 + 119000 }, { id: 'c2', title: 'Short chat', lastActivityAt: DAY - HOUR }] })
  const observed = []
  for (let night = 0; night < 16; night++) {
    const r = await runPrecheck({ ...w, orca, job: 'dream', now: new Date(DAY + night * 86400000) })
    if (!r.run) break
    if (night === 0) assert.match(readFileSync(r.digest.path, 'utf8'), /The later message\./)
    for (const chunk of selectedChunks(w)) if (chunk.text !== 'The later message.') observed.push(chunk.text)
    report(w, new Date(DAY + night * 86400000 + HOUR).toISOString())
  }
  assert.equal(observed.length, messages.length)
  assert.deepEqual(new Set(observed), new Set(messages))
})

// P2: dropping the effort from Other agent models clears it, once.
test('P2: removing an effort from Other agent models clears it and reconcile then stays quiet', async () => {
  const w = copilotWorld()
  const orca = fakeOrca({ tools: { agent: 'copilot', own: [] } })
  const run = async (agentModels) => {
    const p = await plan({ bot: 'ResearchBot', orca, pluginRoot, nodePath: process.execPath, settings: { agentModels } })
    await apply(p, { orca, pluginRoot })
    return p.steps.filter((s) => /automation/.test(s.kind))
  }
  await run('copilot=gpt-6.1-sol:high')
  assert.ok(orca.state.automations.every((a) => a.model === 'gpt-6.1-sol' && a.effort === 'high'))
  const edits = await run('copilot=gpt-6.1-sol')
  assert.equal(edits.length, 14)
  for (let i = 0; i < edits.length; i += 2) {
    assert.deepEqual(edits[i].args.slice(3), ['--agent', 'bot'])
    assert.deepEqual(edits[i + 1].args.slice(3), ['--model', 'gpt-6.1-sol'])
  }
  assert.ok(orca.state.automations.every((a) => a.model === 'gpt-6.1-sol' && !a.effort))
  assert.deepEqual(readState(w.home).jobSettings.dream, { agent: 'copilot', model: 'gpt-6.1-sol', effort: null, requestedSchedule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=0' })
  assert.deepEqual(await run('copilot=gpt-6.1-sol'), [])
  // An effort Orca lists that orca-goals never pinned (the bot's own) is left alone.
  for (const a of orca.state.automations) a.effort = 'low'
  assert.deepEqual(await run('copilot=gpt-6.1-sol'), [])
})

// P2: a Home Chat Orca closed when a new one started is still digested.
test('P2: the digest includes a closed Home Chat (orca bot chats --all)', async () => {
  const w = copilotWorld()
  const closed = 'dddddddd-0000-4000-8000-000000000001'
  const open = 'dddddddd-0000-4000-8000-000000000002'
  const orca = fakeOrca({ chats: [{ id: closed, title: 'Home', lastActivityAt: DAY - 2 * HOUR, closed: true }, { id: open, title: 'Home', lastActivityAt: DAY - HOUR }] })
  orca.state.reads[closed] = { entries: [{ kind: 'message', role: 'user', text: 'Said in the old Home Chat.' }] }
  orca.state.reads[open] = { entries: [{ kind: 'message', role: 'user', text: 'Said in the new one.' }] }
  const r = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(DAY), env: w.env })
  const text = readFileSync(r.digest.path, 'utf8')
  assert.match(text, /Said in the old Home Chat\./)
  assert.match(text, /Said in the new one\./)
  assert.ok(orca.calls.some((c) => c[0] === 'bot' && c[1] === 'chats' && c.includes('--all')))
})

// P2: a check-in launch record left from the bot's previous agent is ignored.
test('P2: a check-in uses the launch recorded for the bot\'s current agent, not a stale one', () => {
  const w = copilotWorld()
  updateState(w.home, (s) => ({ ...s, jobSettings: { dream: { agent: 'copilot', model: 'gpt-6.1-sol', effort: 'high' }, 'goal-checkin': { agent: 'claude', model: 'sonnet', effort: 'medium' } } }), w.env)
  assert.deepEqual(checkinLaunch(w.home, w.env), { agent: 'copilot', launch: { model: 'gpt-6.1-sol', effort: 'high' } })
  // Nothing recorded for this agent: its defaults (none for Copilot).
  updateState(w.home, (s) => ({ ...s, jobSettings: { 'goal-checkin': { agent: 'claude', model: 'sonnet', effort: 'medium' } } }), w.env)
  assert.deepEqual(checkinLaunch(w.home, w.env), { agent: 'copilot', launch: { model: null, effort: null } })
  // A Claude bot's record from before 0.4.0 (no agent) still counts.
  const c = fakeWorld()
  updateState(c.home, (s) => ({ ...s, jobSettings: { dream: { model: 'opus', effort: 'high' } } }), c.env)
  assert.deepEqual(checkinLaunch(c.home, c.env), { agent: 'claude', launch: { model: 'opus', effort: 'high' } })
})

// P2: without the Windows symlink privilege the symlink tests skip with a reason.
test('P2: symlink tests skip with a clear reason without the Windows symlink privilege', () => {
  const eperm = () => {
    throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' })
  }
  assert.match(symlinkSkipReason({ platform: 'win32', symlink: eperm }), /Developer Mode/)
  assert.throws(() => symlinkSkipReason({ platform: 'darwin', symlink: eperm }), /EPERM/)
  assert.equal(symlinkSkipReason({ platform: 'win32', symlink: () => {} }), false)
})
