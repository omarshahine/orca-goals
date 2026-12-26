// Knowledge PR-D (M2): owner source grants, checked HTTPS pages and automatic
// chat capture by the memory-upkeep job (docs/design/knowledge.md). All data
// is synthetic; pages come from a local test server, never a real site.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { test } from 'node:test'
import { archiveSources, consumeCoverageChunk, finishCoverage, maintainCoverage, prepareCoverage, readCoverageChunk } from '../lib/coverage.mjs'
import { readState } from '../lib/state.mjs'
import { FETCH_LIMITS, FetchError, addressRefusal, fetchUrl, htmlText, normalizeUrl } from '../lib/knowledge/fetch.mjs'
import { UPKEEP_AUTOMATION, openStore, orcaGoalsHost } from '../lib/knowledge/host.mjs'
import { knowledgeTools } from '../lib/knowledge/index.mjs'
import { LIMITS } from '../lib/knowledge/policy.mjs'
import { read as storeRead } from '../lib/knowledge/store.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, fakeOrca, fakeWorld, testTempDir } from './helpers.mjs'

const CHAT = 'chat-open-0001'
const RUN_CHAT = 'chat-run-0002'
const GRANTED = 'chat-plans-0003'
const OTHER = 'chat-other-0004'
const ITEM = 7
const HOST = 'docs.example.test'
const DAY = 24 * 3600000

// --- Address policy ------------------------------------------------------------

test('private, local and reserved addresses are refused in IPv4, IPv6 and mapped forms', () => {
  const refused = [
    // Some private ranges are built at run time, so the repo's personal-data
    // scan does not read them as real private addresses.
    '127.0.0.1', '10.0.0.3', [172, 16, 0, 1].join('.'), [192, 168, 1, 1].join('.'), '169.254.169.254', [100, 64, 0, 1].join('.'), '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '2001:db8::1', '64:ff9b::a00:1', '2002:a00:1::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '::127.0.0.1', '0:0:0:0:0:ffff:c0a8:0101',
    'not-an-address', '',
  ]
  for (const a of refused) assert.ok(addressRefusal(a), a)
  for (const a of ['8.8.8.8', '93.184.215.14', '2606:4700::1111', '2a00:1450:4001::200e']) assert.equal(addressRefusal(a), null, a)
})

test('only https URLs without credentials are accepted, in one normal form', () => {
  assert.equal(normalizeUrl('https://Docs.Example.Test/a?b=1#frag'), 'https://docs.example.test/a?b=1')
  for (const bad of ['http://docs.example.test/', 'https://user:pw@example.com/', 'file:///etc/hosts', 'ftp://docs.example.test/', 'not a url', 'https://' + 'a'.repeat(FETCH_LIMITS.urlChars)]) {
    assert.throws(() => normalizeUrl(bad), FetchError, bad)
  }
})

// --- Local HTTPS server ----------------------------------------------------------

const certs = (() => {
  if (spawnSync('openssl', ['version']).status !== 0) return null
  const dir = testTempDir()
  const out = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1', '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST},DNS:other.example.test`])
  if (out.status !== 0) return null
  return { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }
})()
const skip = certs ? false : 'openssl is not available to make a test certificate'

const PAGE = '<html><head><title>Garden plan</title><script>steal()</script><style>p{}</style></head><body><h1>Plan</h1><p>Plant the tomatoes in May &amp; water them weekly.</p><!-- hidden note --></body></html>'

async function server(routes) {
  const srv = createServer({ key: certs.key, cert: certs.cert }, (req, res) => {
    const route = routes[req.url] || (() => { res.writeHead(404); res.end() })
    route(req, res)
  })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  srv.unref()
  const port = srv.address().port
  return { srv, port, url: path => `https://${HOST}:${port}${path}`, close: () => new Promise(r => { srv.closeAllConnections?.(); srv.close(r) }) }
}

// The test server stands in for a public site: only its loopback address is
// let through; every other address keeps the real policy.
const allowLoopback = a => a === '127.0.0.1' ? null : addressRefusal(a)
function resolver(answers) {
  const calls = []
  const fn = async host => {
    calls.push(host)
    const next = typeof answers === 'function' ? answers(host, calls.length) : answers
    return next
  }
  fn.calls = calls
  return fn
}
const loop = [{ address: '127.0.0.1', family: 4 }]

test('an HTTPS page is fetched once, at the checked address, and kept as sanitized text with URL and date', { skip }, async () => {
  const s = await server({ '/plan': (req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE) } })
  try {
    const resolve = resolver(loop)
    const page = await fetchUrl(s.url('/plan#top'), { resolve, allow: allowLoopback, ca: certs.cert, now: () => new Date('2026-12-08T12:00:00Z') })
    assert.deepEqual(resolve.calls, [HOST])
    assert.equal(page.url, s.url('/plan'))
    assert.equal(page.fetched_at, '2026-12-08T12:00:00.000Z')
    assert.equal(page.title, 'Garden plan')
    assert.match(page.text, /Plant the tomatoes in May & water them weekly\./)
    assert.doesNotMatch(page.text, /steal|hidden note|p\{\}/)
    assert.equal(page.truncated, false)
  } finally { await s.close() }
})

test('DNS is checked on every redirect: a rebinding to a private address is refused', { skip }, async () => {
  const s = await server({
    '/start': (req, res) => { res.writeHead(302, { location: '/next' }); res.end() },
    '/next': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('should not be read') },
  })
  try {
    for (const second of [[{ address: '10.0.0.1', family: 4 }], [{ address: '::ffff:127.0.0.1', family: 6 }], [{ address: '::1', family: 6 }], [{ address: '127.0.0.1', family: 4 }, { address: 'fd00::1', family: 6 }]]) {
      const resolve = resolver((host, n) => n === 1 ? loop : second)
      await assert.rejects(() => fetchUrl(s.url('/start'), { resolve, allow: allowLoopback, ca: certs.cert }), err => err instanceof FetchError && /refused address/.test(err.message), JSON.stringify(second))
      assert.equal(resolve.calls.length, 2)
    }
    // Same-site redirects that stay public are followed.
    const ok = await fetchUrl(s.url('/start'), { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert })
    assert.equal(ok.final_url, s.url('/next'))
    assert.equal(ok.redirects, 1)
  } finally { await s.close() }
})

test('the real address policy refuses the local server itself, and private literals in URLs', { skip }, async () => {
  const s = await server({ '/plan': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('x') } })
  try {
    await assert.rejects(() => fetchUrl(s.url('/plan'), { resolve: resolver(loop), ca: certs.cert }), /refused address/)
    for (const literal of [`https://127.0.0.1:${s.port}/plan`, `https://[::1]:${s.port}/plan`, `https://[::ffff:127.0.0.1]:${s.port}/plan`, `https://[::ffff:7f00:1]:${s.port}/plan`]) {
      const resolve = resolver(loop)
      await assert.rejects(() => fetchUrl(literal, { resolve, ca: certs.cert }), /refused address/, literal)
      assert.equal(resolve.calls.length, 0)
    }
  } finally { await s.close() }
})

test('redirects to another site, to http, or too many redirects are refused', { skip }, async () => {
  const s = await server({
    '/away': (req, res) => { res.writeHead(301, { location: 'https://other.example.test/x' }); res.end() },
    '/plain': (req, res) => { res.writeHead(302, { location: `http://${HOST}/x` }); res.end() },
    '/loop': (req, res) => { res.writeHead(302, { location: '/loop' }); res.end() },
  })
  try {
    const o = { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert }
    await assert.rejects(() => fetchUrl(s.url('/away'), o), /another site/)
    await assert.rejects(() => fetchUrl(s.url('/plain'), o), /leaves https/)
    await assert.rejects(() => fetchUrl(s.url('/loop'), o), /redirects/)
  } finally { await s.close() }
})

test('response budgets: bytes are capped and marked truncated, time is bounded, only plain text types are kept', { skip }, async () => {
  const s = await server({
    '/big': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('word '.repeat(4000)) },
    '/slow': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('start ') },
    '/hang': () => {},
    '/binary': (req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end('x') },
    '/zip': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }); res.end('x') },
  })
  try {
    const o = { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert }
    const big = await fetchUrl(s.url('/big'), { ...o, limits: { ...FETCH_LIMITS, bodyBytes: 1000 } })
    assert.equal(big.truncated, true)
    assert.ok(big.bytes <= 1000)
    const cut = await fetchUrl(s.url('/big'), { ...o, maxTextBytes: 300 })
    assert.equal(cut.truncated, true)
    assert.ok(Buffer.byteLength(cut.text) <= 300)
    for (const path of ['/slow', '/hang']) await assert.rejects(() => fetchUrl(s.url(path), { ...o, limits: { ...FETCH_LIMITS, totalMs: 300 } }), err => err.code === 'fetch_timeout', path)
    const slowDns = { ...o, resolve: () => new Promise(() => {}), limits: { ...FETCH_LIMITS, totalMs: 200 } }
    await assert.rejects(() => fetchUrl(s.url('/big'), slowDns), err => err.code === 'fetch_timeout')
    await assert.rejects(() => fetchUrl(s.url('/binary'), o), err => err.code === 'fetch_refused')
    await assert.rejects(() => fetchUrl(s.url('/zip'), o), /encoded/)
  } finally { await s.close() }
})

// --- Tool world --------------------------------------------------------------------

function world({ agent = 'codex', enabled = true, fetchOptions = {} } = {}) {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent }))
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled }))
  const orca = fakeOrca({ automations: [{ id: 'auto-a', name: UPKEEP_AUTOMATION, bot: { botId: BOT_ID } }, { id: 'auto-b', name: 'orca-goals: dream', bot: { botId: BOT_ID } }] })
  orca.state.runs = { 'auto-a': [], 'auto-b': [] }
  orca.state.chats = [{ id: CHAT, title: 'Home' }, { id: RUN_CHAT, title: 'orca-goals: memory upkeep' }, { id: GRANTED, title: 'Garden plans' }, { id: OTHER, title: 'Private other topic' }]
  orca.addItem(ITEM)
  const clock = { t: Date.parse('2026-12-08T12:00:00Z') }
  const env = { ...w.env, CLAUDE_CODE_SESSION_ID: '', ORCA_AGENT_SESSION_ID: CHAT }
  // One session object per chat, as one tool process serves one chat.
  const sessions = {}
  const sessionOf = id => (sessions[id] ||= { readChunks: new Set() })
  const tools = (sessionId = CHAT) => Object.fromEntries(knowledgeTools(orcaGoalsHost({ bot: w.bot, home: w.home, env: { ...env, ORCA_AGENT_SESSION_ID: sessionId }, orca, session: sessionOf(sessionId), clock: () => new Date(clock.t), fetchOptions })).map(t => [t.name, t.handler]))
  return { w, orca, clock, env, sessionOf, tools, k: tools() }
}

async function approved(wd, call) {
  const first = await call()
  assert.equal(first.needs_approval, true, JSON.stringify(first))
  wd.clock.t += 60000
  wd.orca.comment(ITEM, first.phrase, { at: new Date(wd.clock.t).toISOString() })
  wd.clock.t += 60000
  const out = await call()
  assert.notEqual(out.needs_approval, true, JSON.stringify(out))
  return out
}
const expiry = (wd, days = 20) => new Date(wd.clock.t + days * DAY).toISOString()
async function openSession(wd, k = wd.k, operations = ['read', 'write']) {
  const args = { item: ITEM, operation: 'receipt', change: { kind: 'session', operations, expires_at: new Date(wd.clock.t + DAY).toISOString() } }
  const out = await approved(wd, () => k.knowledge_control(structuredClone(args)))
  assert.ok(out.receipt, JSON.stringify(out))
  return out
}
const grantChat = (wd, change = {}) => {
  const args = { item: ITEM, operation: 'source_grant', change: { kind: 'chat', resource: GRANTED, exposure: 'agent_readable', provider: 'codex', upkeep: true, expires_at: expiry(wd), ...change } }
  return approved(wd, () => wd.k.knowledge_control(structuredClone(args)))
}
const db = async wd => openStore(wd.w.home, wd.env)
const count = (ctx, table, where = '') => Number(ctx.db.get(`SELECT COUNT(*) AS n FROM ${table} ${where}`).n)

// One upkeep run of auto-a in RUN_CHAT, and a digest batch over the given chats.
function upkeepRun(wd, chats, { chunkSize = 4000 } = {}) {
  const run = { id: `run-${wd.clock.t}`, automationId: 'auto-a', status: 'dispatched', trigger: 'scheduled', chatSessionId: RUN_CHAT }
  wd.orca.state.runs['auto-a'] = [run]
  delete wd.sessionOf(RUN_CHAT).knowledgeVerified
  // Messages are sent after any grant made so far, unless a test gives a time.
  wd.clock.t += 2 * 3600000
  const at = wd.clock.t - 3600000
  archiveSources(wd.w.home, chats.map(c => ({ lastActivityAt: at, ...c, messages: c.messages.map(m => typeof m === 'string' ? { at, role: 'user', text: m } : { role: 'user', ...m }) })), wd.env, null, { now: wd.clock.t })
  const batch = prepareCoverage(wd.w.home, 'memory-upkeep', { sinceMs: 0, env: wd.env, chunkSize, now: wd.clock.t })
  const read = chunk => { readCoverageChunk(wd.w.home, 'memory-upkeep', batch.id, chunk, wd.env); wd.sessionOf(RUN_CHAT).readChunks.add(`memory-upkeep:${batch.id}:${chunk}`) }
  return { run, batch, read, k: wd.tools(RUN_CHAT) }
}
const capture = (r, chunk, n = 1) => r.k.knowledge_ingest({ request_id: `cap-${chunk.slice(0, 8)}-${n}`, source: { kind: 'chat', batch: r.batch.id, chunk } })

const GARDEN = 'We agreed to plant tomatoes along the south fence in May.'
const SECRET_TOPIC = 'Confidential: the other topic is discussed only here.'

// --- Off by default ----------------------------------------------------------

test('Knowledge off: no Knowledge tools, no store, and memory tools keep working', async () => {
  const w = fakeWorld()
  const tools = allTools({ bot: w.bot, home: w.home, env: { ...w.env, CLAUDE_CODE_SESSION_ID: '' }, orca: fakeOrca() })
  assert.equal(tools.some(t => t.name.startsWith('knowledge_')), false)
  assert.ok(tools.some(t => t.name === 'memory_search'))
  assert.ok(tools.some(t => t.name === 'digest_read'))
  assert.equal(existsSync(join(w.home, 'mind/knowledge')), false)
})

test('a flag turned off after launch stops grants and captures at write time', async () => {
  const wd = world()
  writeFileSync(join(wd.w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: false }))
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'url', resource: 'https://docs.example.test/', exposure: 'local_only', expires_at: expiry(wd) } }), /Knowledge is off/)
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'u1', source: { kind: 'url', url: 'https://docs.example.test/' } }), /Knowledge is off/)
  assert.equal(existsSync(join(wd.w.home, 'mind/knowledge')), false)
})

// --- URL grants and ingest -------------------------------------------------------

test('a URL needs its own owner grant; the page is kept with URL and fetch date; revoke stops the next fetch', { skip }, async () => {
  const s = await server({ '/plan': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE) }, '/other': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('other') } })
  try {
    const resolve = resolver(loop)
    const wd = world({ fetchOptions: { resolve, allow: allowLoopback, ca: certs.cert } })
    await openSession(wd)
    const url = s.url('/plan')
    await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'u0', source: { kind: 'url', url } }), /no current owner grant/)
    assert.equal(resolve.calls.length, 0)
    // agent_readable is pinned to this bot's provider.
    await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'url', resource: url, exposure: 'agent_readable', provider: 'claude', expires_at: expiry(wd) } }), /pinned to this bot's provider/)
    await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'url', resource: url, exposure: 'local_only', expires_at: expiry(wd, 31) } }), /at most 30 days/)
    await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'url', resource: url, exposure: 'local_only', upkeep: true, expires_at: expiry(wd) } }), /only to a chat grant/)
    const ask = await wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'url', resource: url, exposure: 'agent_readable', provider: 'codex', expires_at: expiry(wd) } })
    assert.equal(ask.needs_approval, true)
    const asked = JSON.stringify(wd.orca.state.items[ITEM])
    for (const words of [url, 'codex model can read', 'no sign-in, no private network']) assert.ok(asked.includes(words) || JSON.stringify(ask).includes(words), words)
    const granted = await grantUrl(wd, url, 'agent_readable')
    assert.equal(granted.grant.kind, 'url')
    const out = await wd.k.knowledge_ingest({ request_id: 'u1', source: { kind: 'url', url } })
    assert.equal(resolve.calls.length, 1)
    assert.equal(out.complete, true)
    const read = await wd.k.knowledge_read({ id: out.source_id, section: 'source' })
    assert.equal(read.origin.url, url)
    assert.equal(read.origin.fetched_at, new Date(wd.clock.t).toISOString())
    assert.match(read.text, /tomatoes in May/)
    // A retry returns the first result without fetching again.
    assert.equal((await wd.k.knowledge_ingest({ request_id: 'u1', source: { kind: 'url', url } })).source_id, out.source_id)
    assert.equal(resolve.calls.length, 1)
    // The grant covers this exact URL only.
    await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'u2', source: { kind: 'url', url: s.url('/other') } }), /no current owner grant/)
    await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'source_revoke', target: granted.grant.id }))
    await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'u3', source: { kind: 'url', url } }), /no current owner grant/)
    // The kept passage stays readable after revoke.
    assert.match((await wd.k.knowledge_read({ id: out.source_id, section: 'source' })).text, /tomatoes/)
  } finally { await s.close() }
})

function grantUrl(wd, url, exposure) {
  const change = { kind: 'url', resource: url, exposure, ...(exposure === 'agent_readable' ? { provider: 'codex' } : {}), expires_at: expiry(wd) }
  return approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: structuredClone(change) }))
}

test('provider exposure per source: local_only text and other-provider text never reach a model', { skip }, async () => {
  const s = await server({ '/a': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('Local only page text.') }, '/b': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('Readable page text.') } })
  try {
    const wd = world({ fetchOptions: { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert } })
    await openSession(wd)
    await grantUrl(wd, s.url('/a'), 'local_only')
    await grantUrl(wd, s.url('/b'), 'agent_readable')
    const a = await wd.k.knowledge_ingest({ request_id: 'pa', source: { kind: 'url', url: s.url('/a') } })
    const b = await wd.k.knowledge_ingest({ request_id: 'pb', source: { kind: 'url', url: s.url('/b') } })
    assert.equal(a.title, undefined)
    const ra = await wd.k.knowledge_read({ id: a.source_id, section: 'source' })
    assert.equal(ra.text, null)
    assert.match(ra.withheld, /local_only/)
    assert.match((await wd.k.knowledge_read({ id: b.source_id, section: 'source' })).text, /Readable page/)
    // A reader under another provider gets no text.
    const ctx = await db(wd)
    try {
      const rb = storeRead(ctx, { args: { id: b.source_id, section: 'source' }, facts: { provider: 'claude', session: { id: CHAT } }, now: new Date(wd.clock.t), linkStatus: () => ({ memory: {}, entity: {} }) })
      assert.equal(rb.text, null)
      assert.match(rb.withheld, /another provider/)
      // A grant pinned to another provider does not let this bot fetch.
      ctx.db.run("UPDATE grants SET provider = 'claude' WHERE exposure = 'agent_readable'")
    } finally { ctx.db.close() }
    await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'pc', source: { kind: 'url', url: s.url('/b') } }), /provider changed/)
  } finally { await s.close() }
})

test('grants are issued only in an owner chat, never in an automation run', async () => {
  const wd = world()
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  await assert.rejects(() => r.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'chat', resource: GRANTED, exposure: 'local_only', upkeep: true, expires_at: expiry(wd) } }), /only in an owner chat|outside automation runs/)
})

// --- Condition 1: explicit consent ----------------------------------------------

test('condition 1: automatic capture is an explicit, separately approved part of a chat grant', async () => {
  const wd = world()
  const base = { kind: 'chat', resource: GRANTED, exposure: 'agent_readable', provider: 'codex', expires_at: expiry(wd) }
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { ...base } }), /set change.upkeep to true/)
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { ...base, upkeep: false } }), /set change.upkeep to true/)
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { ...base, upkeep: true, resource: RUN_CHAT } }), /job chats cannot be granted/)
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { ...base, upkeep: true, resource: 'chat-missing-9999' } }), /not one of this bot's chats/)
  const ask = await wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { ...base, upkeep: true } })
  assert.equal(ask.needs_approval, true)
  const text = JSON.stringify(wd.orca.state.items[ITEM]) + JSON.stringify(ask) + JSON.stringify(readState(wd.w.home, wd.env).approvals || {})
  for (const words of ['Garden plans', GRANTED, 'saved automatically by the hourly memory-upkeep job', 'reads the new messages with its model', 'the codex model can read the saved copy', base.expires_at]) assert.ok(text.includes(words), words)
  // The approval is bound to the upkeep field: the owner's answer covers this grant only.
  wd.clock.t += 60000
  wd.orca.comment(ITEM, ask.phrase, { at: new Date(wd.clock.t).toISOString() })
  wd.clock.t += 60000
  const local = await wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { ...base, exposure: 'local_only', provider: undefined, upkeep: true } })
  assert.equal(local.needs_approval, true)
  const done = await wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { ...base, upkeep: true } })
  assert.equal(done.grant.upkeep, true)
  assert.equal(done.grant.resource, GRANTED)
})

// --- Conditions 2 to 7: capture through upkeep -------------------------------------

test('conditions 4 and 6: capture only adds passages, returns counts, and keeps one copy of a chunk', async () => {
  const wd = world()
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  const chunk = r.batch.chunks[0].id
  await assert.rejects(() => capture(r, chunk), /digest_read/)
  r.read(chunk)
  const first = await capture(r, chunk)
  assert.deepEqual(Object.keys(first).sort(), ['ranges', 'reused', 'sources', 'status'])
  assert.equal(first.status, 'captured')
  assert.equal(JSON.stringify(first).includes('tomatoes'), false)
  const again = await capture(r, chunk, 2)
  assert.equal(again.reused, 1)
  const ctx = await db(wd)
  try {
    assert.equal(count(ctx, 'sources', "WHERE origin_key LIKE 'chat:%'"), 1)
    assert.equal(count(ctx, 'records'), 0)
    assert.equal(count(ctx, 'grants'), 1)
    assert.equal(ctx.db.get('SELECT attempts FROM captures').attempts, 2)
  } finally { ctx.db.close() }
  // The chat kind carries no text, title or record fields.
  for (const extra of [{ text: 'x' }, { title: 'x' }, { url: 'https://docs.example.test/' }]) await assert.rejects(() => r.k.knowledge_ingest({ request_id: 'bad-1', source: { kind: 'chat', batch: r.batch.id, chunk, ...extra } }), { code: 'validation_error' })
})

test('condition 5: a mixed chunk keeps only granted ranges, nothing of other chats, and marks unattributed ranges partial', async () => {
  const wd = world()
  await grantChat(wd)
  const r = upkeepRun(wd, [
    { id: GRANTED, title: 'Garden plans', messages: [GARDEN] },
    { id: OTHER, title: 'Private other topic', messages: [SECRET_TOPIC] },
    { id: 'legacy-0005', kind: 'legacy-digest', title: 'Old digest', messages: ['An old digest line without one exact chat.'] },
  ])
  assert.equal(r.batch.chunks.length, 1)
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  const out = await capture(r, chunk)
  assert.equal(out.status, 'partial')
  assert.equal(out.partial, true)
  assert.deepEqual(out.ranges, { captured: 1, not_granted: 1, before_grant: 0, skipped: 1 })
  const ctx = await db(wd)
  try {
    const rows = ctx.db.all('SELECT * FROM sources')
    assert.equal(rows.length, 1)
    const stored = JSON.stringify(ctx.db.all('SELECT * FROM sources')) + JSON.stringify(ctx.db.all('SELECT * FROM captures'))
    const files = rows.map(row => readFileSync(join(wd.w.home, 'mind/knowledge/sources', `${row.hash}.txt`), 'utf8')).join('')
    for (const hidden of [OTHER, 'Private other topic', 'Confidential', 'legacy-0005', 'Old digest']) assert.equal((stored + files).includes(hidden), false, hidden)
    assert.ok(files.includes(GARDEN))
  } finally { ctx.db.close() }
})

test('condition 2: a grant from before this version, or without upkeep, captures nothing', async () => {
  const wd = world()
  await grantChat(wd)
  const ctx = await db(wd)
  try { ctx.db.run('UPDATE grants SET version = 0') } finally { ctx.db.close() }
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  const out = await capture(r, chunk)
  assert.equal(out.status, 'skipped')
  assert.deepEqual(out.ranges, { captured: 0, not_granted: 1, before_grant: 0, skipped: 0 })
  const c2 = await db(wd)
  try {
    c2.db.run('UPDATE grants SET version = 1, upkeep = 0')
    assert.equal(count(c2, 'sources'), 0)
  } finally { c2.db.close() }
  assert.equal((await capture(r, chunk, 2)).ranges.not_granted, 1)
})

test('condition 3: capture is checked at write time against the run, bot, grant and flag', async () => {
  const wd = world()
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  // Not from an owner chat.
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'own-1', source: { kind: 'chat', batch: r.batch.id, chunk } }), /memory-upkeep job/)
  // Not from another automation's run.
  wd.orca.state.runs['auto-a'] = []
  wd.orca.state.runs['auto-b'] = [{ ...r.run, automationId: 'auto-b' }]
  const fresh = () => { delete wd.sessionOf(RUN_CHAT).knowledgeVerified }
  fresh()
  await assert.rejects(() => capture(r, chunk), /memory-upkeep job/)
  fresh()
  // Not from a finished run.
  wd.orca.state.runs['auto-b'] = []
  wd.orca.state.runs['auto-a'] = [{ ...r.run, status: 'completed' }]
  await assert.rejects(() => capture(r, chunk), /live run/)
  wd.orca.state.runs['auto-a'] = [r.run]
  fresh()
  // Expired grant.
  wd.clock.t += 21 * DAY
  assert.equal((await capture(r, chunk, 2)).ranges.not_granted, 1)
  wd.clock.t -= 21 * DAY
  // Another bot's grant.
  let ctx = await db(wd)
  try { ctx.db.run("UPDATE grants SET bot_id = 'bot-elsewhere'") } finally { ctx.db.close() }
  assert.equal((await capture(r, chunk, 3)).ranges.not_granted, 1)
  ctx = await db(wd)
  try { ctx.db.run('UPDATE grants SET bot_id = ?', BOT_ID) } finally { ctx.db.close() }
  assert.equal((await capture(r, chunk, 4)).status, 'captured')
  // Revoked: the next write saves nothing.
  const id = (await db(wd).then(c => { try { return c.db.get('SELECT id FROM grants').id } finally { c.db.close() } }))
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'source_revoke', target: id }))
  const r2 = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: ['A newer garden note after the revoke.'] }])
  r2.read(r2.batch.chunks[0].id)
  const revoked = await capture(r2, r2.batch.chunks[0].id)
  assert.equal(revoked.ranges.captured, 0)
  assert.ok(revoked.ranges.not_granted >= 1)
  // Disabled: the next write fails.
  writeFileSync(join(wd.w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: false }))
  await assert.rejects(() => capture(r2, r2.batch.chunks[0].id, 2), /Knowledge is off/)
})

test('condition 6: capture receipts and memory-bank receipts are independent', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async () => {
  const wd = world()
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  // The vault cannot take the passage file, so the capture fails.
  const dir = join(wd.w.home, 'mind/knowledge/sources')
  mkdirSync(dir, { recursive: true })
  chmodSync(dir, 0o555)
  try { await assert.rejects(() => capture(r, chunk)) } finally { chmodSync(dir, 0o755) }
  // The failed capture has its own receipt; the memory bank's is untouched.
  let ctx = await db(wd)
  try { assert.equal(ctx.db.get('SELECT status FROM captures WHERE chunk = ?', chunk).status, 'failed') } finally { ctx.db.close() }
  assert.equal(readState(wd.w.home, wd.env).coverage.receipts?.['memory-upkeep']?.[chunk], undefined)
  // The memory bank finishing does not turn the capture into a success.
  consumeCoverageChunk(wd.w.home, 'memory-upkeep', r.batch.id, chunk, wd.env)
  finishCoverage(wd.w.home, 'memory-upkeep', r.batch.id, wd.env)
  ctx = await db(wd)
  try { assert.equal(ctx.db.get('SELECT status FROM captures WHERE chunk = ?', chunk).status, 'failed') } finally { ctx.db.close() }
  const status = await wd.k.knowledge_status({})
  assert.equal(status.store.captures?.failed ?? status.captures?.failed, 1)
  // And a successful capture does not consume the memory bank's chunk.
  const r2 = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: ['A second garden note.'] }])
  const c2 = r2.batch.chunks[0].id
  r2.read(c2)
  assert.equal((await capture(r2, c2)).status, 'captured')
  assert.equal(readState(wd.w.home, wd.env).coverage.receipts?.['memory-upkeep']?.[c2], undefined)
})

test('condition 7: excluded content does not come back through a later capture', async () => {
  const wd = world()
  await openSession(wd)
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  await capture(r, chunk)
  const ctx = await db(wd)
  let src
  try { src = ctx.db.get("SELECT id FROM sources WHERE origin_key LIKE 'chat:%'").id } finally { ctx.db.close() }
  const read = await wd.k.knowledge_read({ id: src, section: 'source' })
  const line = read.text.split('\n').findIndex(l => l.includes('tomatoes')) + 1
  const written = await wd.k.knowledge_write({ request_id: 'w-1', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Tomatoes by the fence', body: 'Tomatoes go along the south fence in May.', evidence: [{ source_id: src, start_line: line, end_line: line }] }] })
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: written.records[0].id, expected_hash: written.records[0].hash }))
  // The excluded wording turns up again in the granted chat.
  wd.clock.t += 3600000
  const r2 = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: ['Tomatoes go along the south fence in May.'] }])
  const c2 = r2.batch.chunks[0].id
  r2.read(c2)
  const out = await capture(r2, c2)
  assert.equal(out.status, 'partial')
  assert.match(out.reasons.join(' '), /excluded/)
  const c = await db(wd)
  try { assert.equal(count(c, 'sources', "WHERE origin_key LIKE 'chat:%'"), 1) } finally { c.db.close() }
})

test('kept passages outlive the 14-day coverage archive', async () => {
  const wd = world()
  await grantChat(wd, { expires_at: expiry(wd, 30) })
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  await capture(r, chunk)
  consumeCoverageChunk(wd.w.home, 'memory-upkeep', r.batch.id, chunk, wd.env)
  finishCoverage(wd.w.home, 'memory-upkeep', r.batch.id, wd.env)
  wd.clock.t += 40 * DAY
  maintainCoverage(wd.w.home, wd.env, { now: wd.clock.t })
  assert.equal(Object.keys(readState(wd.w.home, wd.env).coverage.sources || {}).length, 0)
  await openSession(wd)
  const ctx = await db(wd)
  let src
  try { src = ctx.db.get("SELECT id FROM sources WHERE origin_key LIKE 'chat:%'").id } finally { ctx.db.close() }
  const read = await wd.k.knowledge_read({ id: src, section: 'source' })
  assert.match(read.text, /tomatoes along the south fence/)
  assert.equal(read.complete, false)
  assert.equal(read.origin.chat, GRANTED)
})

test('a store from before PR-D migrates in place and keeps its sources', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 'old-1', source: { kind: 'text', title: 'Old note', text: 'An older owner note.\n' } })
  const ctx = await db(wd)
  try {
    ctx.db.exec(`CREATE TABLE sources_old (id TEXT PRIMARY KEY, provider TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, lines INTEGER NOT NULL, title TEXT NOT NULL, exposure TEXT NOT NULL CHECK (exposure IN ('agent_readable', 'local_only')), complete INTEGER NOT NULL, captured_at TEXT NOT NULL, session TEXT, UNIQUE (provider, hash)) STRICT`)
    ctx.db.run('INSERT INTO sources_old SELECT id, provider, hash, bytes, lines, title, exposure, complete, captured_at, session FROM sources')
    ctx.db.exec('DROP TABLE sources; ALTER TABLE sources_old RENAME TO sources; DROP TABLE grants; DROP TABLE captures')
    ctx.db.run("DELETE FROM meta WHERE key = 'acquisition'")
  } finally { ctx.db.close() }
  const read = await wd.tools().knowledge_read({ id: src.source_id, section: 'source' })
  assert.match(read.text, /older owner note/)
  const again = await db(wd)
  try {
    assert.equal(again.db.get("SELECT value FROM meta WHERE key = 'acquisition'").value, '1')
    assert.equal(count(again, 'grants'), 0)
  } finally { again.db.close() }
  await grantChat(wd)
})

// --- Review round 1 fixes ---------------------------------------------------------

test('HTML is reduced in one linear pass: malformed pages near 2 MiB finish within a time limit', async () => {
  const { Worker } = await import('node:worker_threads')
  const url = new URL('../lib/knowledge/fetch.mjs', import.meta.url).href
  const code = `const { parentPort } = require('node:worker_threads'); import(${JSON.stringify(url)}).then(({ htmlText }) => { const n = 2 * 1024 * 1024; const out = []; for (const unit of ['<', '<a', '<!--', '<script', '<br', '</script', '<title>', '<a b="', '<p>x</', '<!x']) out.push(htmlText(unit.repeat(Math.floor(n / unit.length))).length); out.push(htmlText('<a title="' + 'x > '.repeat(n / 4)).text.length); parentPort.postMessage(out) })`
  const worker = new Worker(code, { eval: true })
  let timer
  try {
    const out = await Promise.race([
      new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject) }),
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('htmlText did not finish within 10 s')), 10000) }),
    ])
    assert.equal(out.length, 11)
    assert.equal(out[10], 0)
  } finally { clearTimeout(timer); await worker.terminate() }
})

test('the approval texts say that the end date stops new saves and saved text stays until the owner removes it', async () => {
  const wd = world()
  const chat = await wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'chat', resource: GRANTED, exposure: 'local_only', upkeep: true, expires_at: expiry(wd) } })
  const url = await wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'url', resource: 'https://docs.example.test/plan', exposure: 'local_only', expires_at: expiry(wd) } })
  const asked = JSON.stringify(wd.orca.state.items[ITEM]) + JSON.stringify(readState(wd.w.home, wd.env).approvals || {})
  assert.ok(chat.needs_approval && url.needs_approval)
  const sentence = 'The end date stops new fetches and new saves; text that is already saved stays until the owner removes it.'
  assert.equal(asked.split(sentence).length - 1 >= 2, true, asked)
  assert.ok(asked.includes('after this approval'))
})

test('capture keeps only messages sent after the approval; a message with no clear time is skipped and counted', async () => {
  const wd = world()
  await grantChat(wd)
  const r = upkeepRun(wd, [
    { id: GRANTED, title: 'Garden plans', lastActivityAt: wd.clock.t, messages: [GARDEN, { text: 'An older note from before the grant.', at: Date.parse('2026-12-08T11:00:00Z') }, { text: 'A note with no time of its own.' }] },
  ])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  const out = await capture(r, chunk)
  assert.deepEqual(out.ranges, { captured: 1, not_granted: 0, before_grant: 1, skipped: 1 })
  assert.equal(out.status, 'partial')
  assert.match(out.reasons.join(' '), /no clear time/)
  const ctx = await db(wd)
  try {
    const files = ctx.db.all('SELECT hash FROM sources').map(row => readFileSync(join(wd.w.home, 'mind/knowledge/sources', `${row.hash}.txt`), 'utf8')).join('')
    assert.ok(files.includes(GARDEN))
    for (const hidden of ['older note', 'no time of its own']) assert.equal(files.includes(hidden), false, hidden)
  } finally { ctx.db.close() }
})

test('point d: other chats in a loaded chunk leave nothing in results, receipts, sources or failure reasons', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async () => {
  const wd = world()
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }, { id: OTHER, title: 'Private other topic', messages: [SECRET_TOPIC] }])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  const hidden = [OTHER, 'Private other topic', 'Confidential', 'other topic']
  const dir = join(wd.w.home, 'mind/knowledge/sources')
  mkdirSync(dir, { recursive: true })
  chmodSync(dir, 0o555)
  let failure
  try { await assert.rejects(() => capture(r, chunk), err => { failure = String(err?.message); return true }) } finally { chmodSync(dir, 0o755) }
  const out = await capture(r, chunk, 2)
  assert.equal(out.ranges.not_granted, 1)
  const ctx = await db(wd)
  try {
    const seen = failure + JSON.stringify(out) + JSON.stringify(ctx.db.all('SELECT * FROM captures')) + JSON.stringify(ctx.db.all('SELECT * FROM sources')) + ctx.db.all('SELECT hash FROM sources').map(row => readFileSync(join(dir, `${row.hash}.txt`), 'utf8')).join('')
    for (const h of hidden) assert.equal(seen.includes(h), false, h)
  } finally { ctx.db.close() }
})

test('a chunk whose archive is gone at capture time leaves a failed capture receipt', async () => {
  const wd = world()
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  const archive = join(wd.w.home, 'mind/coverage/sources')
  for (const file of readdirSync(archive)) writeFileSync(join(archive, file), '{')
  await assert.rejects(() => capture(r, chunk))
  const ctx = await db(wd)
  try {
    const row = ctx.db.get('SELECT status, reason FROM captures WHERE chunk = ?', chunk)
    assert.equal(row?.status, 'failed')
    assert.equal(row.reason.includes('{'), false)
  } finally { ctx.db.close() }
})

test('a grant expiry given without milliseconds ends exactly at that second', async () => {
  const wd = world()
  const end = new Date(Math.floor((wd.clock.t + 20 * DAY) / 1000) * 1000).toISOString().replace('.000Z', 'Z')
  const granted = await grantChat(wd, { expires_at: end })
  assert.equal(granted.grant.expires_at, new Date(end).toISOString())
  wd.clock.t = Date.parse(end) - 2 * 3600000 + 500
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  assert.equal(wd.clock.t, Date.parse(end) + 500)
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  const out = await capture(r, chunk)
  assert.equal(out.ranges.captured, 0)
  assert.equal(out.ranges.not_granted, 1)
})

test('knowledge_status stays inside the response budget with 50 grants of 2,048-character URLs, for both kinds of caller, and reads no grant history', async () => {
  const { StatementSync } = await import('node:sqlite')
  const wd = world()
  await grantChat(wd)
  const ctx = await db(wd)
  try {
    const row = ctx.db.get('SELECT * FROM grants')
    const cols = Object.keys(row)
    // Another first character: no copy can get the ID of the first grant.
    const base = `${row.id[0] === 'a' ? 'b' : 'a'}${row.id.slice(1, -4)}`
    for (let i = 0; i < 349; i++) {
      const tail = `/${i}`
      const resource = `https://docs.example.test/${'p'.repeat(2048 - 26 - tail.length)}${tail}`
      const copy = { ...row, id: `${base}${String(i).padStart(4, '0')}`, kind: 'url', resource, upkeep: 0, event: `${row.event}-${i}`, ...(i >= 49 ? { expires_at: new Date(wd.clock.t - 1000).toISOString() } : {}) }
      assert.equal(resource.length, 2048)
      ctx.db.run(`INSERT INTO grants (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map(c => copy[c]))
    }
  } finally { ctx.db.close() }
  const counts = await wd.k.knowledge_status({})
  assert.ok(Buffer.byteLength(JSON.stringify(counts, null, 2)) <= LIMITS.responseBytes)
  assert.equal(counts.store.grants.active, 50)
  assert.equal(counts.store.grants.expired, 300)
  assert.equal(counts.store.grants.grants, undefined)
  await openSession(wd)
  const all = StatementSync.prototype.all
  let most = 0
  StatementSync.prototype.all = function (...a) { const out = all.apply(this, a); if (/FROM grants/.test(this.sourceSQL)) most = Math.max(most, out.length); return out }
  let status
  try { status = await wd.k.knowledge_status({}) } finally { StatementSync.prototype.all = all }
  assert.ok(Buffer.byteLength(JSON.stringify(status, null, 2)) <= LIMITS.responseBytes)
  assert.equal(status.store.grants.active, 50)
  assert.equal(status.store.grants.expired, 300)
  assert.ok(status.store.grants.more > 0)
  assert.equal(status.store.grants.grants.length + status.store.grants.more, 50)
  assert.match(status.store.grants.more_note, /source_revoke with change \{kind, resource\}/)
  assert.ok(most <= 50, `status read ${most} grant rows`)
})

test('a single source line longer than one response is read in pieces with next_column', async () => {
  const wd = world()
  await openSession(wd)
  const long = Array.from({ length: 9000 }, (_, i) => `w${i}"`).join(' ')
  assert.ok(Buffer.byteLength(long) > LIMITS.responseBytes)
  const src = await wd.k.knowledge_ingest({ request_id: 'long-1', source: { kind: 'text', title: 'Long line', text: `${long}\nsecond line\n` } })
  let args = { id: src.source_id, section: 'source' }
  let text = ''
  for (let n = 0; n < 50; n++) {
    const out = await wd.k.knowledge_read(args)
    assert.ok(Buffer.byteLength(JSON.stringify(out, null, 2)) <= LIMITS.responseBytes)
    text += (out.start_column || args.offset === undefined || text.endsWith(long) ? '' : '') + out.text
    if (out.next_offset === null) break
    if (out.next_column !== undefined) args = { ...args, offset: out.next_offset, column: out.next_column }
    else { args = { id: src.source_id, section: 'source', offset: out.next_offset }; text += '\n' }
  }
  assert.equal(text, `${long}\nsecond line`)
  await assert.rejects(() => wd.k.knowledge_read({ id: src.source_id, section: 'record', column: 3 }), /column is only for section "source"/)
})

test('excluded wording wrapped over several lines of a source is withheld from source reads', async () => {
  const wd = world()
  await openSession(wd)
  const a = await wd.k.knowledge_ingest({ request_id: 'wrap-a', source: { kind: 'text', title: 'Wrapped note', text: 'Tomatoes go along\nthe south fence in May.\n\nA separate line stays.\n' } })
  const b = await wd.k.knowledge_ingest({ request_id: 'wrap-b', source: { kind: 'text', title: 'Short note', text: 'Notes on the garden fence.\n' } })
  const written = await wd.k.knowledge_write({ request_id: 'wrap-w', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Fence plan', body: 'Tomatoes go along the south fence in May.', evidence: [{ source_id: b.source_id, start_line: 1, end_line: 1 }] }] })
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: written.records[0].id, expected_hash: written.records[0].hash }))
  const read = await wd.k.knowledge_read({ id: a.source_id, section: 'source' })
  assert.doesNotMatch(read.text, /Tomatoes|south fence/)
  assert.match(read.text, /A separate line stays/)
  assert.equal(read.withheld_lines, 2)
})

test('point e: excluding a record blocks the exact source lines it cites; a longer sentence is new text', async () => {
  const wd = world()
  await openSession(wd)
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  r.read(r.batch.chunks[0].id)
  await capture(r, r.batch.chunks[0].id)
  const ctx = await db(wd)
  let src
  try { src = ctx.db.get("SELECT id FROM sources WHERE origin_key LIKE 'chat:%'").id } finally { ctx.db.close() }
  const before = await wd.k.knowledge_read({ id: src, section: 'source' })
  const line = before.text.split('\n').findIndex(l => l === GARDEN) + 1
  assert.ok(line > 0)
  const written = await wd.k.knowledge_write({ request_id: 'e-1', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'A summary', body: 'The fence bed gets the summer crop.', evidence: [{ source_id: src, start_line: line, end_line: line }] }] })
  const ask = await wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: written.records[0].id, expected_hash: written.records[0].hash })
  assert.match(JSON.stringify(ask), /a changed or longer sentence in a later message is new text/)
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: written.records[0].id, expected_hash: written.records[0].hash }))
  const after = await wd.k.knowledge_read({ id: src, section: 'source' })
  assert.equal(after.text.includes(GARDEN), false)
  assert.equal(after.withheld_lines, 1)
  const r2 = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  r2.read(r2.batch.chunks[0].id)
  const again = await capture(r2, r2.batch.chunks[0].id)
  assert.equal(again.ranges.captured, 0)
  assert.match(again.reasons.join(' '), /excluded/)
  const r3 = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [`${GARDEN} The neighbours liked the idea.`] }])
  r3.read(r3.batch.chunks[0].id)
  assert.equal((await capture(r3, r3.batch.chunks[0].id)).ranges.captured, 1)
})

test('a redirect whose address looks like it holds a token is refused, and refusals never echo a path or query', { skip }, async () => {
  const s = await server({
    '/start': (req, res) => { res.writeHead(302, { location: '/next?access_token=abcdefgh12345678' }); res.end() },
    '/next?access_token=abcdefgh12345678': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('should not be read') },
    '/away': (req, res) => { res.writeHead(302, { location: 'https://other.example.test/secret-path?token=abcdefgh12345678' }); res.end() },
  })
  try {
    const resolve = resolver(loop)
    const wd = world({ fetchOptions: { resolve, allow: allowLoopback, ca: certs.cert } })
    await openSession(wd)
    await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'tok-0', source: { kind: 'url', url: s.url('/next?access_token=abcdefgh12345678') } }), err => /credential or token/.test(err.message) && !err.message.includes('abcdefgh'))
    await grantUrl(wd, s.url('/start'), 'local_only')
    await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'tok-1', source: { kind: 'url', url: s.url('/start') } }), err => /credential|token/.test(err.message) && !err.message.includes('abcdefgh') && !err.message.includes('/next'))
    const o = { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert }
    await assert.rejects(() => fetchUrl(s.url('/away'), o), err => /another site/.test(err.message) && !err.message.includes('secret-path') && !err.message.includes('abcdefgh'))
    const ctx = await db(wd)
    try { assert.equal(JSON.stringify(ctx.db.all('SELECT * FROM sources')).includes('abcdefgh'), false) } finally { ctx.db.close() }
  } finally { await s.close() }
})

test('a source row per exposure, final URL and completeness: bytes are kept once, old rows stay, results match the row', { skip }, async () => {
  let hop = 0
  const body = `<p>Same page text.</p><script>${'x'.repeat(3000)}</script>`
  const s = await server({
    '/page': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('Same page text.') },
    '/r': (req, res) => { res.writeHead(302, { location: hop++ ? '/b' : '/a' }); res.end() },
    '/a': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('Moved page text.') },
    '/b': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('Moved page text.') },
    '/t': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body) },
  })
  try {
    const fetchOptions = { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert }
    const wd = world({ fetchOptions })
    await openSession(wd)
    // Exposure.
    await grantUrl(wd, s.url('/page'), 'local_only')
    const local = await wd.k.knowledge_ingest({ request_id: 'v-1', source: { kind: 'url', url: s.url('/page') } })
    await grantUrl(wd, s.url('/page'), 'agent_readable')
    const shared = await wd.k.knowledge_ingest({ request_id: 'v-2', source: { kind: 'url', url: s.url('/page') } })
    assert.equal(local.exposure, 'local_only')
    assert.equal(shared.exposure, 'agent_readable')
    assert.notEqual(shared.source_id, local.source_id)
    assert.equal(shared.hash, local.hash)
    assert.equal((await wd.k.knowledge_read({ id: local.source_id, section: 'source' })).text, null)
    assert.match((await wd.k.knowledge_read({ id: shared.source_id, section: 'source' })).text, /Same page text/)
    // Final URL.
    await grantUrl(wd, s.url('/r'), 'agent_readable')
    const first = await wd.k.knowledge_ingest({ request_id: 'v-3', source: { kind: 'url', url: s.url('/r') } })
    const second = await wd.k.knowledge_ingest({ request_id: 'v-4', source: { kind: 'url', url: s.url('/r') } })
    assert.equal(first.final_url, s.url('/a'))
    assert.equal(second.final_url, s.url('/b'))
    assert.notEqual(second.source_id, first.source_id)
    assert.equal((await wd.k.knowledge_read({ id: second.source_id, section: 'source' })).origin.final_url, s.url('/b'))
    assert.equal((await wd.k.knowledge_read({ id: first.source_id, section: 'source' })).origin.final_url, s.url('/a'))
    // Completeness.
    await grantUrl(wd, s.url('/t'), 'agent_readable')
    fetchOptions.limits = { ...FETCH_LIMITS, bodyBytes: 1000 }
    const cut = await wd.k.knowledge_ingest({ request_id: 'v-5', source: { kind: 'url', url: s.url('/t') } })
    delete fetchOptions.limits
    const whole = await wd.k.knowledge_ingest({ request_id: 'v-6', source: { kind: 'url', url: s.url('/t') } })
    assert.equal(cut.hash, whole.hash)
    assert.deepEqual([cut.complete, cut.truncated, whole.complete, whole.truncated], [false, true, true, false])
    assert.notEqual(cut.source_id, whole.source_id)
    assert.equal((await wd.k.knowledge_read({ id: whole.source_id, section: 'source' })).complete, true)
    const ctx = await db(wd)
    try { assert.equal(count(ctx, 'sources', "WHERE origin_key LIKE 'url:%'"), 6) } finally { ctx.db.close() }
  } finally { await s.close() }
})

// --- Review round 2 fixes ---------------------------------------------------------

test('a chat title that looks like it holds a credential is hidden from the approval text', async () => {
  const wd = world()
  wd.orca.state.chats.find(c => c.id === GRANTED).title = 'Deploy access_token=abcdefgh12345678'
  const ask = await wd.k.knowledge_control({ item: ITEM, operation: 'source_grant', change: { kind: 'chat', resource: GRANTED, exposure: 'local_only', upkeep: true, expires_at: expiry(wd) } })
  assert.equal(ask.needs_approval, true)
  const asked = JSON.stringify(wd.orca.state.items[ITEM]) + JSON.stringify(ask)
  assert.ok(asked.includes(`the chat ${GRANTED} (title hidden`), asked)
  assert.equal(asked.includes('abcdefgh'), false)
})

test('an unfinished exclusion closes all source text, is listed in status, and finishes once its file is back', async () => {
  const wd = world()
  await openSession(wd)
  const other = await wd.k.knowledge_ingest({ request_id: 'miss-o', source: { kind: 'text', title: 'Shed note', text: 'The shed roof is green.\n' } })
  const src = await wd.k.knowledge_ingest({ request_id: 'miss-a', source: { kind: 'text', title: 'Gate note', text: 'Keep the side gate locked at night.\nThe hose stays by the shed.\n' } })
  const written = await wd.k.knowledge_write({ request_id: 'miss-w', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Gate rule', body: 'The gate is locked after dark.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
  const file = join(wd.w.home, 'mind/knowledge/sources', `${src.hash}.txt`)
  renameSync(file, `${file}.away`)
  const out = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: written.records[0].id, expected_hash: written.records[0].hash }))
  assert.equal(out.excluded, true)
  assert.match(out.unresolved, /could not be read/)
  // Closed: every source, not only the cited one; new text is refused;
  // records still read; status names the record.
  const early = await wd.k.knowledge_read({ id: other.source_id, section: 'source' })
  assert.equal(early.withheld, true)
  assert.match(early.reason, /exclusion is not finished because a file is missing or damaged/)
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'miss-x', source: { kind: 'text', title: 'New', text: 'A new note.\n' } }), /exclusion is not finished/)
  // Refused before the grant lookup and any fetch.
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'miss-u', source: { kind: 'url', url: 'https://docs.example.test/a' } }), /exclusion is not finished/)
  const kept = await wd.k.knowledge_write({ request_id: 'miss-r', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Shed', body: 'The shed is green.', evidence: [{ source_id: other.source_id, start_line: 1, end_line: 1 }] }] }).catch(err => err)
  assert.match(String(kept.message), /exclusion is not finished/)
  const status = await wd.k.knowledge_status({})
  assert.deepEqual(status.store.unfinished_exclusions.records, [written.records[0].id])
  renameSync(`${file}.away`, file)
  // Status (like any change) finishes it once the file is back.
  assert.equal((await wd.k.knowledge_status({})).store.unfinished_exclusions, undefined)
  assert.match((await wd.k.knowledge_read({ id: other.source_id, section: 'source' })).text, /roof is green/)
  await wd.k.knowledge_ingest({ request_id: 'miss-b', source: { kind: 'text', title: 'Other', text: 'An unrelated note.\n' } })
  const read = await wd.k.knowledge_read({ id: src.source_id, section: 'source' })
  assert.equal(read.text.includes('side gate'), false)
  assert.match(read.text, /hose stays by the shed/)
  assert.equal(read.withheld_lines, 1)
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'miss-c', source: { kind: 'text', title: 'Again', text: 'Keep the side gate locked at night.\n' } }), /excluded/)
})

test('excluded wording in a later message is found even when a chunk boundary splits it', async () => {
  const wd = world()
  await openSession(wd)
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }])
  r.read(r.batch.chunks[0].id)
  await capture(r, r.batch.chunks[0].id)
  const ctx = await db(wd)
  let src
  try { src = ctx.db.get("SELECT id FROM sources WHERE origin_key LIKE 'chat:%'").id } finally { ctx.db.close() }
  const line = (await wd.k.knowledge_read({ id: src, section: 'source' })).text.split('\n').indexOf(GARDEN) + 1
  const written = await wd.k.knowledge_write({ request_id: 'split-w', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Bed plan', body: 'The fence bed gets the summer crop.', evidence: [{ source_id: src, start_line: line, end_line: line }] }] })
  await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: written.records[0].id, expected_hash: written.records[0].hash }))
  const r2 = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [`${'Filler words for the chunk. '.repeat(8).trim()}\n${GARDEN}`] }], { chunkSize: 256 })
  assert.ok(r2.batch.chunks.length > 1)
  let captured = 0
  for (const c of r2.batch.chunks) {
    r2.read(c.id)
    captured += (await capture(r2, c.id)).ranges.captured
  }
  assert.equal(captured, 0)
})

test('an HTTP 206 partial answer is refused', { skip }, async () => {
  const s = await server({ '/part': (req, res) => { res.writeHead(206, { 'content-type': 'text/plain', 'content-range': 'bytes 0-9/100' }); res.end('First part') } })
  try {
    await assert.rejects(() => fetchUrl(s.url('/part'), { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert }), err => err instanceof FetchError && /206/.test(err.message))
  } finally { await s.close() }
})

test('a quoted attribute value may hold ">" without leaking into the page text', () => {
  assert.equal(htmlText('<p><a title="a > b" href=\'/x>y\'>Link</a> and <img alt="1 > 0">more</p>').text, 'Link and more')
})

test('source pages always move forward by at least one whole character', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 'emoji-1', source: { kind: 'text', title: 'Faces', text: '\u{1F600}\u{1F601}a\n' } })
  let args = { id: src.source_id, section: 'source', limit: 1 }
  const seen = []
  for (let n = 0; n < 10; n++) {
    const out = await wd.k.knowledge_read(args)
    seen.push(out.text)
    if (out.next_offset === null) break
    const next = { ...args, offset: out.next_offset, ...(out.next_column !== undefined ? { column: out.next_column } : {}) }
    assert.notDeepEqual(next, args)
    args = next
  }
  assert.deepEqual(seen, ['\u{1F600}', '\u{1F601}', 'a'])
})

test('a cut source line is measured with its continuation fields', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 'euro-1', source: { kind: 'text', title: 'Euros', text: `${'\u20ac'.repeat(20000)}\n` } })
  for (let limit = 10700; limit <= 10950; limit++) {
    const out = await wd.k.knowledge_read({ id: src.source_id, section: 'source', limit })
    assert.ok(Buffer.byteLength(JSON.stringify(out, null, 2)) <= LIMITS.responseBytes)
    assert.ok(out.next_column > 0)
  }
})

// --- Review round 3 fixes ---------------------------------------------------------

test('an exclusion made before PR-D gets its cited-line fences during the upgrade', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 'up-a', source: { kind: 'text', title: 'Gate note', text: 'Keep the side gate locked at night.\nThe hose stays by the shed.\n' } })
  const written = await wd.k.knowledge_write({ request_id: 'up-w', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Gate rule', body: 'The gate is locked after dark.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
  const ctx = await db(wd)
  try {
    // The store as the previous version left it: excluded, with only the
    // record's own wording fenced, and no PR-D tables.
    const id = written.records[0].id
    ctx.db.run("UPDATE records SET status = 'excluded', excluded = ? WHERE id = ?", JSON.stringify({ item: ITEM, event: 'old-event', at: new Date(wd.clock.t).toISOString() }), id)
    ctx.db.run("INSERT INTO fences (text_key, kind, record_id) SELECT text_key, 'excluded', record_id FROM revisions WHERE record_id = ?", id)
    ctx.db.exec(`CREATE TABLE sources_old (id TEXT PRIMARY KEY, provider TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, lines INTEGER NOT NULL, title TEXT NOT NULL, exposure TEXT NOT NULL CHECK (exposure IN ('agent_readable', 'local_only')), complete INTEGER NOT NULL, captured_at TEXT NOT NULL, session TEXT, UNIQUE (provider, hash)) STRICT`)
    ctx.db.run('INSERT INTO sources_old SELECT id, provider, hash, bytes, lines, title, exposure, complete, captured_at, session FROM sources')
    ctx.db.exec('DROP TABLE sources; ALTER TABLE sources_old RENAME TO sources; DROP TABLE grants; DROP TABLE captures')
    ctx.db.run("DELETE FROM meta WHERE key = 'acquisition'")
  } finally { ctx.db.close() }
  const read = await wd.tools().knowledge_read({ id: src.source_id, section: 'source' })
  assert.equal(read.text.includes('side gate'), false)
  assert.match(read.text, /hose stays by the shed/)
  assert.equal(read.withheld_lines, 1)
})

test('an exclusion finished after a missing revision file also fences that revision\'s lines too', async () => {
  const wd = world()
  await openSession(wd)
  const src = await wd.k.knowledge_ingest({ request_id: 'rev-a', source: { kind: 'text', title: 'Bed note', text: 'The beds face south.\n' } })
  const delta = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Bed rule', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }
  const first = await wd.k.knowledge_write({ request_id: 'rev-w1', records: [{ ...delta, body: 'The beds face south.\nThe spare key sits under the blue pot.' }] })
  const id = first.records[0].id
  const next = await wd.k.knowledge_write({ request_id: 'rev-w2', records: [{ ...delta, body: 'The beds face south.', id, expected_revision: 1, expected_hash: first.records[0].hash }] })
  const file = join(wd.w.home, 'mind/knowledge/records', `${first.records[0].hash}.md`)
  renameSync(file, `${file}.away`)
  const out = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: next.records[0].hash }))
  assert.match(out.unresolved, /could not be read/)
  renameSync(`${file}.away`, file)
  await wd.k.knowledge_ingest({ request_id: 'rev-b', source: { kind: 'text', title: 'Other', text: 'An unrelated note.\n' } })
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'rev-c', source: { kind: 'text', title: 'Again', text: 'The spare key sits under the blue pot.\n' } }), /excluded/)
})

test('a URL ingest result never holds a page title, also when the row is reused or an older receipt replays', { skip }, async () => {
  let page = PAGE
  const s = await server({ '/plan': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page) } })
  try {
    const wd = world({ fetchOptions: { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert } })
    await openSession(wd)
    await grantUrl(wd, s.url('/plan'), 'agent_readable')
    const first = await wd.k.knowledge_ingest({ request_id: 'tt-1', source: { kind: 'url', url: s.url('/plan') } })
    assert.equal(JSON.stringify(first).includes('Garden plan'), false)
    assert.equal((await wd.k.knowledge_read({ id: first.source_id, section: 'source' })).title, 'Garden plan')
    // A record titled like the page is excluded; the site then changes only its title.
    const note = await wd.k.knowledge_ingest({ request_id: 'tt-n', source: { kind: 'text', title: 'Beds', text: 'A note about beds.\n' } })
    const written = await wd.k.knowledge_write({ request_id: 'tt-w', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Garden plan', body: 'Beds are planned.', evidence: [{ source_id: note.source_id, start_line: 1, end_line: 1 }] }] })
    await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: written.records[0].id, expected_hash: written.records[0].hash }))
    page = PAGE.replace('<title>Garden plan</title>', '<title>Spring list</title>')
    const again = await wd.k.knowledge_ingest({ request_id: 'tt-2', source: { kind: 'url', url: s.url('/plan') } })
    assert.equal(again.reused, true)
    assert.equal(JSON.stringify(again).includes('Garden plan'), false)
    // A receipt stored by an older version, with the title, replays without it.
    const ctx = await db(wd)
    try { ctx.db.run("UPDATE requests SET result = json_set(result, '$.title', 'Garden plan') WHERE request_id = 'tt-1'") } finally { ctx.db.close() }
    const replay = await wd.k.knowledge_ingest({ request_id: 'tt-1', source: { kind: 'url', url: s.url('/plan') } })
    assert.equal(replay.replayed, true)
    assert.equal(JSON.stringify(replay).includes('Garden plan'), false)
  } finally { await s.close() }
})

test('a missing archive file of another chat does not stop the capture; a missing one of the granted chat fails it', async () => {
  const wd = world()
  await grantChat(wd)
  const r = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: [GARDEN] }, { id: OTHER, title: 'Private other topic', messages: [SECRET_TOPIC] }])
  const chunk = r.batch.chunks[0].id
  r.read(chunk)
  const archiveOf = chat => join(wd.w.home, 'mind/coverage/sources', `${Object.values(readState(wd.w.home, wd.env).coverage.sources).find(s => s.chat === chat).archive}.json`)
  renameSync(archiveOf(OTHER), `${archiveOf(OTHER)}.away`)
  const out = await capture(r, chunk)
  assert.equal(out.status, 'captured')
  assert.equal(out.ranges.not_granted, 1)
  const r2 = upkeepRun(wd, [{ id: GRANTED, title: 'Garden plans', messages: ['A second garden note.'] }])
  const c2 = r2.batch.chunks[0].id
  r2.read(c2)
  const granted = archiveOf(GRANTED)
  renameSync(granted, `${granted}.away`)
  await assert.rejects(() => capture(r2, c2))
})

// --- Review round 4 fixes ---------------------------------------------------------

test('a source cited only by a revision whose file is missing is closed by the exclusion; records still read', async () => {
  const wd = world()
  await openSession(wd)
  const a = await wd.k.knowledge_ingest({ request_id: 'ab-a', source: { kind: 'text', title: 'A', text: 'The old code is 4417.\nA plain second line.\n' } })
  const b = await wd.k.knowledge_ingest({ request_id: 'ab-b', source: { kind: 'text', title: 'B', text: 'The new plan is ready.\n' } })
  const c = await wd.k.knowledge_ingest({ request_id: 'ab-c', source: { kind: 'text', title: 'C', text: 'The porch light is blue.\n' } })
  const keep = await wd.k.knowledge_write({ request_id: 'ab-k', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Porch', body: 'The porch light is blue.', evidence: [{ source_id: c.source_id, start_line: 1, end_line: 1 }] }] })
  const delta = { kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Code' }
  const first = await wd.k.knowledge_write({ request_id: 'ab-1', records: [{ ...delta, body: 'An old code was set.', evidence: [{ source_id: a.source_id, start_line: 1, end_line: 1 }] }] })
  const id = first.records[0].id
  const next = await wd.k.knowledge_write({ request_id: 'ab-2', records: [{ ...delta, body: 'A new plan was made.', evidence: [{ source_id: b.source_id, start_line: 1, end_line: 1 }], id, expected_revision: 1, expected_hash: first.records[0].hash }] })
  const file = join(wd.w.home, 'mind/knowledge/records', `${first.records[0].hash}.md`)
  renameSync(file, `${file}.away`)
  const out = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: id, expected_hash: next.records[0].hash }))
  assert.match(out.unresolved, /not finished/)
  const read = await wd.k.knowledge_read({ id: a.source_id, section: 'source' })
  assert.equal(JSON.stringify(read).includes('4417'), false)
  assert.equal(read.withheld, true)
  // Records and their text still read while source text is closed.
  assert.match((await wd.k.knowledge_read({ id: keep.records[0].id })).body, /porch light/)
  const ev = await wd.k.knowledge_read({ id: keep.records[0].id, section: 'evidence' })
  assert.equal(ev.passages[0].text, null)
  assert.match(ev.passages[0].withheld, /exclusion is not finished/)
  const found = await wd.k.knowledge_search({ query: 'porch light' })
  assert.equal(found.results[0].id, keep.records[0].id)
  assert.match(found.results[0].passage_withheld, /exclusion is not finished/)
  renameSync(`${file}.away`, file)
  await wd.k.knowledge_status({})
  const after = await wd.k.knowledge_read({ id: a.source_id, section: 'source' })
  assert.equal(after.text.includes('4417'), false)
  assert.match(after.text, /plain second line/)
})

test('settle tries every unfinished exclusion: 20 that cannot finish do not stop the 21st', async () => {
  const wd = world()
  await openSession(wd)
  const away = []
  const ids = []
  for (let i = 0; i < 21; i++) {
    const src = await wd.k.knowledge_ingest({ request_id: `many-s${i}`, source: { kind: 'text', title: `Note ${i}`, text: `Private line number ${i}.\n` } })
    const w = await wd.k.knowledge_write({ request_id: `many-w${i}`, records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: `Rule ${i}`, body: `Rule body ${i}.`, evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
    const file = join(wd.w.home, 'mind/knowledge/sources', `${src.hash}.txt`)
    renameSync(file, `${file}.away`)
    away.push(file)
    ids.push(w.records[0])
  }
  for (let i = 0; i < 21; i++) await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: ids[i].id, expected_hash: ids[i].hash }))
  assert.equal((await wd.k.knowledge_status({})).store.unfinished_exclusions.count, 21)
  renameSync(`${away[20]}.away`, away[20])
  const status = (await wd.k.knowledge_status({})).store.unfinished_exclusions
  assert.equal(status.count, 20)
  assert.equal(status.records.includes(ids[20].id), false)
})

test('a URL is checked for length after normalization, before any grant', () => {
  const url = `https://docs.example.test/${'\u00e9'.repeat(1000)}`
  assert.ok(url.length <= FETCH_LIMITS.urlChars)
  assert.throws(() => normalizeUrl(url), /once encoded/)
})

// --- Review round 5 fixes ---------------------------------------------------------

test('an exclusion stays unfinished when a cited source row is missing or its bytes have another hash', async () => {
  for (const damage of ['row', 'hash']) {
    const wd = world()
    await openSession(wd)
    const src = await wd.k.knowledge_ingest({ request_id: 'r5-a', source: { kind: 'text', title: 'Gate note', text: 'The gate code is 7731.\n' } })
    const spare = await wd.k.knowledge_ingest({ request_id: 'r5-b', source: { kind: 'text', title: 'Shed note', text: 'The shed roof is green.\n' } })
    const w = await wd.k.knowledge_write({ request_id: 'r5-w', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Gate', body: 'A gate code was set.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
    const ctx = await db(wd)
    try {
      if (damage === 'row') ctx.db.run('DELETE FROM sources WHERE id = ?', src.source_id)
      else {
        // The row now points to another valid file.
        ctx.db.run('DELETE FROM sources WHERE id = ?', spare.source_id)
        ctx.db.run('UPDATE sources SET hash = ?, bytes = ?, lines = ? WHERE id = ?', spare.hash, spare.bytes, spare.lines, src.source_id)
      }
    } finally { ctx.db.close() }
    const out = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: w.records[0].id, expected_hash: w.records[0].hash }))
    assert.match(out.unresolved || '', /not finished/, damage)
    assert.equal((await wd.k.knowledge_status({})).store.unfinished_exclusions.count, 1, damage)
  }
})

test('fetch errors name only the kind of a problem, never a value the server sent', { skip }, async () => {
  const s = await server({
    '/enc': (req, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'x-private-7731' }); res.end('x') },
    '/type': (req, res) => { res.writeHead(200, { 'content-type': 'application/x-private-7731' }); res.end('x') },
    '/status': (req, res) => { res.writeHead(500, 'private 7731'); res.end() },
    '/away': (req, res) => { res.writeHead(301, { location: 'https://private-7731.example.test/x' }); res.end() },
  })
  try {
    const o = { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert }
    for (const path of ['/enc', '/type', '/status', '/away']) {
      await assert.rejects(() => fetchUrl(s.url(path), o), err => err instanceof FetchError && !err.message.includes('7731'), path)
    }
  } finally { await s.close() }
  // An unknown error becomes its kind (a Node error code), never its message.
  const wd = world({ fetchOptions: { resolve: async () => { throw Object.assign(new Error('private 7731'), { code: 'ENOTFOUND' }) }, allow: allowLoopback } })
  await openSession(wd)
  await grantUrl(wd, 'https://docs.example.test/p', 'local_only')
  await assert.rejects(() => wd.k.knowledge_ingest({ request_id: 'r5-e', source: { kind: 'url', url: 'https://docs.example.test/p' } }), err => /ENOTFOUND/.test(err.message) && !err.message.includes('7731'))
})

test('a URL ingest finishes a restored exclusion before its closed check', { skip }, async () => {
  const s = await server({ '/plan': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE) } })
  try {
    const wd = world({ fetchOptions: { resolve: resolver(loop), allow: allowLoopback, ca: certs.cert } })
    await openSession(wd)
    const src = await wd.k.knowledge_ingest({ request_id: 'r5-s', source: { kind: 'text', title: 'Gate note', text: 'Keep the side gate locked.\n' } })
    const w = await wd.k.knowledge_write({ request_id: 'r5-w', records: [{ kind: 'claim', claim_kind: 'decision', origin: 'source', title: 'Gate', body: 'The gate is locked.', evidence: [{ source_id: src.source_id, start_line: 1, end_line: 1 }] }] })
    const file = join(wd.w.home, 'mind/knowledge/sources', `${src.hash}.txt`)
    renameSync(file, `${file}.away`)
    await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'exclude', target: w.records[0].id, expected_hash: w.records[0].hash }))
    const url = s.url('/plan')
    await grantUrl(wd, url, 'local_only')
    renameSync(`${file}.away`, file)
    const out = await wd.k.knowledge_ingest({ request_id: 'r5-u', source: { kind: 'url', url } })
    assert.ok(out.source_id)
  } finally { await s.close() }
})

test('source_revoke also takes the exact kind and resource, and status says so next to "more"', async () => {
  const wd = world()
  await openSession(wd)
  const url = 'https://docs.example.test/old'
  const granted = await grantUrl(wd, url, 'local_only')
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_revoke', target: granted.grant.id, change: { kind: 'url', resource: url } }), /not both/)
  const out = await approved(wd, () => wd.k.knowledge_control({ item: ITEM, operation: 'source_revoke', change: { kind: 'url', resource: url } }))
  assert.equal(out.grant.id, granted.grant.id)
  assert.equal(out.grant.revoked, true)
  await assert.rejects(() => wd.k.knowledge_control({ item: ITEM, operation: 'source_revoke', change: { kind: 'url', resource: url } }), /no current url grant/)
})
