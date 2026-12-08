// Knowledge PR-A: the per-bot flag, knowledge_status and the M0 authority
// spike (docs/design/knowledge.md). All data here is synthetic.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, plan } from '../lib/enroll.mjs'
import { authoritySummary, decide } from '../lib/knowledge/authority.mjs'
import { knowledgeFlag, knowledgeFlagState, launchFacts, orcaGoalsHost, providerOf, runFacts, sessionFacts } from '../lib/knowledge/host.mjs'
import { createOrca } from '../lib/orca.mjs'
import { flagFromSetting, knowledgeStatus, knowledgeTools } from '../lib/knowledge/index.mjs'
import { LIMITS, PolicyError, validateGrantChange, validateReceipt } from '../lib/knowledge/policy.mjs'
import { readState, updateState } from '../lib/state.mjs'
import activate, { deactivate } from '../worker.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, OTHER_ID, fakeHost, fakeOrca, fakeSession, fakeWorld } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const NOW = new Date('2026-12-08T12:00:00Z')
const SESSION_ID = 'chat-0000aaaa'

function enable(w, on = true) {
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: on }))
}

// A caller in a plain owner chat with no host audience and no receipts.
function chatFacts(over = {}) {
  return {
    launch: { bot: 'Testbot', botId: BOT_ID },
    provider: 'claude',
    session: { id: SESSION_ID, source: 'claude-transcript', chat: true, background: false },
    run: { state: 'none' },
    audience: { verified: false, kind: null, reason: 'none' },
    receipts: [],
    ...over,
  }
}

function receipt(over = {}) {
  return { kind: 'session', bot_id: BOT_ID, session_id: SESSION_ID, provider: 'claude', operations: ['read'], item: 7, event: 'e1001', approved_at: '2026-12-08T11:00:00Z', expires_at: '2026-12-09T11:00:00Z', ...over }
}

async function mcpList(w, extraEnv = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/mcp.mjs', import.meta.url)), '--bot', w.bot], { env: { ...process.env, ...w.env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca', CLAUDE_CODE_SESSION_ID: '', ORCA_AGENT_SESSION_ID: '', ...extraEnv } })
  let out = ''
  let errOut = ''
  child.stdout.on('data', d => (out += d))
  child.stderr.on('data', d => (errOut += d))
  const send = msg => child.stdin.write(JSON.stringify(msg) + '\n')
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'knowledge_status', arguments: {} } })
  const started = Date.now()
  await new Promise((resolve, reject) => {
    const tick = () => (out.split('\n').filter(Boolean).length >= 3 ? resolve() : Date.now() - started > 20000 || child.exitCode !== null ? reject(new Error(`the MCP server gave no answer: ${errOut}`)) : setTimeout(tick, 10))
    tick()
  })
  child.kill()
  const lines = out.split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { tools: lines.find(l => l.id === 2).result.tools.map(t => t.name), status: lines.find(l => l.id === 3) }
}

// --- The flag -------------------------------------------------------------

test('flag off: no knowledge tools, no knowledge files, no orca calls', () => {
  const w = fakeWorld()
  const orca = fakeOrca()
  const before = readdirSync(w.home).sort()
  const names = allTools({ bot: w.bot, home: w.home, env: w.env, orca }).map(t => t.name)
  assert.equal(names.some(n => n.startsWith('knowledge_')), false)
  assert.equal(knowledgeFlag(w.home), false)
  assert.deepEqual(readdirSync(w.home).sort(), before)
  assert.equal(orca.calls.length, 0)
  // Explicitly off is also off.
  enable(w, false)
  assert.equal(allTools({ bot: w.bot, home: w.home, env: w.env, orca }).some(t => t.name.startsWith('knowledge_')), false)
  assert.equal(existsSync(join(w.home, 'mind/knowledge')), false)
})

test('flag on: knowledge_status registers and creates no files', async () => {
  const w = fakeWorld()
  enable(w)
  const orca = fakeOrca()
  orca.automationRuns = async () => []
  const tool = allTools({ bot: w.bot, home: w.home, env: { ...w.env, CLAUDE_CODE_SESSION_ID: '' }, orca }).find(t => t.name === 'knowledge_status')
  assert.ok(tool)
  assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
  const out = await tool.handler({})
  assert.equal(out.enabled, true)
  assert.equal(out.store.path, join(w.home, 'mind', 'knowledge'))
  assert.equal(out.store.exists, false)
  assert.equal(out.storage.sqlite, 'not loaded')
  assert.deepEqual(out.limits, { ...LIMITS })
  assert.equal(out.authority.bot.bound, true)
  assert.equal(out.authority.decisions.status.allowed, true)
  assert.equal(out.authority.decisions.read.allowed, false)
  assert.equal(out.authority.decisions.write.allowed, false)
  assert.equal(out.authority.audience.verified, false)
  assert.ok(Buffer.byteLength(JSON.stringify(out, null, 2)) <= LIMITS.responseBytes)
  assert.equal(existsSync(join(w.home, 'mind/knowledge')), false)
})

test('knowledge_status refuses any argument, including a bot or store', async () => {
  const w = fakeWorld()
  enable(w)
  const [tool] = knowledgeTools(orcaGoalsHost({ bot: w.bot, home: w.home, env: w.env, orca: fakeOrca() }))
  await assert.rejects(() => tool.handler({ bot: 'Otherbot' }), PolicyError)
  await assert.rejects(() => tool.handler({ store: '/tmp/x' }), /takes no arguments/)
  await assert.rejects(() => tool.handler([]), /takes no arguments/)
})

test('the real MCP launch lists knowledge tools only for an enabled bot', async () => {
  const off = fakeWorld()
  mkdirSync(join(off.home, 'mind'), { recursive: true })
  const listOff = await mcpList(off)
  assert.equal(listOff.tools.some(n => n.startsWith('knowledge_')), false)
  assert.ok(listOff.tools.includes('memory_search'))
  assert.equal(listOff.status.error.code, -32602)
  assert.equal(existsSync(join(off.home, 'mind/knowledge')), false)

  const on = fakeWorld()
  enable(on)
  const listOn = await mcpList(on)
  assert.ok(listOn.tools.includes('knowledge_status'))
  // Existing tools are unchanged by the flag.
  assert.deepEqual(listOn.tools.filter(n => !n.startsWith('knowledge_')), listOff.tools)
  const status = JSON.parse(listOn.status.result.content[0].text)
  assert.equal(status.enabled, true)
  assert.equal(status.authority.session.id, null)
  assert.match(status.authority.decisions.read.reason, /unknown caller/)
  assert.equal(existsSync(join(on.home, 'mind/knowledge')), false)
})

test('knowledgeBots setting records the flag through enrollment', async () => {
  assert.equal(flagFromSetting('Testbot', undefined), undefined)
  assert.equal(flagFromSetting('Testbot', ''), false)
  assert.equal(flagFromSetting('Testbot', 'alphabot, testbot'), true)
  assert.equal(flagFromSetting('Testbot', 'Testbot2,../testbot'), false)

  const w = fakeWorld()
  const orca = fakeOrca()
  const run = async settings => {
    const p = await plan({ bot: w.bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings })
    await apply(p, { orca, pluginRoot, now: new Date('2026-12-08T09:00:00') })
    return p.steps.filter(s => s.kind === 'record-knowledge').map(({ kind, enabled }) => ({ kind, enabled }))
  }
  assert.deepEqual(await run({}), [])
  assert.equal(knowledgeFlag(w.home), false)
  assert.deepEqual(await run({ knowledgeBots: 'Testbot' }), [{ kind: 'record-knowledge', enabled: true }])
  assert.equal(JSON.parse(readFileSync(join(w.home, 'mind/knowledge.json'), 'utf8')).enabled, true)
  assert.equal(readState(w.home, w.env).knowledge, undefined)
  assert.deepEqual(await run({ knowledgeBots: 'Testbot' }), [])
  // A plan without the setting keeps what was recorded.
  assert.deepEqual(await run({}), [])
  assert.equal(knowledgeFlag(w.home), true)
  assert.deepEqual(await run({ knowledgeBots: '' }), [{ kind: 'record-knowledge', enabled: false }])
  assert.equal(knowledgeFlag(w.home), false)
  assert.equal(existsSync(join(w.home, 'mind/knowledge')), false)
})

// --- Authority policy -----------------------------------------------------

test('status binds to the launch bot; unknown and cross-bot callers are refused', () => {
  assert.deepEqual(decide(chatFacts(), { operation: 'status' }), { allowed: true, basis: 'launch', reason: 'metadata only; bound to the launch bot' })
  assert.equal(decide(chatFacts({ launch: { bot: 'Testbot', botId: null } }), { operation: 'status' }).allowed, false)
  assert.match(decide(chatFacts(), { operation: 'status', bot: 'Otherbot' }).reason, /cross-bot/)
  assert.match(decide(chatFacts({ receipts: [receipt()] }), { operation: 'read', bot: 'Otherbot' }, NOW).reason, /cross-bot/)
  assert.equal(decide(chatFacts(), { operation: 'status', bot: 'testbot' }).allowed, true)
  assert.match(decide(chatFacts(), { operation: 'purge' }).reason, /unknown operation/)
  assert.match(decide(chatFacts({ session: { id: null, chat: false, reason: 'no session id' } }), { operation: 'read' }, NOW).reason, /unknown caller/)
})

test('an owner chat without a trusted audience or receipt gets no content', () => {
  const d = decide(chatFacts(), { operation: 'read' }, NOW)
  assert.equal(d.allowed, false)
  assert.match(d.reason, /no trusted audience/)
  assert.equal(decide(chatFacts(), { operation: 'write' }, NOW).allowed, false)
  // A host that could verify a private owner chat would be enough.
  assert.equal(decide(chatFacts({ audience: { verified: true, kind: 'owner-private' } }), { operation: 'read' }, NOW).basis, 'audience')
})

test('an owner-approved session receipt binds bot, session, provider, operation and time', () => {
  const ok = decide(chatFacts({ receipts: [receipt()] }), { operation: 'read' }, NOW)
  assert.deepEqual([ok.allowed, ok.basis], [true, 'owner-session-receipt'])
  const denied = (over, factsOver = {}) => decide(chatFacts({ receipts: [receipt(over)], ...factsOver }), { operation: 'read' }, NOW)
  assert.match(denied({ session_id: 'chat-0000bbbb' }).reason, /another session/)
  assert.match(denied({ bot_id: OTHER_ID }).reason, /another bot/)
  assert.match(denied({ expires_at: '2026-12-08T11:30:00Z' }).reason, /expired/)
  assert.match(denied({ approved_at: '2026-12-08T13:00:00Z', expires_at: '2026-12-09T13:00:00Z' }).reason, /future/)
  assert.match(denied({ operations: ['write'] }).reason, /does not cover read/)
  assert.match(denied({ extra: true }).reason, /unknown properties: extra/)
  assert.match(denied({ provider: 'codex' }).reason, /provider changed/)
  assert.match(denied({}, { provider: 'copilot' }).reason, /provider changed/)
  // Group audiences are refused even with a receipt.
  assert.match(denied({}, { audience: { verified: true, kind: 'group' } }).reason, /group/)
  assert.match(denied({}, { audience: { verified: false, kind: 'group' } }).reason, /group/)
  assert.match(denied({}, { audience: { verified: true, kind: 'unknown-room' } }).reason, /not the owner alone/)
})

test('automation runs need a run receipt; unknown run state fails closed', () => {
  const bound = { state: 'bound', id: 'run-1', automationId: 'auto-1', trigger: 'event' }
  assert.match(decide(chatFacts({ run: bound }), { operation: 'read' }, NOW).reason, /automation run \(event\)/)
  assert.match(decide(chatFacts({ run: bound, receipts: [receipt()] }), { operation: 'read' }, NOW).reason, /automation run/)
  const runReceipt = receipt({ kind: 'run', run_id: 'run-1' })
  assert.equal(decide(chatFacts({ run: bound, receipts: [runReceipt] }), { operation: 'read' }, NOW).basis, 'owner-run-receipt')
  assert.equal(decide(chatFacts({ run: { ...bound, id: 'run-2' }, receipts: [runReceipt] }), { operation: 'read' }, NOW).allowed, false)
  // An orca-goals background run is refused.
  const background = { id: SESSION_ID, source: 'claude-transcript', chat: false, background: true, reason: 'this is an orca-goals background run' }
  assert.match(decide(chatFacts({ session: background }), { operation: 'read' }, NOW).reason, /background run/)
  // When run history cannot be read, a session receipt is not enough.
  const unknown = { state: 'unknown', reason: 'this Orca does not report automation history' }
  assert.match(decide(chatFacts({ run: unknown }), { operation: 'read' }, NOW).reason, /cannot rule out/)
  assert.equal(decide(chatFacts({ run: unknown, receipts: [receipt()] }), { operation: 'read' }, NOW).allowed, false)
})

test('strict schemas reject extra properties and unpinned provider exposure', () => {
  const grant = { kind: 'root', resource: '/notes', exposure: 'local_only', expires_at: '2027-01-01T00:00:00Z' }
  assert.doesNotThrow(() => validateGrantChange({ ...grant }))
  assert.throws(() => validateGrantChange({ ...grant, store: 'other' }), /unknown properties: store/)
  assert.throws(() => validateGrantChange({ ...grant, exposure: 'agent_readable' }), /provider is required/)
  assert.throws(() => validateGrantChange({ ...grant, provider: 'claude' }), /only to agent_readable/)
  assert.doesNotThrow(() => validateGrantChange({ ...grant, exposure: 'agent_readable', provider: 'claude' }))
  assert.throws(() => validateGrantChange({ ...grant, kind: 'drive' }), /must be one of/)
  assert.throws(() => validateGrantChange({ ...grant, expires_at: 'tomorrow' }), /ISO date-time/)
  assert.throws(() => validateReceipt(receipt({ kind: 'run' })), /run_id is required/)
  assert.throws(() => validateReceipt(receipt({ run_id: 'run-1' })), /only to a run receipt/)
  assert.throws(() => validateReceipt(receipt({ operations: ['status'] })), /content operations/)
  assert.throws(() => validateReceipt(receipt({ expires_at: '2026-12-08T10:00:00Z' })), /must follow/)
})

// --- Host facts: what the MCP server knows at launch ---------------------

test('launch identity comes from --bot and must match bot.json', () => {
  const w = fakeWorld()
  assert.deepEqual(launchFacts(w.bot, w.home), { bot: w.bot, botId: BOT_ID })
  assert.deepEqual(launchFacts('Otherbot', w.home), { bot: 'Otherbot', botId: null })
  writeFileSync(join(w.home, 'bot.json'), '{}')
  assert.equal(launchFacts(w.bot, w.home).botId, null)
})

test('a Claude session binds only to this bot\'s own transcripts in an open chat', async () => {
  const w = fakeWorld()
  const orca = fakeOrca({ chats: [{ id: 'chat-open-0001', title: 'Home' }, { id: 'chat-closed-01', title: 'Old', closed: true }] })
  const s = fakeSession(w, { id: 'sess-owner-chat' })
  const open = { ...s.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }
  const chat = await sessionFacts(w.home, open, { orca, bot: w.bot })
  assert.deepEqual(chat, { id: 'sess-owner-chat', source: 'claude-transcript', chat: true, background: false })
  const job = fakeSession(w, { id: 'sess-dream-run', title: 'orca-goals: dream' })
  const background = await sessionFacts(w.home, { ...job.env, ORCA_AGENT_SESSION_ID: '' }, { orca, bot: w.bot })
  assert.equal(background.background, true)
  assert.equal(background.chat, false)
  assert.equal(background.id, 'sess-dream-run')
  // A transcript under another bot's home does not bind here.
  const other = fakeWorld({ bot: 'Otherbot' })
  const foreign = fakeSession(other, { id: 'sess-other-bot' })
  const cross = await sessionFacts(w.home, { ...open, CLAUDE_CODE_SESSION_ID: foreign.id }, { orca, bot: w.bot })
  assert.equal(cross.chat, false)
  assert.match(cross.reason, /not one of the bot's chats/)
  const none = await sessionFacts(w.home, { ...open, CLAUDE_CODE_SESSION_ID: '' }, { orca, bot: w.bot })
  assert.deepEqual([none.id, none.chat], [null, false])
  // A retained transcript from a closed, unknown or unconfirmable chat is not bound.
  for (const [sid, error] of [['chat-closed-01', null], ['chat-unknown-1', null], ['', null], ['chat-open-0001', 'cli down']]) {
    orca.state.chatsError = error
    const facts = await sessionFacts(w.home, { ...s.env, ORCA_AGENT_SESSION_ID: sid }, { orca, bot: w.bot })
    assert.deepEqual([facts.id, facts.chat], [null, false], sid)
    assert.match(facts.reason, /cannot confirm an open Orca chat/)
  }
})

test('a Codex or Copilot session binds only to this bot\'s open Orca chats', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  const orca = fakeOrca({ chats: [{ id: 'chat-open-0001', title: 'Home' }, { id: 'chat-closed-01', title: 'Old', closed: true }, { id: 'chat-job-00001', title: 'orca-goals: study' }] })
  const at = id => sessionFacts(w.home, { ...w.env, ORCA_AGENT_SESSION_ID: id }, { orca, bot: w.bot })
  assert.deepEqual(await at('chat-open-0001'), { id: 'chat-open-0001', source: 'orca-chats', chat: true, background: false })
  assert.equal((await at('chat-closed-01')).chat, false)
  assert.equal((await at('chat-job-00001')).background, true)
  assert.equal((await at('chat-unknown-1')).chat, false)
  orca.state.chatsError = 'cli down'
  const failed = await at('chat-open-0001')
  assert.equal(failed.chat, false)
  assert.match(failed.reason, /could not read/)
  assert.deepEqual(orca.calls.at(-1), ['bot', 'chats', '--bot', w.bot])
})

test('run binding matches this bot\'s automation history and fails closed', async () => {
  const automations = [{ id: 'auto-mine', bot: { botId: BOT_ID } }, { id: 'auto-other', bot: { botId: OTHER_ID } }]
  const history = { 'auto-mine': [{ id: 'run-a', chatSessionId: 'chat-run-0001', trigger: 'event', status: 'dispatched' }], 'auto-other': [{ id: 'run-b', chatSessionId: 'chat-run-0002', trigger: 'scheduled', status: 'dispatched' }] }
  const orca = fakeOrca({ automations })
  orca.automationRuns = async id => history[id]
  const env = sid => ({ ORCA_AGENT_SESSION_ID: sid })
  assert.deepEqual(await runFacts(env('chat-run-0001'), BOT_ID, orca), { state: 'bound', id: 'run-a', automationId: 'auto-mine', trigger: 'event', live: true })
  // Another bot's run in the same session id is not this bot's run.
  assert.deepEqual(await runFacts(env('chat-run-0002'), BOT_ID, orca), { state: 'none' })
  assert.deepEqual(await runFacts(env('chat-plain-001'), BOT_ID, orca), { state: 'none' })
  assert.equal((await runFacts(env(''), BOT_ID, orca)).state, 'unknown')
  assert.equal((await runFacts(env('chat-run-0001'), null, orca)).state, 'unknown')
  orca.automationRuns = async () => null
  assert.match((await runFacts(env('chat-plain-001'), BOT_ID, orca)).reason, /does not report automation history/)
  orca.automationRuns = async () => { throw new Error('boom') }
  assert.equal((await runFacts(env('chat-plain-001'), BOT_ID, orca)).state, 'unknown')
  orca.listAutomations = async () => { throw new Error('boom') }
  assert.match((await runFacts(env('chat-plain-001'), BOT_ID, orca)).reason, /automation list unavailable/)
})

test('status reports the authority findings end to end for a Codex owner chat', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  enable(w)
  const orca = fakeOrca({ automations: [{ id: 'auto-mine', bot: { botId: BOT_ID } }], chats: [{ id: 'chat-open-0001', title: 'Home' }] })
  orca.automationRuns = async () => []
  const session = {}
  const host = orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }, orca, session, clock: () => NOW })
  const out = await knowledgeStatus(host)
  assert.deepEqual(out.authority.session, { id: 'chat-open-0001', source: 'orca-chats', chat: true, background: false })
  assert.deepEqual(out.authority.run, { state: 'none' })
  assert.equal(out.authority.provider.pinned, 'codex')
  assert.equal(out.authority.decisions.read.allowed, false)
  assert.match(out.authority.decisions.read.reason, /owner-approved session receipt/)
  assert.ok(out.warnings.some(x => /trusted conversation audience/.test(x)))
  // Facts are gathered once per server process.
  const calls = orca.calls.length
  await knowledgeStatus(host)
  assert.equal(orca.calls.length, calls)
  assert.equal(authoritySummary(await host.facts(), NOW).owner_receipts, 0)
})

// --- Module boundary --------------------------------------------------------

test('the knowledge module keeps a clean boundary and loads no SQLite', () => {
  const dir = fileURLToPath(new URL('../lib/knowledge/', import.meta.url))
  for (const file of readdirSync(dir)) {
    const source = readFileSync(join(dir, file), 'utf8')
    const imports = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    assert.equal(imports.some(spec => /sqlite/i.test(spec)), false, `${file} imports SQLite`)
    if (file === 'host.mjs') continue
    for (const spec of imports) assert.ok(spec.startsWith('./') || spec.startsWith('node:'), `${file} imports ${spec} outside the module`)
  }
})

// --- Review round 1 --------------------------------------------------------

test('a denied status check returns no store, session or run metadata', async () => {
  const w = fakeWorld()
  enable(w)
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'Otherbot', agent: 'claude' }))
  const s = fakeSession(w, { id: 'sess-owner-chat' })
  const [tool] = allTools({ bot: w.bot, home: w.home, env: s.env, orca: fakeOrca() }).filter(t => t.name === 'knowledge_status')
  const out = await tool.handler({})
  assert.deepEqual(Object.keys(out).sort(), ['denied', 'enabled', 'reason', 'schema'])
  assert.equal(out.denied, true)
  assert.match(out.reason, /launch bot identity unavailable/)
  const text = JSON.stringify(out)
  assert.equal(text.includes(w.home), false)
  assert.equal(text.includes('sess-owner-chat'), false)
  writeFileSync(join(w.home, 'bot.json'), '{"name":"Testbot"}')
  assert.equal((await knowledgeTools(orcaGoalsHost({ bot: w.bot, home: w.home, env: s.env, orca: fakeOrca() }))[0].handler({})).denied, true)
})

test('a full page of unmatched automation history is inconclusive', async () => {
  const orca = fakeOrca({ automations: [{ id: 'auto-mine', bot: { botId: BOT_ID } }] })
  const page = n => Array.from({ length: n }, (_, i) => ({ id: `run-${i}`, chatSessionId: `chat-other-${String(i).padStart(4, '0')}`, trigger: 'scheduled', status: 'completed' }))
  const env = { ORCA_AGENT_SESSION_ID: 'chat-plain-001' }
  orca.automationRuns = async () => page(20)
  const full = await runFacts(env, BOT_ID, orca)
  assert.equal(full.state, 'unknown')
  assert.match(full.reason, /newest 20 runs/)
  // With unknown run state a session receipt is not enough.
  assert.equal(decide(chatFacts({ run: full, receipts: [receipt()] }), { operation: 'read' }, NOW).allowed, false)
  orca.automationRuns = async () => page(19)
  assert.deepEqual(await runFacts(env, BOT_ID, orca), { state: 'none' })
})

test('an unverified session ID is not bound, even with a matching run and run receipt', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  const orca = fakeOrca({ automations: [{ id: 'auto-mine', bot: { botId: BOT_ID } }], chats: [{ id: 'chat-open-0001', title: 'Home' }] })
  orca.automationRuns = async () => [{ id: 'run-1', chatSessionId: 'chat-run-0001', trigger: 'event', status: 'dispatched' }]
  orca.state.chatsError = 'cli down'
  const env = { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-run-0001' }
  const host = orcaGoalsHost({ bot: w.bot, home: w.home, env, orca, session: {}, clock: () => NOW })
  const facts = await host.facts()
  assert.equal(facts.session.id, null)
  assert.equal(facts.run.state, 'bound')
  const d = decide({ ...facts, receipts: [receipt({ kind: 'run', run_id: 'run-1', session_id: 'chat-run-0001', provider: 'codex' })] }, { operation: 'read' }, NOW)
  assert.equal(d.allowed, false)
  assert.match(d.reason, /unknown caller/)
  // A closed chat and an unknown ID are unbound too; an orca-goals run keeps its ID.
  orca.state.chatsError = null
  orca.state.chats.push({ id: 'chat-closed-01', title: 'Old', closed: true }, { id: 'chat-job-00001', title: 'orca-goals: study' })
  const at = id => sessionFacts(w.home, { ...w.env, ORCA_AGENT_SESSION_ID: id }, { orca, bot: w.bot })
  assert.equal((await at('chat-closed-01')).id, null)
  assert.equal((await at('chat-unknown-1')).id, null)
  assert.equal((await at('chat-job-00001')).id, 'chat-job-00001')
})

test('reconcile keeps Knowledge enrollment when settings cannot be read', async () => {
  const w = fakeWorld()
  const cli = fakeOrca()
  const on = fakeHost({ bots: w.bot, knowledgeBots: w.bot })
  activate(on.host, { cli, env: w.env })
  deactivate()
  await on.handlers.reconcile()
  assert.equal(knowledgeFlag(w.home), true)
  const broken = fakeHost({})
  broken.host.host.call = async method => { if (method === 'settings.get') throw new Error('settings unavailable'); return null }
  activate(broken.host, { cli, env: w.env })
  deactivate()
  assert.match(await broken.handlers.reconcile(), /Testbot: \d+ steps/)
  assert.equal(knowledgeFlag(w.home), true)
  // A successfully read empty setting is an owner choice and turns it off.
  const off = fakeHost({ bots: w.bot, knowledgeBots: '' })
  activate(off.host, { cli, env: w.env })
  deactivate()
  await off.handlers.reconcile()
  assert.equal(knowledgeFlag(w.home), false)
})

test('the launch flag read never touches versioned bot state', () => {
  const w = fakeWorld()
  enable(w)
  // Unreadable state: any readState call would throw.
  writeFileSync(join(w.home, 'mind/state'), 'not a folder')
  assert.throws(() => readState(w.home, w.env))
  assert.equal(knowledgeFlag(w.home), true)
  assert.equal(orcaGoalsHost({ bot: w.bot, home: w.home, env: w.env, orca: fakeOrca() }).enabled(), true)
  enable(w, false)
  assert.equal(knowledgeFlag(w.home), false)
  writeFileSync(join(w.home, 'mind/knowledge.json'), '{broken')
  assert.equal(knowledgeFlag(w.home), false)
})

// --- Review round 2: unreadable or malformed means unknown ------------------

test('reconcile rewrites an unreadable flag so an opt-out is never skipped', async () => {
  const w = fakeWorld()
  const orca = fakeOrca()
  const run = async settings => {
    const p = await plan({ bot: w.bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings })
    await apply(p, { orca, pluginRoot, now: new Date('2026-12-08T09:00:00') })
    return p.steps.filter(s => s.kind === 'record-knowledge').map(({ kind, enabled }) => ({ kind, enabled }))
  }
  await run({ knowledgeBots: w.bot })
  assert.equal(knowledgeFlagState(w.home), 'on')
  for (const broken of ['{"enabled": tr', '{}', '{"enabled":"yes"}', '[]']) {
    writeFileSync(join(w.home, 'mind/knowledge.json'), broken)
    assert.equal(knowledgeFlagState(w.home), 'unknown', broken)
    assert.equal(knowledgeFlag(w.home), false)
    assert.deepEqual(await run({ knowledgeBots: '' }), [{ kind: 'record-knowledge', enabled: false }])
    assert.equal(knowledgeFlagState(w.home), 'off')
  }
  // A folder in place of the file is unreadable, not missing.
  const other = fakeWorld({ bot: 'Otherbot' })
  mkdirSync(join(other.home, 'mind/knowledge.json'), { recursive: true })
  assert.equal(knowledgeFlagState(other.home), 'unknown')
  assert.equal(knowledgeFlagState(fakeWorld({ bot: 'Thirdbot' }).home), 'missing')
})

test('run binding checks every automation before settling on unknown', async () => {
  const automations = [{ id: 'auto-a', bot: { botId: BOT_ID } }, { id: 'auto-b', bot: { botId: BOT_ID } }]
  const full = Array.from({ length: 20 }, (_, i) => ({ id: `run-a${i}`, chatSessionId: `chat-other-${String(i).padStart(4, '0')}`, status: 'completed' }))
  const orca = fakeOrca({ automations })
  const env = { ORCA_AGENT_SESSION_ID: 'chat-run-0001' }
  const histories = { 'auto-a': full, 'auto-b': [{ id: 'run-b1', chatSessionId: 'chat-run-0001', trigger: 'scheduled', status: 'dispatched' }] }
  orca.automationRuns = async id => histories[id]
  assert.equal((await runFacts(env, BOT_ID, orca)).automationId, 'auto-b')
  // Errors and unsupported history on the first automation do not hide a later match.
  orca.automationRuns = async id => { if (id === 'auto-a') throw new Error('boom'); return histories[id] }
  assert.equal((await runFacts(env, BOT_ID, orca)).state, 'bound')
  orca.automationRuns = async id => id === 'auto-a' ? null : histories[id]
  assert.equal((await runFacts(env, BOT_ID, orca)).state, 'bound')
  // Without a match anywhere, an inconclusive history makes the answer unknown.
  orca.automationRuns = async id => id === 'auto-a' ? full : []
  assert.equal((await runFacts(env, BOT_ID, orca)).state, 'unknown')
  orca.automationRuns = async id => id === 'auto-a' ? [] : full
  assert.equal((await runFacts(env, BOT_ID, orca)).state, 'unknown')
})

test('malformed automation history is unknown, never none', async () => {
  const orca = fakeOrca({ automations: [{ id: 'auto-a', bot: { botId: BOT_ID } }] })
  const env = { ORCA_AGENT_SESSION_ID: 'chat-run-0001' }
  for (const bad of [{ runs: 'x' }, {}, 'x', [null], [1, { id: 'r' }]]) {
    orca.automationRuns = async () => bad
    const facts = await runFacts(env, BOT_ID, orca)
    assert.equal(facts.state, 'unknown', JSON.stringify(bad))
  }
  // The CLI adapter refuses a response with no runs list instead of returning [].
  const responses = [{ runs: [] }, {}, { runs: 'x' }, [{ id: 'r' }], [null]]
  const cli = createOrca(async () => ({ stdout: JSON.stringify({ ok: true, result: responses.shift() }), stderr: '' }))
  assert.deepEqual(await cli.automationRuns('auto-a'), [])
  await assert.rejects(() => cli.automationRuns('auto-a'), /bad_response/)
  await assert.rejects(() => cli.automationRuns('auto-a'), /bad_response/)
  assert.deepEqual(await cli.automationRuns('auto-a'), [{ id: 'r' }])
  await assert.rejects(() => cli.automationRuns('auto-a'), /bad_response/)
})

test('a missing or malformed bot.json agent leaves the provider unknown', async () => {
  for (const agent of [undefined, '', 'Not An Agent', 7]) {
    const w = fakeWorld()
    writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, ...(agent === undefined ? {} : { agent }) }))
    assert.equal(providerOf(w.home), null)
    enable(w)
    const host = orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...w.env, CLAUDE_CODE_SESSION_ID: '', ORCA_AGENT_SESSION_ID: '' }, orca: fakeOrca(), session: {}, clock: () => NOW })
    const out = await knowledgeStatus(host)
    assert.equal(out.authority.provider.pinned, null)
  }
  // A Claude receipt never matches an unknown provider.
  const d = decide(chatFacts({ provider: null, receipts: [receipt()] }), { operation: 'read' }, NOW)
  assert.equal(d.allowed, false)
  assert.match(d.reason, /provider unknown/)
})
