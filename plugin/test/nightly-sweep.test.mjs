import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost, fakeOrca, fakeWorld, BOT_ID } from './helpers.mjs'
import { limitCalls, readRemoteHost } from '../lib/hosts.mjs'
import { runFacts } from '../lib/knowledge/host.mjs'
import { inspect } from '../lib/knowledge/store.mjs'
import { stateFingerprint } from '../lib/knowledge/search.mjs'
import { openDatabase } from '../lib/knowledge/sqlite.mjs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { storeIo } from '../lib/knowledge/host.mjs'
import { execRunner } from '../lib/orca.mjs'
import { testTempDir } from './helpers.mjs'
import cp from 'node:child_process'

test('a CLI ignoring SIGTERM is killed before its pool slot is reused', { skip: process.platform === 'win32', timeout: 15000 }, async () => {
  const dir = testTempDir(), script = join(dir, 'ignores-term.mjs'), record = join(dir, 'child.pid')
  writeFileSync(script, "import { writeFileSync } from 'node:fs'; await new Promise(resolve => setTimeout(resolve, 700)); process.on('SIGTERM', () => {}); writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);\n")
  const originalExec = cp.execFile
  let callback, termTimer, child
  // Start without a timeout and wait for the child's explicit readiness
  // signal. Only then arm the real runner's timeout and escalation timers.
  const stopped = new Promise(resolve => {
    child = originalExec(process.execPath, [script, record], { timeout: 0 }, (...result) => { callback?.(...result); resolve() })
  })
  const runner = execRunner(process.execPath, 500)
  const running = []
  const pool = limitCalls(args => { const p = runner(args); running.push(p); return p }, { concurrency: 1, timeoutMs: 1000 })
  try {
    const ready = Date.now() + 10000
    while (!fs.existsSync(record) && Date.now() < ready) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(fs.existsSync(record), 'the child signals that its SIGTERM handler is installed')
    cp.execFile = (bin, args, options, done) => {
      if (args[0] !== script) return originalExec(bin, args, options, done)
      callback = done
      termTimer = setTimeout(() => child.kill('SIGTERM'), options.timeout)
      return child
    }
    syncBuiltinESMExports()
    await assert.rejects(pool([script, record], { deadline: Date.now() + 50 }), { code: 'timeout' })
    const next = await pool(['-e', "console.log('healthy')"], { deadline: Date.now() + 3000 })
    assert.equal(next.code, 0)
    assert.equal(next.stdout.trim(), 'healthy')
    assert.throws(() => process.kill(Number(fs.readFileSync(record, 'utf8')), 0), { code: 'ESRCH' })
  } finally {
    clearTimeout(termTimer)
    child.kill('SIGKILL')
    await stopped
    await Promise.allSettled(running)
    cp.execFile = originalExec
    syncBuiltinESMExports()
  }
})

test('publication sync persists the store entry of a newly created records or sources directory', { skip: process.platform === 'win32' }, () => {
  const w = fakeWorld(), io = storeIo(w.home, w.env)
  const originalOpen = fs.openSync, originalSync = fs.fsyncSync
  const paths = new Map(), synced = []
  fs.openSync = (path, ...args) => { const fd = originalOpen(path, ...args); paths.set(fd, path); return fd }
  fs.fsyncSync = fd => { synced.push(paths.get(fd)); return originalSync(fd) }
  syncBuiltinESMExports()
  try {
    for (const name of ['records/synthetic.md', 'sources/synthetic.txt']) {
      synced.length = 0
      io.write(name, 'Synthetic publication.')
      io.sync(name)
      assert.ok(synced.includes(fs.realpathSync(join(w.home, 'mind/knowledge'))), 'the store directory must be synced')
    }
  } finally { fs.openSync = originalOpen; fs.fsyncSync = originalSync; syncBuiltinESMExports() }
})

test('a timed-out remote call occupies its slot until the underlying work settles', async () => {
  let finish, started = 0
  const pool = limitCalls(() => { started++; return started === 1 ? new Promise(resolve => { finish = resolve }) : Promise.resolve('next') }, { concurrency: 1, timeoutMs: 1000 })
  await assert.rejects(pool(['first', 'call'], { deadline: Date.now() + 20 }), { code: 'timeout' })
  const next = pool(['second', 'call'])
  try {
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(started, 1)
  } finally { finish('done') }
  assert.equal(await next, 'next')
})

test('overview retains read-only fallback after settings fail without refreshing files', async () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), 'old-runtime')
  const { host, requests } = fakeHost({ bots: w.bot })
  host.host.call = async () => { throw new Error('settings unavailable') }
  const cli = fakeOrca()
  let lists = 0
  cli.listAutomations = async () => { lists++; return [] }
  activate(host, { cli, env: w.env })
  deactivate()
  const view = await requests['mind.overview']({})
  assert.equal(view.bots.length, 1)
  assert.equal(lists, 0)
  assert.match(view.bots[0].mirrorError, /settings/)
  assert.equal(readFileSync(join(w.home, 'mind/VERSION'), 'utf8'), 'old-runtime')
})

test('a history page parsed after its deadline cannot bind a run or prove none', async () => {
  for (const runs of [[], [{ id: 'run-one', automationId: 'auto-a', chatSessionId: 'chat-run-0001', status: 'running', trigger: 'schedule' }]]) {
    const orca = fakeOrca({ automations: [{ id: 'auto-a', bot: { botId: BOT_ID } }] })
    let expired = false
    const deadline = { timed: p => p, expired: () => expired, late: 'scan exceeded deadline' }
    orca.automationRunsPage = async () => ({ get runs() { expired = true; return runs }, nextCursor: null })
    assert.equal((await runFacts({ ORCA_AGENT_SESSION_ID: 'chat-run-0001' }, BOT_ID, orca, { deadline })).state, 'unknown')
  }
})

test('late automation-list validation cannot prove none when every automation belongs to another bot', async () => {
  let expired = false
  const deadline = { timed: p => p, expired: () => expired, late: 'scan exceeded deadline' }
  const orca = fakeOrca()
  orca.automationsRaw = async () => ({ automations: [{ id: 'other-automation', get bot() { expired = true; return { botId: 'other-bot' } } }] })
  const out = await runFacts({ ORCA_AGENT_SESSION_ID: 'chat-run-0001' }, BOT_ID, orca, { deadline })
  assert.equal(out.state, 'unknown')
  assert.match(out.reason, /exceeded deadline/)
})

test('jobs list starts before a slow inbox backlog consumes the refresh budget', async () => {
  const calls = []
  const pool = limitCalls(async args => {
    calls.push(args.slice(0, 2).join(' '))
    if (args[0] === 'bot' && args[1] === 'list') return { bots: Array.from({ length: 8 }, (_, i) => ({ id: `bot-${i}`, name: `Bot${i}` })) }
    if (args[0] === 'automations') return { automations: [] }
    return new Promise(() => {})
  }, { concurrency: 2, timeoutMs: 60 })
  const view = await readRemoteHost(pool, { environment: 'one-host', name: 'One host' }, { budgetMs: 30 })
  assert.ok(calls.includes('automations list'))
  assert.ok(view.bots.every(b => !b.jobsError))
})

test('queued discovery deadlines expire even when no pool slot opens', async () => {
  let finish
  const pool = limitCalls(() => new Promise(resolve => { finish = resolve }), { concurrency: 1, timeoutMs: 1000 })
  const first = pool(['first', 'call'])
  const started = Date.now()
  try {
    await assert.rejects(pool(['queued', 'call'], { deadline: Date.now() + 20 }), { code: 'timeout' })
    assert.ok(Date.now() - started < 300)
  } finally { finish('done'); await first }
})

test('file verification cache detects device and ctime changes with identical size, mtime and inode', () => {
  let content = 'first', stat = { size: 5, mtimeMs: 1, ino: 2, dev: 3, ctimeMs: 4 }
  const io = { read: () => content, stat: () => stat }
  const original = inspect(io, 'sources/synthetic-cache.txt', { fresh: false })
  content = 'other'; stat = { ...stat, ctimeMs: 5 }
  assert.notEqual(inspect(io, 'sources/synthetic-cache.txt', { fresh: false }).hash, original.hash)
  content = 'third'; stat = { ...stat, dev: 6 }
  assert.notEqual(inspect(io, 'sources/synthetic-cache.txt', { fresh: false }).hash, original.hash)
})

test('index fingerprint includes historical revisions restored under an unchanged current head', async () => {
  const db = await openDatabase(':memory:')
  try {
    db.exec("CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('generation', '2'); CREATE TABLE records(id TEXT, status TEXT, hash TEXT); INSERT INTO records VALUES ('one', 'active', 'current'); CREATE TABLE revisions(record_id TEXT, revision INTEGER, hash TEXT); INSERT INTO revisions VALUES ('one', 1, 'old'), ('one', 2, 'current'); CREATE TABLE fences(text_key TEXT, kind TEXT)")
    db.exec('CREATE TABLE sources(id TEXT, hash TEXT)')
    const before = stateFingerprint(db)
    db.exec("UPDATE revisions SET hash = 'restored' WHERE revision = 1")
    assert.notEqual(stateFingerprint(db), before)
  } finally { db.close() }
})
