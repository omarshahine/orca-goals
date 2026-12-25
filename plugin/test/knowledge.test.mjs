// Knowledge PR-A: the per-bot flag, knowledge_status and the M0 authority
// spike (docs/design/knowledge.md). All data here is synthetic.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, plan } from '../lib/enroll.mjs'
import { authoritySummary, decide } from '../lib/knowledge/authority.mjs'
import { ERROR_CHARS, deadlineFor, flagFromSetting, knowledgeFlag, knowledgeFlagState, launchFacts, orcaGoalsHost, providerOf, runFacts, sessionFacts } from '../lib/knowledge/host.mjs'
import { createOrca } from '../lib/orca.mjs'
import { validAutomations, validChats, validRunsPage } from '../lib/knowledge/validate.mjs'
import { validSettings } from '../lib/settings-reply.mjs'
import { knowledgeStatus, knowledgeTools } from '../lib/knowledge/index.mjs'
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
  assert.equal(out.store.path, 'mind/knowledge')
  assert.equal(out.store.relative_to, 'bot home')
  assert.equal(JSON.stringify(out).includes(w.home), false)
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

// --- Host facts: only validated evidence binds or rules out ---------------

const SID = 'chat-run-0001'
const row = (id, sid, over = {}) => ({ id, automationId: 'auto-a', status: 'completed', trigger: 'scheduled', chatSessionId: sid, ...over })
const rows = (n, automationId = 'auto-a') => Array.from({ length: n }, (_, i) => row(`run-${automationId}-${i}`, `chat-other-${String(i).padStart(4, '0')}`, { automationId }))
function runWorld(runs, automations = [{ id: 'auto-a', bot: { botId: BOT_ID } }]) {
  const orca = fakeOrca({ automations })
  orca.state.runs = runs
  return orca
}
const scan = (orca, opts) => runFacts({ ORCA_AGENT_SESSION_ID: SID }, BOT_ID, orca, opts)

test('validators accept only complete host responses', () => {
  assert.equal(validRunsPage({ runs: [row('r1', null)], nextCursor: null }, 'auto-a').ok, true)
  for (const bad of [[], {}, { runs: [] }, { runs: 'x', nextCursor: null }, { runs: [{ id: 'run-1' }], nextCursor: null }, { runs: [row('r1', undefined)], nextCursor: null }, { runs: [row('r1', SID, { automationId: 'auto-b' })], nextCursor: null }, { runs: [row('r1', SID, { trigger: undefined })], nextCursor: null }, { runs: [null], nextCursor: null }]) {
    assert.equal(validRunsPage(bad, 'auto-a').ok, false, JSON.stringify(bad))
  }
  assert.deepEqual(validAutomations({ automations: [{ id: 'a', bot: { botId: BOT_ID } }, { id: 'b', bot: null }, { id: 'c' }, { id: 'd', bot: { botId: OTHER_ID } }] }, BOT_ID), { ok: true, value: [{ id: 'a', name: null }] })
  for (const bad of [{}, [], { automations: {} }, { automations: [{ bot: { botId: BOT_ID } }] }, { automations: [{ id: 'a', bot: {} }] }, { automations: [{ id: 'a', bot: 'x' }] }]) assert.equal(validAutomations(bad, BOT_ID).ok, false, JSON.stringify(bad))
  assert.equal(validAutomations({ automations: [] }, null).ok, false)
  assert.equal(validChats({ chats: [{ id: 'c', title: 'Home', closed: false }] }).ok, true)
  for (const bad of [{}, { chats: [{ id: 'c' }] }, { chats: [{ id: 'c', title: 'x', closed: 'no' }] }]) assert.equal(validChats(bad).ok, false)
  assert.deepEqual(validSettings({ settings: {} }), { ok: true, value: {} })
  for (const bad of [undefined, null, {}, { settings: null }, { settings: [] }, { settings: 'x' }]) assert.equal(validSettings(bad).ok, false)
})

test('none needs complete, valid history for every automation; bound needs a valid matching row', async () => {
  // Paging: a match on the second page binds, and a complete unmatched history is none.
  const long = rows(150)
  long[120] = row('run-old', SID, { trigger: 'event', status: 'dispatched' })
  assert.deepEqual(await scan(runWorld({ 'auto-a': long })), { state: 'bound', id: 'run-old', automationId: 'auto-a', automation: null, trigger: 'event', live: true, chatSessionId: SID })
  assert.deepEqual(await scan(runWorld({ 'auto-a': rows(150) })), { state: 'none' })
  assert.deepEqual(await scan(runWorld({ 'auto-a': [row('r-skip', null, { status: 'skipped_precheck' })] })), { state: 'none' })
  assert.deepEqual(await scan(runWorld({})), { state: 'none' })
  // A row without a session ID cannot be ruled out.
  const blind = runWorld({ 'auto-a': [{ id: 'run-1', automationId: 'auto-a', status: 'completed', trigger: 'scheduled' }] })
  assert.match((await scan(blind)).reason, /chatSessionId/)
  // ...but a valid match in another automation still binds, whatever the order.
  const two = [{ id: 'auto-a', bot: { botId: BOT_ID } }, { id: 'auto-b', bot: { botId: BOT_ID } }]
  const mixed = runWorld({ 'auto-a': [{ id: 'run-1', automationId: 'auto-a' }], 'auto-b': [row('run-b', SID, { automationId: 'auto-b' })] }, two)
  assert.equal((await scan(mixed)).automationId, 'auto-b')
  // Another bot's run in this session is not this bot's run.
  const other = runWorld({ 'auto-x': [row('run-x', SID, { automationId: 'auto-x' })] }, [{ id: 'auto-x', bot: { botId: OTHER_ID } }])
  assert.deepEqual(await scan(other), { state: 'none' })
  // A history error or a repeated cursor is unknown unless another automation matches.
  const failing = runWorld({}, two)
  failing.automationRunsPage = async id => { if (id === 'auto-a') throw Object.assign(new Error('unknown_command'), { code: 'unknown_command' }); return { runs: [], nextCursor: null } }
  assert.equal((await scan(failing)).state, 'unknown')
  const looping = runWorld({})
  looping.automationRunsPage = async () => ({ runs: [], nextCursor: 'c1' })
  assert.match((await scan(looping)).reason, /repeated/)
  // Missing launch facts are unknown.
  assert.equal((await runFacts({ ORCA_AGENT_SESSION_ID: '' }, BOT_ID, runWorld({}))).state, 'unknown')
  assert.equal((await runFacts({ ORCA_AGENT_SESSION_ID: SID }, null, runWorld({}))).state, 'unknown')
})

test('a malformed or unreadable automation list is unknown, through the real CLI adapter too', async () => {
  for (const raw of [{}, { automations: {} }, { automations: [{ id: 'a', bot: {} }] }, { automations: [{ bot: { botId: BOT_ID } }] }]) {
    const orca = runWorld({})
    orca.automationsRaw = async () => raw
    assert.equal((await scan(orca)).state, 'unknown', JSON.stringify(raw))
    const cli = createOrca(async () => ({ stdout: JSON.stringify({ ok: true, result: raw }), stderr: '' }))
    assert.match((await scan(cli)).reason, /automation list unreadable/)
  }
  const failing = runWorld({})
  failing.automationsRaw = async () => { throw new Error('boom') }
  assert.match((await scan(failing)).reason, /automation list unavailable/)
  // The real adapter's run pages are validated the same way.
  const pages = [{ automations: [{ id: 'auto-a', bot: { botId: BOT_ID } }] }, { runs: [{ id: 'run-1', automationId: 'auto-a', status: 'completed', trigger: 'scheduled' }] }]
  const cli = createOrca(async () => ({ stdout: JSON.stringify({ ok: true, result: pages.shift() }), stderr: '' }))
  assert.equal((await scan(cli)).state, 'unknown')
})

test('the whole history scan shares one deadline; a timeout is unknown', async () => {
  const two = [{ id: 'auto-a', bot: { botId: BOT_ID } }, { id: 'auto-b', bot: { botId: BOT_ID } }]
  const slow = runWorld({}, two)
  let calls = 0
  slow.automationRunsPage = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 30)); return { runs: [], nextCursor: String(calls) } }
  const started = Date.now()
  const out = await scan(slow, { deadlineMs: 100 })
  assert.equal(out.state, 'unknown')
  assert.match(out.reason, /exceeded 0.1 s/)
  assert.ok(Date.now() - started < 1000)
  const hung = runWorld({})
  hung.automationsRaw = () => new Promise(() => {})
  assert.match((await scan(hung, { deadlineMs: 50 })).reason, /exceeded/)
})

test('a session binds only as an open chat in a valid chat list, by its Orca chat ID', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  const orca = fakeOrca({ chats: [{ id: 'chat-open-0001', title: 'Home' }, { id: 'chat-closed-01', title: 'Old', closed: true }, { id: 'chat-job-00001', title: 'orca-goals: study' }] })
  const at = id => sessionFacts(w.home, { ...w.env, ORCA_AGENT_SESSION_ID: id }, { orca, bot: w.bot })
  assert.deepEqual(await at('chat-open-0001'), { id: 'chat-open-0001', source: 'orca-chat', chat: true, background: false })
  assert.deepEqual(await at('chat-job-00001'), { id: 'chat-job-00001', source: 'orca-chat', chat: false, background: true, reason: 'this is an orca-goals background run' })
  for (const id of ['chat-closed-01', 'chat-unknown-1', '']) assert.deepEqual([(await at(id)).id, (await at(id)).chat], [null, false], id)
  orca.state.chatsError = 'cli down'
  assert.match((await at('chat-open-0001')).reason, /could not read/)
  orca.state.chatsError = null
  orca.botChatsRaw = async () => ({ chats: [{ id: 'chat-open-0001' }] })
  const malformed = await at('chat-open-0001')
  assert.deepEqual([malformed.id, malformed.chat], [null, false])
  assert.match(malformed.reason, /chat list unreadable/)
})

test('a Claude bot binds the verified Orca chat, never the transcript ID', async () => {
  const w = fakeWorld()
  const orca = fakeOrca({ chats: [{ id: 'chat-open-0001', title: 'Home' }] })
  // A stale transcript from a closed chat, paired with a different open Orca chat.
  const stale = fakeSession(w, { id: 'sess-stale-chat' })
  const env = { ...stale.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }
  const facts = await sessionFacts(w.home, env, { orca, bot: w.bot })
  assert.deepEqual(facts, { id: 'chat-open-0001', source: 'orca-chat+claude-transcript', chat: true, background: false })
  const base = chatFacts({ session: facts })
  assert.equal(decide({ ...base, receipts: [receipt({ session_id: 'sess-stale-chat' })] }, { operation: 'read' }, NOW).allowed, false)
  assert.equal(decide({ ...base, receipts: [receipt({ session_id: 'chat-open-0001' })] }, { operation: 'read' }, NOW).allowed, true)
  // The transcript must exist and not be a background run.
  const missing = await sessionFacts(w.home, { ...env, CLAUDE_CODE_SESSION_ID: 'sess-not-there' }, { orca, bot: w.bot })
  assert.deepEqual([missing.id, missing.chat], [null, false])
  assert.match(missing.reason, /Claude transcript check failed/)
  const job = fakeSession(w, { id: 'sess-dream-run', title: 'orca-goals: dream' })
  const background = await sessionFacts(w.home, { ...job.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }, { orca, bot: w.bot })
  assert.deepEqual([background.id, background.chat, background.background], ['chat-open-0001', false, true])
  // Without an open Orca chat the transcript alone binds nothing.
  orca.state.chats = []
  assert.equal((await sessionFacts(w.home, env, { orca, bot: w.bot })).id, null)
})

test('an unverified session is not bound, even with a matching run and run receipt', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  const orca = runWorld({ 'auto-a': [row('run-1', SID, { trigger: 'event', status: 'dispatched' })] })
  orca.state.chatsError = 'cli down'
  const host = orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...w.env, ORCA_AGENT_SESSION_ID: SID }, orca, session: {}, clock: () => NOW })
  const facts = await host.facts()
  assert.equal(facts.session.id, null)
  assert.equal(facts.run.state, 'bound')
  const d = decide({ ...facts, receipts: [receipt({ kind: 'run', run_id: 'run-1', session_id: SID, provider: 'codex' })] }, { operation: 'read' }, NOW)
  assert.equal(d.allowed, false)
  assert.match(d.reason, /unknown caller/)
})

test('status reports the authority findings end to end for a Codex owner chat', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  enable(w)
  const orca = runWorld({ 'auto-a': rows(3) })
  orca.state.chats = [{ id: 'chat-open-0001', title: 'Home' }]
  const session = {}
  const host = orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }, orca, session, clock: () => NOW })
  const out = await knowledgeStatus(host)
  assert.deepEqual(out.authority.session, { id: 'chat-open-0001', source: 'orca-chat', chat: true, background: false })
  assert.deepEqual(out.authority.run, { state: 'none' })
  assert.equal(out.authority.provider.pinned, 'codex')
  assert.equal(out.authority.decisions.read.allowed, false)
  assert.match(out.authority.decisions.read.reason, /owner-approved session receipt/)
  assert.ok(out.warnings.some(x => /trusted conversation audience/.test(x)))
  // Facts are gathered once per server process.
  const calls = orca.calls.length
  await knowledgeStatus(host)
  assert.equal(orca.calls.length, calls)
})

test('a malformed settings reply keeps Knowledge enrollment; a valid empty one applies the default', async () => {
  const w = fakeWorld()
  const cli = fakeOrca()
  const on = fakeHost({ bots: w.bot, knowledgeBots: w.bot })
  activate(on.host, { cli, env: w.env })
  deactivate()
  await on.handlers.reconcile()
  assert.equal(knowledgeFlag(w.home), true)
  for (const reply of [{}, { settings: null }, { settings: [] }, null]) {
    const bad = fakeHost({})
    bad.host.host.call = async method => method === 'settings.get' ? reply : null
    activate(bad.host, { cli, env: w.env })
    deactivate()
    assert.match(await bad.handlers.reconcile(), /nothing changed/)
    assert.equal(knowledgeFlag(w.home), true, JSON.stringify(reply))
  }
  const empty = fakeHost({})
  activate(empty.host, { cli, env: w.env })
  deactivate()
  await empty.handlers.reconcile()
  assert.equal(knowledgeFlag(w.home), false)
})

// --- Module boundary --------------------------------------------------------

test('the knowledge module keeps a clean boundary and never imports SQLite statically', () => {
  const dir = fileURLToPath(new URL('../lib/knowledge/', import.meta.url))
  for (const file of readdirSync(dir)) {
    const source = readFileSync(join(dir, file), 'utf8')
    const imports = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    // node:sqlite is loaded only by the adapter's dynamic import, never statically.
    assert.equal(imports.includes('node:sqlite'), false, `${file} imports node:sqlite statically`)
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
  assert.match(await broken.handlers.reconcile(), /Settings unavailable \(settings unavailable\); nothing changed/)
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

test('the shared run-history adapter refuses a reply with no runs list instead of returning []', async () => {
  const responses = [{ runs: [] }, {}, { runs: 'x' }, [{ id: 'r' }], [null]]
  const cli = createOrca(async () => ({ stdout: JSON.stringify({ ok: true, result: responses.shift() }), stderr: '' }))
  assert.deepEqual(await cli.automationRuns('auto-a'), [])
  await assert.rejects(() => cli.automationRuns('auto-a'), /bad_response/)
  await assert.rejects(() => cli.automationRuns('auto-a'), /bad_response/)
  assert.deepEqual(await cli.automationRuns('auto-a'), [{ id: 'r' }])
  await assert.rejects(() => cli.automationRuns('auto-a'), /bad_response/)
})

// --- Review round 4 --------------------------------------------------------

test('an invalid settings reply refreshes no bot and changes nothing', async () => {
  const w = fakeWorld({ bot: 'Selectedbot' })
  const cli = fakeOrca()
  const first = fakeHost({ bots: w.bot })
  activate(first.host, { cli, env: w.env })
  deactivate()
  await first.handlers.reconcile()
  // An enrolled bot the owner did not select, with a stale runtime.
  const other = fakeWorld({ bot: 'Otherbot' })
  Object.assign(process.env, w.env)
  const otherHome = join(w.env.ORCA_GOALS_BOTS_ROOT, 'otherbot')
  mkdirSync(join(otherHome, 'mind'), { recursive: true })
  writeFileSync(join(otherHome, 'bot.json'), JSON.stringify({ id: OTHER_ID, name: 'Otherbot', agent: 'claude' }))
  writeFileSync(join(otherHome, 'mind/VERSION'), 'stale\n')
  for (const reply of [null, {}, { settings: null }, { settings: 'x' }]) {
    const bad = fakeHost({})
    const logs = []
    bad.host.log = line => logs.push(line)
    bad.host.host.call = async method => method === 'settings.get' ? reply : null
    const before = cli.calls.length
    activate(bad.host, { cli, env: w.env })
    deactivate()
    for (const command of ['reconcile', 'pause', 'resume', 'unenroll']) assert.match(await bad.handlers[command](), /nothing changed/, `${command} ${JSON.stringify(reply)}`)
    assert.equal(readFileSync(join(otherHome, 'mind/VERSION'), 'utf8'), 'stale\n')
    assert.equal(cli.calls.length, before)
    assert.ok(logs.some(line => /activation: settings unavailable/.test(line)))
    await assert.rejects(() => bad.requests['mind.run']({ bot: w.bot, job: 'dream' }), /settings/)
  }
  assert.ok(other)
})

test('a non-string knowledgeBots value is unreadable and changes nothing', async () => {
  for (const value of [['Testbot'], { Testbot: true }, 1, true]) assert.equal(flagFromSetting('Testbot', value), undefined, JSON.stringify(value))
  assert.equal(flagFromSetting('Testbot', ''), false)
  const w = fakeWorld()
  const orca = fakeOrca()
  const run = async settings => {
    const p = await plan({ bot: w.bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings })
    await apply(p, { orca, pluginRoot, now: new Date('2026-12-08T09:00:00') })
    return p.steps.filter(s => s.kind === 'record-knowledge').length
  }
  assert.equal(await run({ knowledgeBots: ['Testbot'] }), 0)
  assert.equal(knowledgeFlagState(w.home), 'missing')
  await run({ knowledgeBots: 'Testbot' })
  assert.equal(await run({ knowledgeBots: {} }), 0)
  assert.equal(knowledgeFlagState(w.home), 'on')
})

test('a Claude background chat needs its transcript too', async () => {
  const w = fakeWorld()
  const orca = fakeOrca({ chats: [{ id: 'chat-job-00001', title: 'orca-goals: dream' }] })
  const env = { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-job-00001', CLAUDE_CODE_SESSION_ID: 'sess-not-there' }
  const missing = await sessionFacts(w.home, env, { orca, bot: w.bot })
  assert.deepEqual([missing.id, missing.background], [null, false])
  assert.match(missing.reason, /Claude transcript check failed/)
  assert.deepEqual([(await sessionFacts(w.home, { ...env, CLAUDE_CODE_SESSION_ID: '' }, { orca, bot: w.bot })).id], [null])
  const job = fakeSession(w, { id: 'sess-dream-run2', title: 'orca-goals: dream' })
  const bound = await sessionFacts(w.home, { ...env, CLAUDE_CODE_SESSION_ID: job.id }, { orca, bot: w.bot })
  assert.deepEqual([bound.id, bound.background, bound.chat], ['chat-job-00001', true, false])
  // An ordinary transcript inside an Orca background chat is still background.
  const plainTranscript = fakeSession(w, { id: 'sess-plain-001' })
  const mixed = await sessionFacts(w.home, { ...env, CLAUDE_CODE_SESSION_ID: plainTranscript.id }, { orca, bot: w.bot })
  assert.deepEqual([mixed.id, mixed.background], ['chat-job-00001', true])
})

test('the scan deadline keeps the process alive and returns unknown for a hung adapter', async () => {
  const hostUrl = new URL('../lib/knowledge/host.mjs', import.meta.url).href
  const source = `import { runFacts } from ${JSON.stringify(hostUrl)}
const orca = { automationsRaw: () => new Promise(() => {}) }
const out = await runFacts({ ORCA_AGENT_SESSION_ID: 'chat-run-0001' }, 'bot-1', orca, { deadlineMs: 100 })
process.stdout.write(JSON.stringify(out))`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { env: { ...process.env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca' } })
  let out = ''
  child.stdout.on('data', d => (out += d))
  const code = await new Promise(resolve => child.on('close', resolve))
  assert.equal(code, 0)
  assert.equal(JSON.parse(out).state, 'unknown')
  assert.match(JSON.parse(out).reason, /exceeded/)
})

// --- Final review (Codex round 5 and Neon) ----------------------------------

test('(a) a transient settings failure keeps read-only task and feed reads working', async () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), 'copied-runtime')
  const cli = fakeOrca({ automations: [{ id: 'detail-job', name: 'orca-goals: dream', bot: { botId: BOT_ID }, enabled: true, rrule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=0' }] })
  cli.automationRuns = async () => null
  const ok = fakeHost({ bots: w.bot })
  activate(ok.host, { cli, env: w.env }); deactivate()
  await ok.requests['mind.overview']({ refreshMirrors: true })
  for (const failure of [async () => { throw new Error('settings unavailable') }, async () => null]) {
    const flaky = fakeHost({})
    flaky.host.host.call = async method => method === 'settings.get' ? failure() : null
    activate(flaky.host, { cli, env: w.env }); deactivate()
    assert.equal((await flaky.requests['mind.task.details']({ bot: w.bot, id: 'detail-job' })).historyAvailable, false)
    assert.ok(await flaky.requests['mind.feed.read']({ bot: w.bot }))
    // Actions stay strict.
    await assert.rejects(() => flaky.requests['mind.run']({ bot: w.bot, job: 'dream' }), /settings/)
    await assert.rejects(() => flaky.requests['mind.pause']({ bot: w.bot, paused: true }), /settings/)
  }
})

test('(b) an existing but unreadable Claude transcript never binds, background runs included', async () => {
  const w = fakeWorld()
  const orca = fakeOrca({ chats: [{ id: 'chat-job-00001', title: 'orca-goals: dream' }, { id: 'chat-open-0001', title: 'Home' }] })
  const projects = join(w.env.ORCA_GOALS_CLAUDE_PROJECTS)
  // A folder where the transcript should be.
  const folder = fakeSession(w, { id: 'sess-folder-01' })
  const { rmSync } = await import('node:fs')
  rmSync(folder.file); mkdirSync(folder.file)
  for (const sid of ['chat-job-00001', 'chat-open-0001']) {
    const facts = await sessionFacts(w.home, { ...w.env, ORCA_AGENT_SESSION_ID: sid, CLAUDE_CODE_SESSION_ID: folder.id }, { orca, bot: w.bot })
    assert.deepEqual([facts.id, facts.background, facts.chat], [null, false, false], sid)
    assert.match(facts.reason, /Claude transcript check failed/)
  }
  // An unreadable file (skipped when running as root, which ignores permissions).
  const locked = fakeSession(w, { id: 'sess-locked-01', title: 'orca-goals: dream' })
  chmodSync(locked.file, 0)
  try {
    let readable = true
    try { readFileSync(locked.file) } catch { readable = false }
    if (!readable) {
      const facts = await sessionFacts(w.home, { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-job-00001', CLAUDE_CODE_SESSION_ID: locked.id }, { orca, bot: w.bot })
      assert.deepEqual([facts.id, facts.background], [null, false])
    }
  } finally { chmodSync(locked.file, 0o644) }
  assert.ok(projects)
})

test('(c) a stale or other-session receipt never reports a provider change', () => {
  const stale = [
    receipt({ provider: 'codex', session_id: 'chat-0000bbbb' }),
    receipt({ provider: 'codex', expires_at: '2026-12-08T11:30:00Z' }),
    receipt({ provider: 'codex', operations: ['write'] }),
    receipt({ provider: 'codex', kind: 'run', run_id: 'run-9' }),
  ]
  const d = decide(chatFacts({ receipts: stale }), { operation: 'read' }, NOW)
  assert.equal(d.allowed, false)
  assert.doesNotMatch(d.reason, /provider changed/)
  // A verified private audience is not blocked by them either.
  assert.equal(decide(chatFacts({ receipts: stale, audience: { verified: true, kind: 'owner-private' } }), { operation: 'read' }, NOW).basis, 'audience')
  // An otherwise matching current receipt still reports the change.
  assert.match(decide(chatFacts({ receipts: [receipt({ provider: 'codex' })] }), { operation: 'read' }, NOW).reason, /provider changed/)
})

test('(d) chat reads share the fact deadline, and an unbound launch makes no Orca calls', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  const orca = fakeOrca()
  orca.botChatsRaw = () => new Promise(() => {})
  const started = Date.now()
  const facts = await sessionFacts(w.home, { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }, { orca, bot: w.bot, deadline: deadlineFor(50) })
  assert.match(facts.reason, /exceeded/)
  assert.ok(Date.now() - started < 1000)
  // A hung chat list through the host returns within its deadline.
  const host = orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }, orca, session: {}, deadlineMs: 50 })
  assert.equal((await host.facts()).session.id, null)
  // No calls at all when bot.json does not match the launch bot.
  const calls = []
  const counting = new Proxy({}, { get: (_, name) => (...args) => { calls.push(name); return new Promise(() => {}) } })
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'Otherbot', agent: 'codex' }))
  const unbound = await orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }, orca: counting, session: {} }).facts()
  assert.deepEqual([unbound.session.id, unbound.run.state, calls.length], [null, 'unknown', 0])
  // No further history pages are requested after the deadline passes.
  const slow = fakeOrca({ automations: [{ id: 'auto-a', bot: { botId: BOT_ID } }] })
  let pages = 0
  slow.automationRunsPage = async () => { pages++; const end = Date.now() + 40; while (Date.now() < end) {} return { runs: [], nextCursor: String(pages) } }
  assert.equal((await runFacts({ ORCA_AGENT_SESSION_ID: 'chat-run-0001' }, BOT_ID, slow, { deadlineMs: 100 })).state, 'unknown')
  assert.ok(pages <= 4, `pages ${pages}`)
})

test('(e) unknown and error results are retried; local facts are re-read per call', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  const orca = fakeOrca({ automations: [{ id: 'auto-a', bot: { botId: BOT_ID } }], chats: [{ id: 'chat-open-0001', title: 'Home' }] })
  orca.state.runs = {}
  orca.state.chatsError = 'cli down'
  let listFails = true
  const list = orca.automationsRaw.bind(orca)
  orca.automationsRaw = async () => { if (listFails) throw new Error('transient'); return list() }
  const session = {}
  const host = orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }, orca, session, clock: () => NOW })
  const first = await host.facts()
  assert.deepEqual([first.session.id, first.run.state], [null, 'unknown'])
  orca.state.chatsError = null; listFails = false
  const second = await host.facts()
  assert.deepEqual([second.session.id, second.run.state], ['chat-open-0001', 'none'])
  // Verified results are kept; local facts change immediately.
  const calls = orca.calls.length
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'copilot' }))
  const third = await host.facts()
  assert.equal(third.provider, 'copilot')
  assert.ok(orca.calls.length > calls, 'a provider change drops the verified cache')
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'Otherbot', agent: 'copilot' }))
  assert.equal((await host.facts()).launch.botId, null)
})

test('(f) a non-finite clock never passes the receipt time window', () => {
  for (const now of [new Date(NaN), null, 'today']) {
    const d = decide(chatFacts({ receipts: [receipt()] }), { operation: 'read' }, now)
    assert.equal(d.allowed, false)
    assert.match(d.reason, /current time unreadable/)
  }
})

test('(g) status shows a bot-relative store path and caps host error text', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  enable(w)
  const orca = fakeOrca()
  const huge = `${w.home} ${'x'.repeat(20000)}`
  orca.botChatsRaw = async () => { throw new Error(huge) }
  orca.automationsRaw = async () => { throw new Error(huge) }
  const out = await knowledgeStatus(orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'chat-open-0001' }, orca, session: {}, clock: () => NOW }))
  assert.equal(out.store.path, 'mind/knowledge')
  assert.ok(out.authority.session.reason.length < ERROR_CHARS + 100)
  assert.ok(out.authority.run.reason.length < ERROR_CHARS + 100)
  assert.ok(Buffer.byteLength(JSON.stringify(out)) < 8192)
  // Many receipt misses are summarized, not listed.
  const many = Array.from({ length: 50 }, (_, i) => receipt({ session_id: `chat-other-${String(i).padStart(4, '0')}` }))
  assert.ok(decide(chatFacts({ receipts: many }), { operation: 'read' }, NOW).reason.length < 400)
})

test('(h) the worker does not import the knowledge module', () => {
  const source = readFileSync(fileURLToPath(new URL('../worker.mjs', import.meta.url)), 'utf8')
  assert.equal(/lib\/knowledge\//.test(source), false)
})
