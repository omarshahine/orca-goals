// An upgrade from v1.2.28 cleans what that version retained, and survives a
// process of that version that still runs. The old side is the real v1.2.28
// code from git history. All data is synthetic.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as host from '../lib/knowledge/host.mjs'
import { compact, finish, rescrub } from '../lib/knowledge/rescrub.mjs'
import { reviewRecord } from '../lib/knowledge/review.mjs'
import * as store from '../lib/knowledge/store.mjs'
import * as search from '../lib/knowledge/search.mjs'
import { archiveSources, maintainCoverage, prepareCoverage } from '../lib/coverage.mjs'
import { jobHealth } from '../lib/health.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { REDACT_VERSION, redact } from '../lib/privacy.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { BOT_ID, fakeOrca, fakeWorld, testTempDir } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const V1228 = '9a1542e337684fcd26138c86b96655deae7f92c5'
const oldRoot = testTempDir()
execFileSync('tar', ['-x', '-C', oldRoot], { input: execFileSync('git', ['archive', V1228, 'plugin'], { cwd: join(pluginRoot, '..'), maxBuffer: 64 * 1024 * 1024 }) })
const old = path => import(pathToFileURL(join(oldRoot, 'plugin', path)))
const oldHost = await old('lib/knowledge/host.mjs')
const oldStore = await old('lib/knowledge/store.mjs')
const oldSearch = await old('lib/knowledge/search.mjs')
const oldCoverage = await old('lib/coverage.mjs')
assert.notEqual((await old('lib/privacy.mjs')).REDACT_VERSION, REDACT_VERSION)

const now = new Date('2026-12-20T10:00:00Z')
const facts = { provider: 'claude' }
const none = () => ({ memory: {}, entity: {} })
const SECRET = 'zebrafixture'
const link = (tail = 'one') => `orca://pair/?value=${SECRET}${tail}`
const vault = home => join(home, 'mind/knowledge')
const walk = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name))
// Index terms are folded to lower case, so the search is too.
const leaks = dir => walk(dir).filter(f => fs.readFileSync(f).toString('latin1').toLowerCase().includes(SECRET)).map(f => f.slice(dir.length + 1))
const bytes = dir => Object.fromEntries(walk(dir).map(f => [f.slice(dir.length + 1), fs.readFileSync(f).toString('base64')]))
const job = (w, name = 'dream', extra = {}) => runPrecheck({ bot: w.bot, job: name, home: w.home, env: w.env, orca: fakeOrca(), now, ...extra })
const ingest = (ctx, id, text, title = 'Orchid notes') => oldStore.ingest(ctx, { args: { request_id: id, source: { kind: 'text', title, text } }, facts, now, secretCheck: oldHost.looksSecret })
const write = (ctx, id, record) => oldStore.write(ctx, { args: { request_id: id, records: [record] }, facts, now, linkStatus: none, secretCheck: oldHost.looksSecret }).records[0]
const cite = (src, start = 1, end = 1) => [{ source_id: src.source_id, start_line: start, end_line: end }]
const approval = { item: 1, event: 'synthetic', at: now.toISOString() }

// A bot whose Knowledge was used under v1.2.28 and is off now.
async function oldVault() {
  const w = fakeWorld()
  fs.mkdirSync(join(w.home, 'mind'), { recursive: true })
  const ctx = await oldHost.openStore(w.home, w.env)
  const src = ingest(ctx, 'src', `Orchids need light.\nPair ${link()} é\n\nWater them weekly.\n`, `Orchids ${link('title')}`)
  const plain = ingest(ctx, 'plain', 'Ferns need shade.\n')
  const first = write(ctx, 'rec-1', { kind: 'page', title: `Care ${link('name')}`, aliases: [`alias ${link('alias')}`, 'orchid care'], body: `First wording ${link('body')}\n\nSecond paragraph.`, evidence: [...cite(src, 1, 2), ...cite(plain)] })
  const second = write(ctx, 'rec-2', { id: first.id, expected_revision: 1, expected_hash: first.hash, kind: 'page', title: 'Care', body: 'Orchids like light.', evidence: cite(src, 4, 4) })
  const clean = write(ctx, 'rec-3', { kind: 'page', title: 'Ferns', body: 'Ferns like shade.', evidence: cite(plain) })
  const index = await oldHost.openIndex(w.home, w.env)
  oldSearch.reindex(ctx, index.db)
  index.db.close()
  fs.writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: false }))
  return { w, ctx, src, plain, first, second, clean }
}

function verifyStore(ctx, api = store) {
  for (const row of ctx.db.all('SELECT * FROM records')) {
    const rec = api.toRecord(ctx.db, row)
    if (row.status === 'active') assert.deepEqual(api.verified(ctx, rec, none), { ...api.verified(ctx, rec, none), ok: true })
    for (const h of rec.history) {
      const text = ctx.io.read(`records/${h.hash}.md`)
      assert.equal(api.sha256(text), h.hash)
      const meta = JSON.parse(text.slice(4, text.indexOf('\n---\n')))
      for (const e of meta.evidence) assert.equal(ctx.db.get('SELECT hash FROM sources WHERE id = ?', e.source_id).hash, e.source_hash)
    }
  }
}

test('a job cleans a v1.2.28 Knowledge store once, also with Knowledge off', async () => {
  const { w, ctx, src, first, second, clean } = await oldVault()
  ctx.db.close()
  assert.ok(leaks(vault(w.home)).some(f => f === 'index.sqlite') && leaks(vault(w.home)).some(f => f === 'state.sqlite'))
  await job(w)
  assert.deepEqual(leaks(vault(w.home)), [])
  assert.equal(host.knowledgeFlag(w.home), false)

  // v1.2.28 still reads everything: record, history, evidence and search.
  const back = await oldHost.openStore(w.home, w.env)
  const read = args => oldStore.read(back, { args, facts, now, linkStatus: none })
  try {
    verifyStore(back, oldStore)
    const rec = read({ id: first.id })
    assert.deepEqual([rec.revision, rec.body], [2, 'Orchids like light.'])
    assert.equal(read({ id: first.id, section: 'evidence' }).passages[0].text, 'Water them weekly.')
    assert.equal(read({ id: first.id, section: 'history' }).history.filter(h => h.hash).length, 2)
    const source = store.read(back, { args: { id: src.source_id, section: 'source' }, facts, now, linkStatus: none })
    assert.equal(source.text, `Orchids need light.\nPair ${'*'.repeat(link().length)} é\n\nWater them weekly.`)
    assert.equal(source.title, `Orchids ${'*'.repeat(link('title').length)}`)
    assert.equal(read({ id: clean.id }).hash, clean.hash)
    // A retry of an old write returns the current hash.
    assert.equal(write(back, 'rec-2', { id: first.id, expected_revision: 1, expected_hash: first.hash, kind: 'page', title: 'Care', body: 'Orchids like light.', evidence: cite(src, 4, 4) }).hash, rec.hash)
    assert.notEqual(rec.hash, second.hash)
    const index = await oldHost.openIndex(w.home, w.env)
    try {
      const found = q => oldSearch.search(back, index.db, { args: { query: q }, facts, now, linkStatus: none }).results
      assert.equal(found('orchids light')[0].id, first.id)
      assert.equal(found('first wording')[0].match, 'superseded')
    } finally { index.db.close() }
  } finally { back.db.close() }

  // Once per version: the next job leaves every byte alone.
  const before = bytes(vault(w.home))
  await job(w)
  assert.deepEqual(bytes(vault(w.home)), before)
})

test('a bot without a Knowledge store gets none', async () => {
  const w = fakeWorld()
  fs.mkdirSync(join(w.home, 'mind'), { recursive: true })
  await job(w)
  assert.equal(fs.existsSync(vault(w.home)), false)
  fs.mkdirSync(vault(w.home))
  await job(w)
  assert.deepEqual(fs.readdirSync(vault(w.home)), [])
})

for (const [where, patch] of [
  ['between published files', "let n = 0; const rename = fsOps.rename; fsOps.rename = (a, b) => { rename(a, b); if (/records/.test(b) && ++n === 2) process.kill(process.pid, 'SIGKILL') }"],
  ['after the rows, before the old bytes go', "const exec = DatabaseSync.prototype.exec; DatabaseSync.prototype.exec = function (sql) { if (sql === 'VACUUM') process.kill(process.pid, 'SIGKILL'); return exec.call(this, sql) }"],
]) {
  test(`a stop ${where} loses nothing and the next job finishes`, { skip: process.platform === 'win32' }, async () => {
    const { w, ctx } = await oldVault()
    ctx.db.close()
    const script = `import { DatabaseSync } from 'node:sqlite'; import { fsOps } from ${JSON.stringify(new URL('../lib/platform.mjs', import.meta.url).href)}; import * as host from ${JSON.stringify(new URL('../lib/knowledge/host.mjs', import.meta.url).href)}; ${patch}; await host.rescrubStore(${JSON.stringify(w.home)})`
    const stopped = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...w.env }, encoding: 'utf8' })
    assert.equal(stopped.signal, 'SIGKILL', stopped.stderr)
    const half = await host.openStore(w.home, w.env)
    verifyStore(half)
    half.db.close()
    await job(w)
    assert.deepEqual(leaks(vault(w.home)), [])
    const ctx2 = await host.openStore(w.home, w.env)
    try { verifyStore(ctx2) } finally { ctx2.db.close() }
  })
}

test('a reader inside a snapshot keeps it, and a later job removes the old bytes', async () => {
  const { w, ctx, first } = await oldVault()
  const hash = ctx.db.get('SELECT hash FROM records WHERE id = ?', first.id).hash
  ctx.db.exec('BEGIN')
  ctx.db.get('SELECT COUNT(*) AS n FROM records')
  const held = await host.rescrubStore(w.home, w.env, { busyMs: 50 })
  assert.equal(held.status, 'pending')
  assert.equal(ctx.db.get('SELECT hash FROM records WHERE id = ?', first.id).hash, hash)
  // Another open of the store removes nothing the snapshot still names.
  ;(await host.openStore(w.home, w.env)).db.close()
  verifyStore(ctx, oldStore)
  assert.match(ctx.io.read(`records/${hash}.md`), /Orchids like light/)
  ctx.db.exec('COMMIT')
  // The same open process reads the cleaned state now.
  verifyStore(ctx, oldStore)
  await job(w)
  ctx.db.close()
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('a Node without SQLite reports the store and changes nothing', async () => {
  const { w, ctx } = await oldVault()
  ctx.db.close()
  const before = bytes(vault(w.home))
  assert.equal((await host.rescrubStore(w.home, w.env, { nodeVersion: '20.0.0' })).status, 'unsupported')
  assert.deepEqual(bytes(vault(w.home)), before)
})

test('an index that cannot be opened is removed with its old terms', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  if (!DatabaseSync.prototype.enableDefensive) return t.skip('this Node cannot edit a SQLite schema')
  const { w, ctx } = await oldVault()
  ctx.db.close()
  // Another module's table, as FTS5 looks to a Node built without it.
  const db = new DatabaseSync(join(vault(w.home), 'index.sqlite'))
  db.enableDefensive(false)
  db.exec('PRAGMA writable_schema = ON')
  db.exec("UPDATE sqlite_master SET sql = replace(sql, 'fts5', 'nosuchmodule') WHERE sql LIKE '%fts5%'")
  db.close()
  assert.equal((await host.rescrubStore(w.home, w.env)).status, 'clean')
  assert.equal(fs.existsSync(join(vault(w.home), 'index.sqlite')), false)
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('sources that differ only in the secret both stay, with their citations', async () => {
  const w = fakeWorld()
  const ctx = await oldHost.openStore(w.home, w.env)
  const a = ingest(ctx, 'a', `Invite ${link('aaa')}\n`)
  const b = ingest(ctx, 'b', `Invite ${link('bbb')}\n`)
  for (const [id, src] of [['ra', a], ['rb', b]]) write(ctx, id, { kind: 'page', title: `Page ${id}`, body: `Body ${id}.`, evidence: cite(src) })
  ctx.db.close()
  await job(w)
  assert.deepEqual(leaks(vault(w.home)), [])
  const after = await host.openStore(w.home, w.env)
  try {
    verifyStore(after)
    assert.deepEqual(after.db.all('SELECT id FROM sources ORDER BY id').map(r => r.id), [a.source_id, b.source_id].sort())
  } finally { after.db.close() }
})

test('wording the owner excluded stays withheld in its masked form', async () => {
  const w = fakeWorld()
  const ctx = await oldHost.openStore(w.home, w.env)
  const src = ingest(ctx, 'src', `Private plan ${link()}\nSecond private line.\nPublic line.\n`)
  const rec = write(ctx, 'rec', { kind: 'page', title: 'Plan', body: `The plan ${link()}`, evidence: cite(src, 1, 2) })
  oldStore.exclude(ctx, { target: rec.id, expected_hash: rec.hash, approval })
  ctx.db.close()
  await job(w)
  assert.deepEqual(leaks(vault(w.home)), [])
  const after = await host.openStore(w.home, w.env)
  try {
    const out = store.read(after, { args: { id: src.source_id, section: 'source' }, facts, now, linkStatus: none })
    assert.equal(out.withheld_lines, 2)
    assert.doesNotMatch(out.text, /private/i)
    assert.match(out.text, /Public line/)
    assert.throws(() => store.write(after, { args: { request_id: 'again', records: [{ kind: 'page', title: 'New', body: redact(`The plan ${link()}`, [], true), evidence: cite(src, 3, 3) }] }, facts, now, linkStatus: none, secretCheck: () => false }), /excluded/)
  } finally { after.db.close() }
})

// Time as a slow disk would spend it: every read of a retained file and every
// rename takes that long on the clock, and nothing really waits.
async function slowDisk({ read = 0, rename = 0 }, fn) {
  const disk = { now: Date.now(), reads: 0, clock: () => disk.now }
  const real = { now: Date.now, read: fs.readFileSync, rename: fs.renameSync }
  const { fsOps } = await import('../lib/platform.mjs')
  const move = fsOps.rename
  Date.now = disk.clock
  fs.readFileSync = (path, ...rest) => { if (/knowledge.(records|sources)/.test(String(path))) { disk.reads++; disk.now += read } return real.read(path, ...rest) }
  fsOps.rename = (from, to) => { if (/knowledge.(records|sources)/.test(String(to))) disk.now += rename; return move(from, to) }
  syncBuiltinESMExports()
  try { return await fn(disk) } finally {
    Date.now = real.now
    fs.readFileSync = real.read
    fsOps.rename = move
    syncBuiltinESMExports()
  }
}

const chatId = n => `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`
async function manySources(w, n) {
  const ctx = await oldHost.openStore(w.home, w.env)
  for (let i = 0; i < n; i++) ingest(ctx, `s${i}`, `Entry ${i} ${link(String(i))}\n`)
  ctx.db.close()
}

test('a store too large for one job is cleaned over several, after the input of each', async () => {
  const w = fakeWorld()
  fs.writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  await manySources(w, 60)
  await slowDisk({ read: 600, rename: 300 }, async disk => {
    let jobs = 0
    for (let left = 1; left; left = leaks(vault(w.home)).length) {
      assert.ok(++jobs < 20)
      const orca = fakeOrca()
      const chat = { id: chatId(jobs), title: 'Orchids', lastActivityAt: +now + jobs, lastAsked: 'hello' }
      orca.state.chats = [chat]
      orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: `Orchid text ${jobs}.` }] }
      const started = disk.now
      const agentRead = orca.agentRead
      let readAt = null
      orca.agentRead = async (...args) => { readAt ??= disk.now; return agentRead(...args) }
      const result = await job(w, 'dream', { orca, now: new Date(+now + jobs), clock: disk.clock })
      // The chat was read with the whole window left, then the vault.
      assert.deepEqual([result.run, result.sessions.read, readAt - started], [true, 1, 0])
      assert.ok(disk.now - started < 17000, String(disk.now - started))
      const half = await host.openStore(w.home, w.env)
      try { verifyStore(half) } finally { half.db.close() }
    }
    assert.ok(jobs > 2, String(jobs))
  })
  assert.equal((await host.rescrubStore(w.home, w.env)).status, 'clean')
})

test('cleaning waits when the job input used the time, and a backfill never cleans', async () => {
  const w = fakeWorld()
  fs.writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  await manySources(w, 3)
  const orca = fakeOrca()
  orca.state.chats = [{ id: chatId(1), title: 'Orchids', lastActivityAt: +now, lastAsked: 'hello' }]
  orca.state.reads[chatId(1)] = { entries: [{ kind: 'message', role: 'user', text: 'Orchid text.' }] }
  const before = bytes(join(vault(w.home), 'sources'))
  await slowDisk({}, async disk => {
    const agentRead = orca.agentRead
    orca.agentRead = async (...args) => { disk.now += 44500; return agentRead(...args) }
    assert.equal((await job(w, 'dream', { orca, clock: disk.clock })).run, true)
    assert.equal((await job(w, 'dream', { orca, clock: disk.clock, backfill: { sinceMs: +now - 86400000 } })).run, true)
    assert.equal(disk.reads, 0)
  })
  assert.deepEqual(bytes(join(vault(w.home), 'sources')), before)
  await job(w)
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('no time means no work, also before the first scan, a repeat and the compaction', async () => {
  const w = fakeWorld()
  await manySources(w, 3)
  await slowDisk({}, async disk => {
    assert.equal((await host.rescrubStore(w.home, w.env, { budgetMs: -1 })).status, 'pending')
    assert.equal(disk.reads, 0)
  })
  // Another process writes between every plan and its first batch.
  const ctx = await host.openStore(w.home, w.env)
  const other = await oldHost.openStore(w.home, w.env)
  try {
    const { immediate } = ctx.db
    let n = 0
    await slowDisk({}, async disk => {
      ctx.db.immediate = fn => { ingest(other, `busy${n}`, `Busy ${n++}\n`); disk.now += 100; return immediate(fn) }
      const out = rescrub(ctx, { mask: ctx.mask, version: REDACT_VERSION, deadline: disk.now + 2000 })
      assert.equal(out.status, 'pending')
      assert.ok(n > 5 && n < 30, String(n))
    })
    ctx.db.immediate = immediate
    // The rows are clean at the end of the time: compaction waits for the next job.
    const { exec } = ctx.db
    ctx.db.exec = sql => { assert.notEqual(sql, 'VACUUM'); return exec(sql) }
    assert.equal(rescrub(ctx, { mask: ctx.mask, version: REDACT_VERSION }).status, 'sweep')
  } finally { other.db.close(); ctx.db.close() }
  assert.ok(leaks(vault(w.home)).length)
  assert.equal((await host.rescrubStore(w.home, w.env)).status, 'clean')
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('one source with more citing revisions than fit in one job still gets done', async () => {
  const w = fakeWorld()
  const ctx = await oldHost.openStore(w.home, w.env)
  const src = ingest(ctx, 'src', `Shared ${link()}\n`)
  for (let i = 0; i < 40; i++) write(ctx, `r${i}`, { kind: 'page', title: `Page ${i}`, body: `Body ${i}.`, evidence: cite(src) })
  ctx.db.close()
  await slowDisk({ rename: 1000 }, async () => {
    let jobs = 1
    while ((await host.rescrubStore(w.home, w.env)).status !== 'clean') {
      assert.ok(++jobs < 10)
      const half = await host.openStore(w.home, w.env)
      try { verifyStore(half) } finally { half.db.close() }
    }
    assert.ok(jobs > 1)
  })
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('a replaced file that cannot be removed keeps the store pending', { skip: process.platform === 'win32' }, async () => {
  const w = fakeWorld()
  await manySources(w, 2)
  const real = fs.rmSync
  fs.rmSync = (path, ...rest) => { if (/knowledge.sources/.test(String(path))) throw Object.assign(new Error('synthetic'), { code: 'EPERM' }); return real(path, ...rest) }
  syncBuiltinESMExports()
  try { assert.equal((await host.rescrubStore(w.home, w.env)).status, 'pending') } finally { fs.rmSync = real; syncBuiltinESMExports() }
  assert.equal(leaks(join(vault(w.home), 'sources')).length, 2)
  const result = await job(w)
  assert.equal(result.notes, undefined)
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('two jobs at once: neither marks a store clean that the other still cleans', async () => {
  const { w, ctx, plain } = await oldVault()
  await job(w)
  const late = ingest(ctx, 'late', `Late ${link('late')}\n`)
  write(ctx, 'late-rec', { kind: 'page', title: 'Late', body: `Late ${link('body')}`, evidence: [...cite(late), ...cite(plain)] })
  const a = await host.openStore(w.home, w.env)
  const b = await host.openStore(w.home, w.env)
  const opts = { mask: a.mask, version: REDACT_VERSION }
  const phase = () => store.rescrubMark(a.db).phase
  try {
    // B replaces the rows after A looked at the mark, and stops there.
    const { snapshot } = a.db
    let ran = false
    a.db.snapshot = fn => { const out = snapshot(fn); if (!ran) { ran = true; assert.equal(rescrub(b, opts).status, 'sweep') } return out }
    const out = rescrub(a, opts)
    assert.deepEqual([out.status, phase()], ['sweep', 'sweep'])
    // A write after the sweep: this pass may not call the store clean.
    assert.ok(compact(a.db))
    ingest(ctx, 'later', `Later ${link('later')}\n`)
    assert.equal(finish(a, { version: REDACT_VERSION, stamp: out.stamp }), false)
    assert.equal(phase(), 'sweep')
  } finally { a.db.close(); b.db.close(); ctx.db.close() }
  await job(w)
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('a capture receipt that changes without a new generation is cleaned too', async () => {
  const { w, ctx } = await oldVault()
  await job(w)
  store.failCapture(ctx, { batch: 'b', chunk: 'c', reason: `Failed ${link('reason')}`, now: new Date(+now + 1000) })
  ctx.db.close()
  await job(w)
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('a retry of an old capture returns the size of the cleaned text', async () => {
  const w = fakeWorld()
  const ctx = await oldHost.openStore(w.home, w.env)
  const text = `Pair orca://pair/?value=${SECRET}éé日本\n`
  const first = ingest(ctx, 'multi', text)
  ctx.db.close()
  await job(w)
  const after = await host.openStore(w.home, w.env)
  try {
    const row = after.db.get('SELECT hash, bytes FROM sources WHERE id = ?', first.source_id)
    const again = ingest(after, 'multi', text)
    assert.equal(again.replayed, true)
    assert.deepEqual([again.hash, again.bytes], [row.hash, row.bytes])
    assert.equal(again.bytes, Buffer.byteLength(after.io.read(`sources/${again.hash}.txt`)))
    assert.notEqual(again.bytes, first.bytes)
  } finally { after.db.close() }
})

test('text a v1.2.28 process saves is masked in every read before the next job', async () => {
  const { w, ctx } = await oldVault()
  await job(w)
  fs.writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
  // The old process saves a passage and a record with a pairing link. The
  // link in the long body lies across the end of a read window.
  const src = ingest(ctx, 'late', `Late words\nsource ${link('late')} end\n`, `Title ${link('title')}`)
  const rec = write(ctx, 'late-rec', { kind: 'page', title: `Late ${link('name')}`, aliases: [`alias ${link('alias')}`], body: `Late body ${link('body')} end. ${'x'.repeat(400)}`, evidence: cite(src, 1, 2) })
  const before = bytes(join(vault(w.home), 'records'))
  const now2 = new Date(+now + 1000)
  const review = await host.openStoreReadOnly(w.home, w.env)
  const chat = await host.openStore(w.home, w.env)
  const index = await host.openIndex(w.home, w.env)
  try {
    const out = {}
    for (const section of ['record', 'evidence', 'history']) out[`review ${section}`] = reviewRecord(review.ctx, { id: rec.id, section, facts, now: now2, linkStatus: none })
    const read = args => store.read(chat, { args, facts, now: now2, linkStatus: none })
    out.record = read({ id: rec.id })
    out.window = read({ id: rec.id, offset: 0, limit: 30 })
    out.rest = read({ id: rec.id, offset: 30, limit: 300 })
    out.evidence = read({ id: rec.id, section: 'evidence' })
    out.source = read({ id: src.source_id, section: 'source' })
    out.column = read({ id: src.source_id, section: 'source', offset: 1, column: 20 })
    out.list = store.list(chat, { args: {}, now: now2, linkStatus: none })
    out.search = search.search(chat, index.db, { args: { query: 'late body' }, facts, now: now2, linkStatus: none })
    for (const [name, value] of Object.entries(out)) assert.doesNotMatch(JSON.stringify(value), /zebra|fixture|orca:\/\/|value=/i, name)
    assert.equal(out['review record'].body, `Late body ${'*'.repeat(link('body').length)} end. ${'x'.repeat(400)}`)
    assert.equal(out['review evidence'].passages[0].text, `Late words\nsource ${'*'.repeat(link('late').length)} end`)
    assert.equal(out.search.results[0].id, rec.id)
    assert.equal(out.search.results[0].passage.text, out.evidence.passages[0].text)
  } finally { index.db.close(); chat.db.close(); review.close(); ctx.db.close() }
  // Reading changed nothing that is stored; the next job does.
  assert.deepEqual(bytes(join(vault(w.home), 'records')), before)
  assert.match((await job(w)).notes.join(), /Restart the open sessions/)
  assert.deepEqual(leaks(vault(w.home)), [])
})

for (const [what, damage] of [
  ['a missing source file', dir => fs.unlinkSync(join(dir, 'sources', fs.readdirSync(join(dir, 'sources'))[0]))],
  ['a changed record file', dir => fs.appendFileSync(join(dir, 'records', fs.readdirSync(join(dir, 'records'))[0]), 'x')],
  ['a damaged database', dir => fs.writeFileSync(join(dir, 'state.sqlite'), 'not a database')],
  ['a missing database', dir => fs.unlinkSync(join(dir, 'state.sqlite'))],
]) {
  test(`a store with ${what} is left alone, reported, and stops no job`, async () => {
    const { w, ctx } = await oldVault()
    ctx.db.close()
    damage(vault(w.home))
    archiveSources(w.home, [{ id: 'chat', messages: [{ role: 'user', text: 'Orchids need light.', at: +now }] }], w.env)
    const files = () => walk(vault(w.home)).filter(f => !/sqlite/.test(f)).map(f => [f, fs.readFileSync(f, 'utf8')])
    const before = files()
    const result = await job(w, 'dream', { force: true })
    assert.equal(result.run, true)
    assert.match(result.notes.join(), /Knowledge store is damaged/)
    assert.match(jobHealth(w.home, 'dream', null, w.env).reason, /Knowledge store is damaged/)
    assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'awaiting_report')
    assert.deepEqual(files(), before)
    assert.equal(readState(w.home, w.env).coverage.scrubVersion, REDACT_VERSION)
  })
}

test('Knowledge text an open v1.2.28 process writes after the cleaning is cleaned again', async () => {
  const { w, ctx, plain } = await oldVault()
  assert.equal((await job(w)).notes, undefined)
  assert.deepEqual(leaks(join(vault(w.home), 'sources')), [])
  // ctx is the store as the old process opened it before the update.
  const late = ingest(ctx, 'late', `Late ${link('late')}\n`)
  write(ctx, 'late-rec', { kind: 'page', title: 'Late', body: `Late body ${link('late')}`, evidence: [...cite(late), ...cite(plain)] })
  const index = await oldHost.openIndex(w.home, w.env)
  oldSearch.reindex(ctx, index.db)
  index.db.close()
  const result = await job(w)
  ctx.db.close()
  assert.deepEqual(leaks(vault(w.home)), [])
  assert.match(result.notes.join(), /Restart the open sessions/)
  assert.match(jobHealth(w.home, 'dream', null, w.env).reason, /Restart the open sessions/)
  const after = await host.openStore(w.home, w.env)
  try { verifyStore(after) } finally { after.db.close() }
})

const chat = (id, tail, title = 'Orchids') => [{ id, title, messages: [{ role: 'user', text: `Orchids ${link(tail)}`, at: +now }] }]
const coverageLeaks = w => leaks(join(w.home, 'mind/coverage')).filter(f => f.startsWith('sources'))

test('a running v1.2.28 MCP server that lowers the redaction version is noticed and undone', async () => {
  const w = fakeWorld()
  fs.mkdirSync(join(w.home, 'mind'), { recursive: true })
  oldCoverage.archiveSources(w.home, chat('one', 'one'), w.env)
  const stub = join(w.root, 'orca-stub.mjs')
  fs.writeFileSync(stub, `#!${process.execPath}\nconsole.log(JSON.stringify({ ok: false, error: { code: 'unsupported', message: 'synthetic' } }))\n`, { mode: 0o755 })
  const child = spawn(process.execPath, [join(oldRoot, 'plugin/bin/mcp.mjs'), '--bot', w.bot], { env: { PATH: '', HOME: w.root, ...w.env, ORCA_GOALS_ORCA_BIN: stub }, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const call = async (method, params) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'); return JSON.parse((await lines.next()).value).result }
  try {
    await call('initialize', {})
    assert.equal((await job(w, 'memory-upkeep')).notes, undefined)
    assert.equal(readState(w.home, w.env).coverage.scrubVersion, REDACT_VERSION)
    await call('tools/call', { name: 'source_signal_collect', arguments: { job: 'memory-upkeep' } })
    assert.ok(readState(w.home, w.env).coverage.scrubVersion < REDACT_VERSION)
    const result = await job(w, 'memory-upkeep')
    assert.equal(readState(w.home, w.env).coverage.scrubVersion, REDACT_VERSION)
    assert.match(result.notes.join(), /Restart the open sessions/)
  } finally {
    child.stdin.end()
    await new Promise(resolve => child.once('close', resolve))
  }
})

test('text a v1.2.28 process adds without lowering the version is cleaned by the next job', async () => {
  const w = fakeWorld()
  archiveSources(w.home, chat('one', 'one'), w.env)
  await job(w)
  oldCoverage.archiveSources(w.home, chat('two', 'two', `Invite ${link('title')}`), w.env)
  assert.equal(readState(w.home, w.env).coverage.scrubVersion, REDACT_VERSION)
  assert.equal(coverageLeaks(w).length, 1)
  const result = await job(w)
  assert.deepEqual(coverageLeaks(w), [])
  assert.doesNotMatch(JSON.stringify(readState(w.home, w.env).coverage), new RegExp(SECRET))
  assert.match(result.notes.join(), /Restart the open sessions/)
  // The note ends by itself, and an unchanged store is not reported again.
  const at = readState(w.home, w.env).coverage.olderWriterAt
  await job(w)
  assert.equal(readState(w.home, w.env).coverage.olderWriterAt, at)
  updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, olderWriterAt: Date.now() - 2 * 86400000 } }), w.env)
  assert.equal((await job(w)).notes, undefined)
})

test('replaced coverage parts go with the first run after the writer grace', () => {
  const w = fakeWorld()
  oldCoverage.archiveSources(w.home, chat('one', 'one', `Invite ${link('title')}`), w.env)
  const parts = join(w.home, 'mind/coverage/state')
  assert.ok(leaks(parts).length)
  maintainCoverage(w.home, w.env)
  // Within the grace a writer or reader may still use them: they stay.
  const held = leaks(parts)
  assert.ok(held.length)
  // No other write happens in between: only time passes.
  const past = new Date(Date.now() - 11 * 60000)
  for (const f of held) fs.utimesSync(join(parts, f), past, past)
  maintainCoverage(w.home, w.env)
  assert.deepEqual(leaks(join(w.home, 'mind')), [])
  assert.equal(readState(w.home, w.env).coverage.scrubVersion, REDACT_VERSION)
  assert.ok(prepareCoverage(w.home, 'dream', { env: w.env }))
})

test('search finds cleaned records with the current version too', async () => {
  const { w, ctx, first } = await oldVault()
  ctx.db.close()
  await job(w)
  const after = await host.openStore(w.home, w.env)
  const index = await host.openIndex(w.home, w.env)
  try {
    assert.equal(search.search(after, index.db, { args: { query: 'orchids light' }, facts, now, linkStatus: none }).results[0].id, first.id)
  } finally { index.db.close(); after.db.close() }
})
