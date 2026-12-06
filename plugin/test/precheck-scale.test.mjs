import { reportConsumed } from './coverage-helpers.mjs'
// 0.4.1: a Codex or Copilot bot with hundreds of chats (ResearchBot on Windows host had
// 604, most of them automation runs, each `orca agent read` ~1.5 s). The
// precheck must stay well inside Orca's 60 s limit: a capped first-run
// lookback, automation run chats left out, a read budget, a few reads at a
// time, and a one-time backfill run by hand.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { automationOf, collectFromOrca, humanInRun } from '../lib/digest.mjs'
import { parseSince, runPrecheck } from '../lib/precheck.mjs'
import { readState, readVersioned } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, OTHER_ID, fakeOrca, fakeSession, fakeWorld } from './helpers.mjs'

const NOW = new Date('2026-11-30T04:00:00')
const DAY = 86400000
const HOUR = 3600000
const POLL_PROMPT = 'Check the open PRs for landing. Poll every few minutes and merge when the gate passes.'
const pollAutomation = { id: 'auto-poll', name: 'ResearchBot PR landing polling', prompt: POLL_PROMPT, bot: { botId: BOT_ID } }

const id = (n) => `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`

function copilotWorld() {
  const w = fakeWorld({ bot: 'ResearchBot' })
  writeFileSync(path.join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'ResearchBot', agent: 'copilot' }))
  return w
}

const report = reportConsumed

// A fake Orca whose reads take `delay` ms, counting reads and the most in flight.
function slowOrca(opts, delay) {
  const orca = fakeOrca(opts)
  const plain = orca.agentRead
  orca.inFlight = 0
  orca.maxInFlight = 0
  orca.reads = []
  orca.agentRead = async (chat, limit) => {
    orca.inFlight++
    orca.maxInFlight = Math.max(orca.maxInFlight, orca.inFlight)
    orca.reads.push(chat)
    try {
      await new Promise((r) => setTimeout(r, delay))
      return await plain(chat, limit)
    } finally {
      orca.inFlight--
    }
  }
  return orca
}

const say = (text) => ({ entries: [{ kind: 'message', role: 'user', text }] })

// n human chats, oldest first, ending an hour before NOW.
function humanChats(orca, n, { from = 1, step = 60000 } = {}) {
  const chats = []
  for (let i = 0; i < n; i++) {
    const c = { id: id(from + i), title: `Chat ${from + i}`, lastActivityAt: NOW.getTime() - HOUR - (n - 1 - i) * step, lastAsked: 'hello' }
    chats.push(c)
    orca.state.reads[c.id] = say(`Text of chat ${from + i}.`)
  }
  return chats
}

test('600 slow chats: the precheck stops at its read budget, keeps what it read, and holds the watermark below the rest', async () => {
  const w = copilotWorld()
  const env = { ...w.env, ORCA_GOALS_READ_BUDGET_MS: '300' }
  const orca = fakeOrca(); let elapsed=0
  const original=orca.agentRead;orca.inFlight=0;orca.maxInFlight=0;orca.reads=[]
  orca.agentRead=async(chat,limit)=>{
    orca.inFlight++;orca.maxInFlight=Math.max(orca.maxInFlight,orca.inFlight);orca.reads.push(chat)
    try{return await original(chat,limit)}finally{orca.inFlight--;elapsed+=10}
  }
  const clock=()=>elapsed
  orca.state.chats = humanChats(orca, 600)
  const r = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: NOW, env, clock })
  assert.ok(elapsed>=300 && elapsed<=330,'the logical read budget bounds completed reads')
  assert.equal(r.run, true)
  assert.equal(orca.maxInFlight, 4)
  const read = r.sessions.read
  assert.ok(read > 10 && read < 600, `read ${read}`)
  assert.equal(r.sessions.deferred, 600 - read)
  const text = readFileSync(r.digest.path, 'utf8')
  assert.match(text, new RegExp(`${600 - read} chat\\(s\\) were left for the next run \\(time budget\\)`))
  // Fresh and backlog reads share the budget; collection holds below unread chats.
  assert.match(text, /Text of chat 1\./)
  assert.match(text, /Text of chat 600\./)
  const cached = new Set(Object.values(readState(w.home, env).coverage.sources).map(s => s.chat))
  const firstLeft = Math.min(...orca.state.chats.filter(c => !cached.has(c.id)).map(c => c.lastActivityAt))
  assert.equal(r.pending, firstLeft - 1)
  report(w, '2026-11-30T04:30:00')
  assert.equal(readState(w.home, w.env).watermarks.dream, firstLeft - 1)
  // The next run starts where this one stopped.
  orca.reads.length = 0
  const r2 = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(NOW.getTime() + HOUR), env, clock })
  assert.equal(r2.run, true)
  assert.ok(!orca.reads.some(id => cached.has(id)), 'available snapshots must not be fetched again while other chats wait')
  assert.ok(orca.reads.includes(orca.state.chats.find(c => !cached.has(c.id)).id))
  assert.ok(r2.pending > r.pending)
})

test('reads run at most four at a time, and ORCA_GOALS_READ_CONCURRENCY changes it', async () => {
  for (const [value, want] of [[undefined, 4], ['2', 2]]) {
    const w = copilotWorld()
    const env = { ...w.env, ...(value ? { ORCA_GOALS_READ_CONCURRENCY: value } : {}) }
    const orca = slowOrca({}, 5)
    orca.state.chats = humanChats(orca, 20)
    const r = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: NOW, env })
    assert.equal(r.sessions.read, 20)
    assert.equal(orca.maxInFlight, want)
  }
})

test('a read still running at the deadline is not waited for: it is deferred', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = slowOrca({}, 5000)
  const chats = humanChats(orca, 3)
  const pending = collectFromOrca(orca, 'ResearchBot', 0, { chats, deadline: 100, clock: () => 0 })
  t.mock.timers.tick(100)
  const s = await pending
  assert.equal(s.deferred, 3)
  assert.equal(s.readCount, 0)
  assert.equal(s.unreadFrom, chats[0].lastActivityAt)
})

test('budget spent before any chat was read: skip, the watermark stays', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const w = copilotWorld()
  const env = { ...w.env, ORCA_GOALS_READ_BUDGET_MS: '50' }
  const orca = slowOrca({}, 2000)
  orca.state.chats = humanChats(orca, 10)
  const pending = runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: NOW, env, clock: () => 0 })
  // Let asynchronous inventory calls reach the read race before firing its timer.
  for (let i = 0; i < 100; i++) await Promise.resolve()
  t.mock.timers.tick(50)
  const r = await pending
  assert.equal(r.run, false)
  assert.match(r.reason, /read budget spent, 10 chat\(s\) unread/)
  assert.equal(r.precheck.status, 'unread_backlog')
  assert.equal(r.sessions.deferred, 10)
  assert.equal(r.sessions.read, 0)
  assert.equal(readState(w.home, w.env).pendingActivity.dream, undefined)
})

test('automation run chats are not read unless someone spoke in them; orca-goals runs never', async () => {
  const w = copilotWorld()
  const orca = slowOrca({ automations: [pollAutomation, { id: 'other', name: 'Other bot job', prompt: 'x', bot: { botId: OTHER_ID } }] }, 1)
  const at = NOW.getTime() - HOUR
  const chats = []
  for (let n = 1; n <= 600; n++) chats.push({ id: id(n), title: `ResearchBot PR landing polling run ${n}`, lastActivityAt: at - n * 1000, lastAsked: POLL_PROMPT.slice(0, 80) })
  // the owner typed into one run chat.
  chats[5].lastAsked = 'Why did this one fail?'
  chats.push({ id: id(700), title: 'orca-goals: dream run 3', lastActivityAt: at, lastAsked: 'Write a nightly dream' })
  chats.push({ id: id(701), title: 'Home', lastActivityAt: at, lastAsked: 'Morning' })
  // Another bot's automation of the same shape does not count for ResearchBot.
  chats.push({ id: id(702), title: 'Other bot job run 1', lastActivityAt: at, lastAsked: 'x' })
  for (const c of chats) orca.state.reads[c.id] = say(`Text of ${c.title}.`)
  orca.state.chats = chats
  const r = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: NOW, env: w.env })
  assert.equal(r.run, true)
  assert.deepEqual(orca.reads.sort(), [id(6), id(701), id(702)].sort())
  assert.equal(r.sessions.automationRuns, 599)
  const text = readFileSync(r.digest.path, 'utf8')
  assert.match(text, /599 automation run chat\(s\) left out/)
  assert.match(text, /Text of ResearchBot PR landing polling run 6\./)
  assert.doesNotMatch(text, /orca-goals: dream run/)
  // Left-out run chats hold nothing back: the watermark may pass them.
  assert.equal(r.pending, at)
})

test('automationOf matches "<name> run <n>" only; humanInRun compares lastAsked with the prompt', () => {
  const autos = [pollAutomation, { name: 'Weird (name) +1', prompt: 'p' }]
  assert.equal(automationOf('ResearchBot PR landing polling run 12', autos), pollAutomation)
  assert.equal(automationOf('Weird (name) +1 run 2', autos).name, 'Weird (name) +1')
  assert.equal(automationOf('ResearchBot PR landing polling run', autos), null)
  assert.equal(automationOf('Re: ResearchBot PR landing polling run 3 failed', autos), null)
  assert.equal(automationOf('Home', autos), null)
  assert.equal(humanInRun({ lastAsked: POLL_PROMPT }, pollAutomation), false)
  assert.equal(humanInRun({ lastAsked: POLL_PROMPT.slice(0, 40) + '…' }, pollAutomation), false)
  assert.equal(humanInRun({ lastAsked: `  ${POLL_PROMPT.replace(/ /g, '\n')}` }, pollAutomation), false)
  assert.equal(humanInRun({ lastAsked: null }, pollAutomation), false)
  assert.equal(humanInRun({ lastAsked: 'Stop polling PR 12.' }, pollAutomation), true)
})

test('first run (watermark 0): Dream and Study look back 48 h, Skill review 7 days', async () => {
  const ages = [1 * HOUR, 47 * HOUR, 49 * HOUR, 6 * DAY, 8 * DAY]
  const counts = {}
  for (const job of ['dream', 'study', 'skill-review']) {
    const w = copilotWorld()
    mkdirSync(path.join(w.home, 'goals/context-fixture'), { recursive: true })
    writeFileSync(path.join(w.home, 'goals/context-fixture/GOAL.md'), '---\ntitle: Legacy project\nkind: project\n---\nRead relevant input.\n')
    const orca = slowOrca({}, 1)
    orca.state.chats = ages.map((a, i) => ({ id: id(i + 1), title: `Chat ${i + 1}`, lastActivityAt: NOW.getTime() - a }))
    for (const c of orca.state.chats) orca.state.reads[c.id] = say(c.title)
    const r = await runPrecheck({ bot: 'ResearchBot', job, home: w.home, orca, now: NOW, env: w.env })
    assert.equal(r.run, true)
    counts[job] = orca.reads.length
  }
  assert.deepEqual(counts, { dream: 2, study: 2, 'skill-review': 4 })
})

test('a watermark older than the cap is capped too; a recent one is not', async () => {
  const w = copilotWorld()
  const orca = slowOrca({}, 1)
  orca.state.chats = [5 * DAY, 3 * DAY, 30 * HOUR, 2 * HOUR].map((a, i) => ({ id: id(i + 1), title: `Chat ${i + 1}`, lastActivityAt: NOW.getTime() - a }))
  for (const c of orca.state.chats) orca.state.reads[c.id] = say(c.title)
  const { updateState } = await import('../lib/state.mjs')
  updateState(w.home, (s) => ({ ...s, watermarks: { dream: NOW.getTime() - 10 * DAY } }), w.env)
  await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: NOW, env: w.env })
  assert.equal(orca.reads.length, 2)
  orca.reads.length = 0
  updateState(w.home, (s) => ({ ...s, watermarks: { dream: NOW.getTime() - 40 * HOUR } }), w.env)
  const r = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: NOW, env: w.env })
  assert.equal(orca.reads.length, 0, 'unchanged available snapshots are already archived')
  const text = readFileSync(r.digest.path, 'utf8')
  assert.match(text, /Chat 3/)
  assert.match(text, /Chat 4/)
  assert.doesNotMatch(text, /Chat 1|Chat 2/)
})

test('a Claude bot keeps its transcript lookback: a first Dream reads a 5-day-old message', async () => {
  const w = fakeWorld()
  const s = fakeSession(w, { title: 'Old talk' })
  s.add({ type: 'user', timestamp: new Date(NOW.getTime() - 5 * DAY).toISOString(), message: { content: 'Said five days ago.' } })
  const orca = fakeOrca({ chats: [{ id: 'c1', title: 'Old talk', lastActivityAt: NOW.getTime() - 5 * DAY }] })
  const r = await runPrecheck({ bot: w.bot, job: 'dream', home: w.home, orca, now: NOW, env: w.env })
  assert.equal(r.run, true)
  assert.match(readFileSync(r.digest.path, 'utf8'), /Said five days ago\./)
})

test('backfill reads every human chat in its window with no budget; the precheck right after reads nothing and reuses its digest', async () => {
  const w = copilotWorld()
  // A budget so small a normal precheck would read almost nothing.
  const env = { ...w.env, ORCA_GOALS_READ_BUDGET_MS: '30' }
  const orca = slowOrca({ automations: [pollAutomation] }, 2)
  const chats = humanChats(orca, 100, { step: 4 * HOUR })
  for (let n = 1; n <= 500; n++) {
    const c = { id: id(1000 + n), title: `ResearchBot PR landing polling run ${n}`, lastActivityAt: NOW.getTime() - n * 60000, lastAsked: POLL_PROMPT }
    chats.push(c)
    orca.state.reads[c.id] = say('poll output')
  }
  orca.state.chats = chats
  const progress = []
  const window = NOW.getTime() - 30 * DAY
  const b = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: NOW, env, backfill: { sinceMs: window }, onProgress: (d, t) => progress.push([d, t]) })
  assert.equal(b.run, true)
  assert.equal(b.reason, 'backfill')
  // 100 chats 4 h apart span 16.5 days: all inside 30 days.
  assert.equal(b.sessions.read, 100)
  assert.equal(b.sessions.deferred, 0)
  assert.equal(b.sessions.automationRuns, 500)
  assert.deepEqual(progress.at(-1), [100, 100])
  assert.equal(progress.length, 100)
  const digest = readFileSync(b.digest.path, 'utf8')
  assert.match(digest, /Text of chat 1\./)
  assert.match(digest, /Text of chat 100\./)
  const activity = NOW.getTime() - 60000
  assert.equal(b.pending, activity)
  assert.equal(readState(w.home, w.env).pendingActivity.dream, activity)

  // The job's own precheck right after (Orca runs it before the Dream): no
  // chat to read, the backfill digest is the digest.
  orca.reads.length = 0
  const before = readVersioned(w.home, w.env).version
  const sources = Object.keys(readState(w.home, w.env).coverage.sources).sort()
  const r = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(NOW.getTime() + 60000), env })
  assert.ok(readVersioned(w.home, w.env).version - before <= 12, 'bounded precheck checkpoints, independent of chat count')
  assert.deepEqual(Object.keys(readState(w.home, w.env).coverage.sources).sort(), sources)
  assert.equal(r.run, true)
  assert.equal(r.reason, 'after backfill')
  assert.equal(orca.reads.length, 0)
  assert.equal(r.pending, activity)
  const again = readFileSync(r.digest.path, 'utf8')
  assert.match(again, /Text of chat 1\./)
  assert.match(again, /Text of chat 100\./)
  // A retried precheck does not stack the text twice.
  const r2 = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(NOW.getTime() + 120000), env })
  assert.equal((readFileSync(r2.digest.path, 'utf8').match(/Text of chat 100\./g) || []).length, 1)

  // The Dream reports success: the watermark moves exactly as after a normal run.
  report(w, '2026-11-30T04:30:00')
  assert.equal(readState(w.home, w.env).watermarks.dream, activity)
  // A new human chat: only it is read, and the backfill text is gone.
  const fresh = { id: id(5000), title: 'New chat', lastActivityAt: NOW.getTime() + HOUR, lastAsked: 'hi' }
  orca.state.chats.push(fresh)
  orca.state.reads[fresh.id] = say('Brand new text.')
  orca.reads.length = 0
  const n = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(NOW.getTime() + 2 * HOUR), env: w.env })
  assert.equal(n.reason, 'new activity')
  assert.deepEqual(orca.reads, [fresh.id])
  const t = readFileSync(n.digest.path, 'utf8')
  assert.match(t, /Brand new text\./)
  assert.doesNotMatch(t, /Text of chat 1\./)
})

test('a chat that arrives between the backfill and its run is added after the backfill text', async () => {
  const w = copilotWorld()
    mkdirSync(path.join(w.home, 'goals/context-fixture'), { recursive: true })
    writeFileSync(path.join(w.home, 'goals/context-fixture/GOAL.md'), '---\ntitle: Legacy project\nkind: project\n---\nRead relevant input.\n')
  const orca = slowOrca({}, 1)
  orca.state.chats = humanChats(orca, 3)
  await runPrecheck({ bot: 'ResearchBot', job: 'study', home: w.home, orca, now: NOW, env: w.env, backfill: { sinceMs: NOW.getTime() - 30 * DAY } })
  const late = { id: id(99), title: 'Late chat', lastActivityAt: NOW.getTime() + 60000, lastAsked: 'hi' }
  orca.state.chats.push(late)
  orca.state.reads[late.id] = say('Arrived after the backfill.')
  orca.reads.length = 0
  const r = await runPrecheck({ bot: 'ResearchBot', job: 'study', home: w.home, orca, now: new Date(NOW.getTime() + 120000), env: w.env })
  assert.deepEqual(orca.reads, [late.id])
  const text = readFileSync(r.digest.path, 'utf8')
  assert.match(text, /Text of chat 3\./)
  assert.match(text, /Arrived after the backfill\./)
  assert.ok(text.indexOf('Arrived after the backfill.') < text.indexOf('Text of chat 3.'))
  assert.equal((text.match(/Text of chat 3\./g) || []).length, 1)
  assert.equal(r.pending, late.lastActivityAt)
  assert.match(r.digest.path, /-study\.md$/)
})

test('backfill is refused for a Claude bot', async () => {
  const w = fakeWorld()
  const orca = fakeOrca({ chats: [{ id: 'c1', title: 'Home', lastActivityAt: NOW.getTime() }] })
  await assert.rejects(runPrecheck({ bot: w.bot, job: 'dream', home: w.home, orca, now: NOW, env: w.env, backfill: { sinceMs: 0 } }), /backfill is for bots read through Orca/)
})

test('parseSince takes days, hours or an ISO date', () => {
  const now = Date.parse('2026-11-30T00:00:00Z')
  assert.equal(parseSince('30d', now), now - 30 * DAY)
  assert.equal(parseSince('48h', now), now - 48 * HOUR)
  assert.equal(parseSince('2026-11-01', now), Date.parse('2026-11-01'))
  assert.throws(() => parseSince('soon', now), /bad --since/)
  assert.throws(() => parseSince('2027-01-01', now), /bad --since/)
})

// End to end through bin/precheck.mjs and a fake `orca` executable whose
// `agent read` is slow: the normal precheck ends on its budget with exit 0,
// --backfill reads everything with progress, and the precheck after it reads
// nothing.
test('bin/precheck.mjs: budgeted run, --backfill with progress, then a fast precheck', { timeout: 120000, skip: process.platform === 'win32' ? 'POSIX fake orca' : false }, async () => {
  const { spawn } = await import('node:child_process')
  const { chmodSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { fileURLToPath } = await import('node:url')
  const w = copilotWorld()
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-goals-fake-orca-'))
  const readsLog = path.join(dir, 'reads.log')
  const now = Date.now()
  const chats = Array.from({ length: 60 }, (_, i) => ({ id: id(i + 1), title: `Chat ${i + 1}`, lastActivityAt: now - HOUR - (59 - i) * 60000, lastAsked: 'hi' }))
  for (let n = 1; n <= 40; n++) chats.push({ id: id(500 + n), title: `ResearchBot PR landing polling run ${n}`, lastActivityAt: now - n * 1000, lastAsked: POLL_PROMPT })
  writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(chats))
  const fake = path.join(dir, 'orca')
  writeFileSync(
    fake,
    `#!${process.execPath}
const fs = require('fs'); const a = process.argv.slice(2); const dir = ${JSON.stringify(dir)}
const out = (result) => process.stdout.write(JSON.stringify({ ok: true, result }))
if (a[0] === 'automations' && a[1] === 'list') out({ automations: [${JSON.stringify(pollAutomation)}] })
else if (a[0] === 'bot' && a[1] === 'chats') out({ chats: JSON.parse(fs.readFileSync(dir + '/chats.json', 'utf8')) })
else if (a[0] === 'agent' && a[1] === 'read') { fs.appendFileSync(process.env.TEST_READ_LOG || dir + '/reads.log', a[2] + '\\n'); setTimeout(() => out({ entries: [{ kind: 'message', role: 'user', text: 'Text of ' + a[2] }] }), 500) }
else process.stdout.write(JSON.stringify({ ok: false, error: { code: 'unknown', message: a.join(' ') } }))
`,
  )
  chmodSync(fake, 0o755)
  // Scheduled prechecks use plain Node, without the panel test runner's transpiler.
  const bin = fileURLToPath(new URL('../bin/precheck.mjs', import.meta.url))
  const run = (args, extra = {}) =>
    new Promise((resolve) => {
      const t0 = Date.now()
      const p = spawn(process.execPath, [bin, '--bot', 'ResearchBot', '--job', 'dream', ...args], { env: { ...process.env, ...w.env, NODE_OPTIONS: '', ORCA_GOALS_ORCA_BIN: fake, ...extra } })
      let stdout = ''
      let stderr = ''
      p.stdout.on('data', (d) => (stdout += d))
      p.stderr.on('data', (d) => (stderr += d))
      p.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }))
    })
  const reads = (file = readsLog) => {
    try {
      return readFileSync(file, 'utf8').split('\n').filter(Boolean).length
    } catch {
      return 0
    }
  }
  // 60 reads at 500 ms, 4 at a time, need at least 7.5 s.
  // Separate logs keep late children from the budgeted run out of backfill counts.
  const firstLog = path.join(dir, 'budgeted-reads.log')
  const a = await run([], { ORCA_GOALS_READ_BUDGET_MS: '4000', TEST_READ_LOG: firstLog })
  assert.equal(a.code, 0, a.stderr)
  assert.ok(a.ms < 15000, `budgeted process took ${a.ms} ms`)
  const first = reads(firstLog)
  assert.ok(first > 0 && first < 60, `read ${first}`)
  // Reads still in flight at the budget finish on their own after the exit.
  await new Promise((r) => setTimeout(r, 400))
  writeFileSync(readsLog, '')
  const b = await run(['--backfill', '--since', '30d'], { ORCA_GOALS_READ_BUDGET_MS: '1000' })
  assert.equal(b.code, 0, b.stderr)
  assert.equal(reads(), 60)
  assert.match(b.stderr, /read 10\/60 chats/)
  assert.match(b.stderr, /read 60\/60 chats/)
  const summary = JSON.parse(b.stdout)
  assert.equal(summary.reason, 'backfill')
  assert.deepEqual(summary.chats, { read: 60, skipped: 0, deferred: 0, automationRuns: 40, cacheHits: 0 })
  writeFileSync(readsLog, '')
  const c = await run([])
  assert.equal(c.code, 0, c.stderr)
  assert.ok(c.ms < 15000, `cached precheck took ${c.ms} ms`)
  assert.equal(reads(), 0)
  assert.match(readFileSync(path.join(w.home, 'mind/logs/precheck.log'), 'utf8'), /dream run: after backfill/)
})
