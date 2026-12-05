// PR #5 review round 3 regressions. Each test fails on d6a259f.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, mcpArgv, plan } from '../lib/enroll.mjs'
import { writeInHome } from '../lib/files.mjs'
import { HOST, fsOps, resolveNode } from '../lib/platform.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, SYMLINK_SKIP, fakeOrca, fakeWorld, orcaSplit, withApproval } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const T = new Date('2026-11-30T03:00:00').getTime()

function copilotWorld() {
  const w = fakeWorld({ bot: 'ResearchBot' })
  writeFileSync(path.join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'ResearchBot', agent: 'copilot' }))
  return w
}

const report = (w, iso) =>
  Object.fromEntries(allTools({ bot: w.bot, home: w.home, env: w.env, clock: () => new Date(iso) }).map((x) => [x.name, x.handler])).run_report({ job: 'dream', status: 'ok', no_change: true, summary: 'Done.' })

// P1: the destination is re-checked before every Windows rename retry. A
// parent folder swapped for a link to outside the home during the backoff
// fails the write; nothing lands outside. On d6a259f the retry renamed
// through the link.
test('P1: a folder swapped during a Windows rename backoff fails the write', { skip: SYMLINK_SKIP }, () => {
  const w = fakeWorld()
  mkdirSync(path.join(w.home, 'goals'))
  const outside = mkdtempSync(path.join(tmpdir(), 'orca-goals-test-outside-'))
  const saved = { platform: HOST.platform, sleep: HOST.sleep, rename: fsOps.rename }
  let attempts = 0
  HOST.platform = 'win32'
  // During the first backoff, move goals/ out of the home and put a link to
  // it in its place: the temp file stays reachable by the same path.
  HOST.sleep = () => {
    if (existsSync(path.join(outside, 'goals'))) return
    renameSync(path.join(w.home, 'goals'), path.join(outside, 'goals'))
    symlinkSync(path.join(outside, 'goals'), path.join(w.home, 'goals'))
  }
  fsOps.rename = (a, b) => {
    if (++attempts === 1) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' })
    return saved.rename(a, b)
  }
  try {
    assert.throws(() => writeInHome(w.home, 'goals/x.md', 'secret', w.env), /symlink|folder changed|not a folder/)
  } finally {
    HOST.platform = saved.platform
    HOST.sleep = saved.sleep
    fsOps.rename = saved.rename
  }
  assert.equal(attempts, 1, 'no rename after the swap')
  assert.equal(existsSync(path.join(outside, 'goals', 'x.md')), false)
})

// P2: a check-in created from chat records the launch it pinned, so dropping
// the effort later clears it. On d6a259f nothing was recorded.
test('P2: a check-in created from chat records its launch; dropping the effort later clears it', async () => {
  const w = copilotWorld()
  const chatId = '11111111-2222-4333-8444-555555555555'
  const orca = fakeOrca({ chats: [{ id: chatId, title: 'Home', lastActivityAt: 1 }], tools: { agent: 'copilot', own: [] } })
  const enroll = async (agentModels) => {
    const p = await plan({ bot: 'ResearchBot', orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { agentModels } })
    await apply(p, { orca, pluginRoot })
    return p
  }
  await enroll('copilot=gpt-6.1-sol:high')
  const t = Object.fromEntries(allTools({ bot: 'ResearchBot', home: w.home, env: { ...w.env, ORCA_AGENT_SESSION_ID: chatId }, clock: () => new Date('2026-11-30T10:00:00'), session: {}, orca }).map((x) => [x.name, x.handler]))
  t.goal_search({ query: 'rust' })
  await withApproval(() => t.goal_create({ title: 'Learn Rust', kind: 'learning', outcome: 'Ship one tool.', item: 7 }), orca, 7)
  await withApproval(() => t.goal_checkin_schedule({ slug: 'learn-rust', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }), orca, 7, '2026-11-30T10:06:00')
  const job = orca.state.automations.find((a) => a.name === 'orca-goals: goal-checkin learn-rust')
  assert.deepEqual([job.model, job.effort], ['gpt-6.1-sol', 'high'])
  assert.deepEqual(readState(w.home).jobSettings['goal-checkin'], { agent: 'copilot', model: 'gpt-6.1-sol', effort: 'high' })
  const p = await enroll('copilot=gpt-6.1-sol')
  const steps = p.steps.filter((s) => s.id === job.id).map((s) => s.args.slice(3))
  assert.deepEqual(steps, [['--agent', 'bot'], ['--model', 'gpt-6.1-sol']])
  assert.equal(orca.state.automations.find((a) => a.id === job.id).effort, null)
  assert.deepEqual((await plan({ bot: 'ResearchBot', orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { agentModels: 'copilot=gpt-6.1-sol' } })).steps.filter((s) => s.args), [])
})

// P2: chats with the same last activity that together pass the digest cap
// are read over successive runs. On d6a259f the cut fell at the same chat
// every night and the last chat was never read.
test('P2: tied chats past the digest cap are all read, one run after another', async () => {
  const w = copilotWorld()
  const id = (n) => `eeeeeeee-0000-4000-8000-00000000000${n}`
  const orca = fakeOrca({ chats: [1, 2, 3].map((n) => ({ id: id(n), title: `Chat ${n}`, lastActivityAt: T })) })
  const big = (tag) => ({ entries: Array.from({ length: 120 }, (_, i) => ({ kind: 'message', role: 'user', text: `${tag} ${i} ${'z'.repeat(1990)}` })) })
  orca.state.reads[id(1)] = { entries: [{ kind: 'message', role: 'user', text: 'Text of chat one.' }] }
  orca.state.reads[id(2)] = big('two')
  orca.state.reads[id(3)] = { entries: [{ kind: 'message', role: 'user', text: 'Text of chat three.' }] }
  const night = async (n) => {
    const r = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(T + n * 86400000), env: w.env })
    if (r.run) report(w, new Date(T + n * 86400000 + 1800000).toISOString())
    return r
  }
  const r1 = await night(1)
  const d1 = readFileSync(r1.digest.path, 'utf8')
  assert.match(d1, /Text of chat one\./)
  assert.doesNotMatch(d1, /Text of chat three\./)
  assert.deepEqual(r1.pendingRead, { at: T, ids: [id(1)] })
  const r2 = await night(2)
  const d2 = readFileSync(r2.digest.path, 'utf8')
  assert.doesNotMatch(d2, /Text of chat one\./)
  assert.match(d2, /two 0 /)
  assert.deepEqual(r2.pendingRead, { at: T, ids: [id(1), id(2)] })
  const r3 = await night(3)
  const d3 = readFileSync(r3.digest.path, 'utf8')
  assert.match(d3, /Text of chat three\./)
  assert.doesNotMatch(d3, /Text of chat one\.|two 0 /)
  assert.equal(r3.pending, T)
  assert.equal(readState(w.home, w.env).watermarks.dream, T)
  assert.equal((await night(4)).run, false)
})

// P2: a Node path override must be an executable file. On d6a259f a folder
// passed.
test('P2: a Node path override that is a folder or not executable is refused', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-goals-test-node-'))
  const plain = path.join(dir, 'node')
  writeFileSync(plain, '#!/bin/sh\n')
  chmodSync(plain, 0o644)
  assert.throws(() => resolveNode({ explicit: dir, platform: process.platform }), /node executable file/)
  if (process.platform !== 'win32') assert.throws(() => resolveNode({ explicit: plain }), /node executable file/)
  chmodSync(plain, 0o755)
  if (process.platform !== 'win32') assert.equal(resolveNode({ explicit: plain }), plain)
  assert.equal(resolveNode({ explicit: process.execPath }), process.execPath)
  // Windows: a folder or a non-.exe file is refused (injected checks).
  assert.throws(() => resolveNode({ explicit: 'C:\\Program Files\\nodejs', platform: 'win32', exists: () => true }), /node executable file/)
})

// P2: the fake CLI lists an MCP command as Orca does (arguments joined by
// spaces, unquoted), and paths with spaces reconcile once.
test('P2: an MCP command with spaces in its paths is registered once and then left alone', async () => {
  assert.deepEqual(orcaSplit(`"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\o\\a b\\mcp.mjs" --bot ResearchBot`, 'win32'), ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\o\\a b\\mcp.mjs', '--bot', 'ResearchBot'])
  assert.deepEqual(orcaSplit(`'/opt/my node/bin/node' '/x/it'\\''s/mcp.mjs' --bot AlphaBot`, 'darwin'), ['/opt/my node/bin/node', "/x/it's/mcp.mjs", '--bot', 'AlphaBot'])
  const w = fakeWorld()
  const orca = fakeOrca()
  const node = '/opt/my node/bin/node'
  const p = await plan({ bot: w.bot, orca, pluginRoot, nodePath: node })
  await apply(p, { orca, pluginRoot })
  assert.deepEqual(orca.state.tools.own.map((t) => t.detail), [mcpArgv(node, w.home, w.bot).join(' ')])
  const again = await plan({ bot: w.bot, orca, pluginRoot, nodePath: node })
  assert.deepEqual(again.steps.filter((s) => /mcp/.test(s.kind)), [])
})
