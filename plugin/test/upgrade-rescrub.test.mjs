// An upgrade from v1.2.28 cleans what that version retained, and survives a
// process of that version that still runs. The old side is the real v1.2.28
// code from git history. All data is synthetic.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test as run } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as host from '../lib/knowledge/host.mjs'
import { collectLeftovers, compact, finish, rescrub, vacuumMs } from '../lib/knowledge/rescrub.mjs'
import { knowledgeTools } from '../lib/knowledge/index.mjs'
import { knowledgeReview } from '../lib/knowledge-review.mjs'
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
// Without the full Git history there is no old side to run; CI has it and must.
let history = true
try { execFileSync('git', ['cat-file', '-e', `${V1228}^{commit}`], { cwd: join(pluginRoot, '..'), stdio: 'ignore' }) } catch { history = Boolean(process.env.CI) }
const test = history ? run : name => run(name, { skip: 'The upgrade proof needs v1.2.28 from the full Git history.' }, () => {})
if (history) execFileSync('tar', ['-x', '-C', oldRoot], { input: execFileSync('git', ['archive', V1228, 'plugin'], { cwd: join(pluginRoot, '..'), maxBuffer: 64 * 1024 * 1024 }) })
const old = async path => history ? import(pathToFileURL(join(oldRoot, 'plugin', path))) : {}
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
// rename takes that long on the clock (records: only the reads of record
// files), and nothing really waits.
async function slowDisk({ read = 0, rename = 0, records = 0 }, fn) {
  const disk = { now: Date.now(), reads: 0, clock: () => disk.now }
  const real = { now: Date.now, read: fs.readFileSync, rename: fs.renameSync }
  const { fsOps } = await import('../lib/platform.mjs')
  const move = fsOps.rename
  Date.now = disk.clock
  fs.readFileSync = (path, ...rest) => { if (/knowledge.(records|sources)/.test(String(path))) { disk.reads++; disk.now += read + (/knowledge.records/.test(String(path)) ? records : 0) } return real.read(path, ...rest) }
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

// One source cited by n revisions, and one of its own, on a slow disk.
async function heavySource(n) {
  const w = fakeWorld()
  fs.mkdirSync(join(w.home, 'mind'), { recursive: true })
  const ctx = await oldHost.openStore(w.home, w.env)
  const src = ingest(ctx, 'src', `Shared ${link()}\n`)
  const other = ingest(ctx, 'other', `Other ${link('other')}\n`)
  for (let i = 0; i < n; i++) write(ctx, `r${i}`, { kind: 'page', title: `Page ${i}`, body: `Body ${i}.`, evidence: cite(src) })
  ctx.db.close()
  const hashOf = async id => { const c = await host.openStore(w.home, w.env); try { verifyStore(c); return c.io.read(`sources/${c.db.get('SELECT hash FROM sources WHERE id = ?', id).hash}.txt`) } finally { c.db.close() } }
  return { w, src, other, text: hashOf }
}

test('a try cut short by the input of the job is no failure, and the next quiet job has the full time', async () => {
  const { w, src, text } = await heavySource(20)
  fs.writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  await slowDisk({ read: 600, rename: 300 }, async disk => {
    // 34 seconds of input leave 11 for the cleaning: enough to go on with the
    // scan, never for the source with its 20 records.
    for (let n = 1; n <= 6; n++) {
      const orca = fakeOrca()
      const chat = { id: chatId(n), title: 'Orchids', lastActivityAt: +now + n, lastAsked: 'hello' }
      orca.state.chats = [chat]
      orca.state.reads[chat.id] = { entries: [{ kind: 'message', role: 'user', text: `Orchid text ${n}.` }] }
      const agentRead = orca.agentRead
      let read = false
      orca.agentRead = async (...args) => { if (!read) { read = true; disk.now += 34000 }; return agentRead(...args) }
      const at = disk.now
      const result = await job(w, 'dream', { orca, now: new Date(+now + n), clock: disk.clock })
      assert.ok(read && disk.now - at < 47000, String(disk.now - at))
      assert.match(result.notes.join(), /not fully cleaned yet/)
      assert.doesNotMatch(result.notes.join(), /very many records/)
      assert.match(await text(src.source_id), new RegExp(SECRET))
    }
    assert.doesNotMatch((await job(w, 'dream', { clock: disk.clock })).notes?.join() || '', /very many records/)
    assert.doesNotMatch(await text(src.source_id), new RegExp(SECRET))
    await job(w, 'dream', { clock: disk.clock })
    assert.deepEqual(leaks(vault(w.home)), [])
  })
})

test('a source that never fits undoes no other cleaning, also not of later text', async () => {
  const { w, src, other, text } = await heavySource(60)
  const old = await oldHost.openStore(w.home, w.env)
  try {
    await slowDisk({ records: 600 }, async disk => {
      let result
      let jobs = 0
      do { assert.ok(++jobs < 12); result = await job(w, 'dream', { clock: disk.clock }) } while (!/very many records/.test(result.notes?.join()))
      assert.doesNotMatch(await text(other.source_id), new RegExp(SECRET))
      // Small items that take no time on this disk, one before each job.
      for (let n = 0; n < 3; n++) {
        const late = ingest(old, `late${n}`, `Late ${link(`late${n}`)}\n`)
        await job(w, 'dream', { clock: disk.clock })
        assert.doesNotMatch(await text(late.source_id), new RegExp(SECRET))
        assert.match(await text(src.source_id), new RegExp(SECRET))
      }
    })
  } finally { old.db.close() }
})

test('cleaning only the title of a source reads none of the revisions that cite it', async () => {
  const w = fakeWorld()
  const ctx = await oldHost.openStore(w.home, w.env)
  const src = ingest(ctx, 'src', 'Shared words.\n', `Shared ${link('title')}`)
  for (let i = 0; i < 100; i++) write(ctx, `r${i}`, { kind: 'page', title: `Page ${i}`, body: `Body ${i}.`, evidence: cite(src) })
  const dirty = write(ctx, 'dirty', { kind: 'page', title: 'Own', body: `Own ${link('body')}`, evidence: cite(src) })
  ctx.db.close()
  const c = await host.openStore(w.home, w.env)
  try {
    const { read } = c.io
    const { immediate } = c.db
    let cleaning = false
    const reads = []
    await slowDisk({}, async disk => {
      // Every read after the scan takes 600 ms.
      c.db.immediate = fn => { cleaning = store.rescrubMark(c.db)?.phase === 'sweep'; return immediate(fn) }
      c.io.read = name => { if (cleaning) { reads.push(name); disk.now += 600 } return read(name) }
      assert.equal(rescrub(c, { mask: c.mask, version: REDACT_VERSION, deadline: disk.now + 15000 }).status, 'sweep')
    })
    // The source, and the one record that needs cleaning itself: old, new file.
    assert.deepEqual(reads.filter(n => /sources/.test(n)).length, 1)
    assert.deepEqual(reads.filter(n => /records/.test(n)), [`records/${dirty.hash}.md`, `records/${c.db.get('SELECT hash FROM records WHERE id = ?', dirty.id).hash}.md`])
    verifyStore(c)
    assert.equal(c.db.get('SELECT title FROM sources').title, `Shared ${'*'.repeat(link('title').length)}`)
  } finally { c.db.close() }
  await job(w)
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('no record is read after the time of a source is up', async () => {
  const { w } = await heavySource(10)
  const c = await host.openStore(w.home, w.env)
  const { read } = c.io
  const { immediate } = c.db
  try {
    await slowDisk({}, async disk => {
      const end = disk.now + 4500
      let cleaning = false
      let reads = 0
      c.db.immediate = fn => { cleaning = store.rescrubMark(c.db)?.phase === 'sweep'; return immediate(fn) }
      c.io.read = name => { if (cleaning) { assert.ok(disk.now <= end, name); reads++; disk.now += 600 } return read(name) }
      assert.equal(rescrub(c, { mask: c.mask, version: REDACT_VERSION, deadline: end }).status, 'pending')
      assert.ok(reads > 5, String(reads))
    })
  } finally { c.db.close() }
})

test('a vault file that is lost or replaced after the cleaning is reported, not repaired', async () => {
  const { w, ctx, clean, src } = await oldVault()
  ctx.db.close()
  await job(w)
  const c = await host.openStore(w.home, w.env)
  const source = `sources/${c.db.get('SELECT hash FROM sources WHERE id = ?', src.source_id).hash}.txt`
  c.db.close()
  for (const name of [`records/${clean.hash}.md`, source]) {
    const file = join(vault(w.home), name)
    const good = fs.readFileSync(file)
    const report = async () => assert.match((await job(w)).notes.join(), /Knowledge store is damaged/, name)
    fs.unlinkSync(file)
    await report()
    await report()
    assert.equal(fs.existsSync(file), false)
    fs.writeFileSync(file, 'other text')
    await report()
    assert.equal(fs.readFileSync(file, 'utf8'), 'other text')
    // Restored: read again, and clean without another sweep.
    fs.writeFileSync(file, good)
    const { exec } = DatabaseSync.prototype
    DatabaseSync.prototype.exec = function (sql) { assert.notEqual(sql, 'VACUUM'); return exec.call(this, sql) }
    try { assert.equal((await job(w)).notes, undefined) } finally { DatabaseSync.prototype.exec = exec }
  }
})

test('a slow look at the files goes on in the next job and holds up no cleaning', async () => {
  const w = fakeWorld()
  await manySources(w, 60)
  assert.equal((await host.rescrubStore(w.home, w.env)).status, 'clean')
  const old = await oldHost.openStore(w.home, w.env)
  const late = ingest(old, 'late', `Late ${link('late')}\n`)
  old.db.close()
  const c = await host.openStore(w.home, w.env)
  const { stat } = c.io
  const looked = []
  try {
    await slowDisk({}, async disk => {
      c.io.stat = name => { looked.push(name); disk.now += 1000; return stat(name) }
      const run = () => rescrub(c, { mask: c.mask, version: REDACT_VERSION, deadline: disk.now + 15000 }).status
      // 61 files, 15 looks for each job: the new text does not wait for them.
      assert.equal(run(), 'sweep')
      assert.doesNotMatch(c.io.read(`sources/${c.db.get('SELECT hash FROM sources WHERE id = ?', late.source_id).hash}.txt`), new RegExp(SECRET))
      // The look goes on where it stopped, so a lost file is found.
      const first = looked[0]
      fs.unlinkSync(join(vault(w.home), c.db.all('SELECT hash FROM sources ORDER BY hash').map(r => `sources/${r.hash}.txt`).findLast(name => !looked.includes(name))))
      let jobs = 0
      assert.throws(() => { while (++jobs < 14) run() }, /missing or damaged/)
      assert.ok(jobs > 2, String(jobs))
      assert.ok(looked.indexOf(first, 1) >= 60, String(looked.indexOf(first, 1)))
    })
  } finally { c.db.close() }
})

test('a changed store is swept also when no live row needs a change', async () => {
  const { w, ctx } = await oldVault()
  await job(w)
  // The old text is replaced before the job; the WAL still holds it.
  for (const reason of [`Failed ${link('reason')}`, 'Failed']) store.failCapture(ctx, { batch: 'b', chunk: 'c', reason, now })
  assert.ok(leaks(vault(w.home)).length)
  assert.equal(ctx.db.get('SELECT COUNT(*) AS n FROM captures WHERE instr(reason, ?)', SECRET).n, 0)
  // While a reader needs the WAL, the store is not called clean.
  const reader = await host.openStore(w.home, w.env)
  try {
    reader.db.exec('BEGIN')
    reader.db.get('SELECT COUNT(*) AS n FROM captures')
    assert.equal((await host.rescrubStore(w.home, w.env, { busyMs: 50 })).status, 'pending')
    reader.db.exec('COMMIT')
  } finally { reader.db.close() }
  assert.equal((await job(w)).notes, undefined)
  assert.deepEqual(leaks(vault(w.home)), [])
  ctx.db.close()
})

test('a finished compaction of the state is not repeated when the time ends before the index', async () => {
  const { w, ctx } = await oldVault()
  ctx.db.close()
  const { exec } = DatabaseSync.prototype
  let vacuums = 0
  try {
    await slowDisk({}, async disk => {
      DatabaseSync.prototype.exec = function (sql) { if (sql === 'VACUUM') { vacuums++; disk.now += 2000 } return exec.call(this, sql) }
      const run = async () => (await host.rescrubStore(w.home, w.env, { budgetMs: 2500 })).status
      assert.deepEqual([await run(), vacuums], ['pending', 1])
      assert.deepEqual([await run(), vacuums], ['clean', 2])
      // Later text needs a sweep of both again.
      const again = await oldHost.openStore(w.home, w.env)
      ingest(again, 'late', `Late ${link('late')}\n`)
      again.db.close()
      assert.deepEqual([await run(), vacuums], ['pending', 3])
      assert.deepEqual([await run(), vacuums], ['clean', 4])
    })
  } finally { DatabaseSync.prototype.exec = exec }
  assert.deepEqual(leaks(vault(w.home)), [])
})

// The index file alone, with its WAL, as an old or a new process leaves it.
const indexLeaks = w => leaks(vault(w.home)).filter(f => f.startsWith('index'))
const oldIndex = async (w, ctx) => { const index = await oldHost.openIndex(w.home, w.env); oldSearch.reindex(ctx, index.db); return index.db }
const indexMeta = (w, key) => { const db = new DatabaseSync(join(vault(w.home), 'index.sqlite')); try { return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value } finally { db.close() } }

test('a sweep after ordinary writes keeps the masked index, the first pass empties it', async () => {
  const { w, ctx } = await oldVault()
  await job(w)
  assert.equal(indexMeta(w, 'built'), '')
  const find = async query => {
    const chat = await host.openStore(w.home, w.env)
    const index = await host.openIndex(w.home, w.env)
    try { return search.search(chat, index.db, { args: { query }, facts, now, linkStatus: none }) } finally { index.db.close(); chat.db.close() }
  }
  await find('orchids')
  // A note, found once, then a job: it sweeps, and the next search has nothing to do.
  const src = ingest(ctx, 'note', 'Mosses need water.\n')
  const note = write(ctx, 'note-rec', { kind: 'page', title: 'Mosses', body: 'Mosses like water.', evidence: cite(src) })
  assert.equal((await find('mosses')).index.synced, 'rebuilt')
  const { exec } = DatabaseSync.prototype
  let vacuums = 0
  DatabaseSync.prototype.exec = function (sql) { if (sql === 'VACUUM') vacuums++; return exec.call(this, sql) }
  try { await job(w) } finally { DatabaseSync.prototype.exec = exec }
  assert.equal(vacuums, 2)
  const found = await find('mosses')
  assert.deepEqual([found.index.synced, found.results[0].id], ['none', note.id])
  ctx.db.close()
})

for (const opened of [false, true]) {
  test(`an index that a v1.2.28 process leaves after the first pass is purged${opened ? ', also when a new search opened it before the job' : ''}`, async () => {
    const { w, ctx, plain } = await oldVault()
    await job(w)
    const late = ingest(ctx, 'late', `Late ${link('late')}\n`)
    write(ctx, 'late-rec', { kind: 'page', title: `Late ${link('name')}`, body: `Late body ${link('late')}`, evidence: [...cite(late), ...cite(plain)] })
    // The old process stays open, so its WAL is still there.
    const index = await oldIndex(w, ctx)
    assert.ok(indexLeaks(w).length)
    assert.notEqual(indexMeta(w, 'schema'), search.INDEX_SCHEMA)
    if (opened) (await host.openIndex(w.home, w.env)).db.close()
    await job(w)
    assert.deepEqual(leaks(vault(w.home)), [])
    assert.equal(indexMeta(w, 'schema'), search.INDEX_SCHEMA)
    index.close()
    ctx.db.close()
    assert.deepEqual(leaks(vault(w.home)), [])
  })
}

test('a v1.2.28 session that keeps the index open cannot leave unmasked wording in it', async () => {
  const { w, ctx, plain } = await oldVault()
  // As its MCP server does: one handle, opened by a search before the update.
  const index = await oldHost.openIndex(w.home, w.env)
  await job(w)
  const chat = await host.openStore(w.home, w.env)
  const open = await host.openIndex(w.home, w.env)
  const find = query => search.search(chat, open.db, { args: { query, mode: 'any' }, facts, now, linkStatus: none })
  find('orchids')
  for (const seen of [false, true]) {
    write(ctx, `late${seen}`, { kind: 'page', title: `Late ${link('name')}`, body: `Late ${seen} ${link('late')}`, evidence: cite(plain) })
    oldSearch.search(ctx, index.db, { args: { query: 'late' }, facts, now, linkStatus: none })
    assert.ok(indexLeaks(w).length)
    assert.equal(indexMeta(w, 'schema'), search.INDEX_SCHEMA)
    // A new session that has the index open too finds no hidden word.
    if (seen) assert.deepEqual([find(`${SECRET}late`).total, find('late').total], [0, 2])
    await job(w)
    assert.deepEqual(leaks(vault(w.home)), [], String(seen))
  }
  for (const db of [open.db, chat.db, index.db, ctx.db]) db.close()
  assert.deepEqual(leaks(vault(w.home)), [])
})

for (const [what, at, held] of [['before the compaction of the state', 1, false], ['and stays open', 1, true], ['at the compaction of the index', 2, false]]) {
  test(`an old search that writes the index during the sweep leaves nothing in a clean store: ${what}`, async () => {
    const { w, ctx } = await oldVault()
    await job(w)
    // Raw text, and an old search that began before the job cleans it.
    write(ctx, 'raw', { kind: 'page', title: 'Raw', body: `Raw ${link('raw')}`, evidence: cite(ingest(ctx, 'again', `Again ${link('again')}\n`)) })
    const index = await oldHost.openIndex(w.home, w.env)
    if (at === 1) { ctx.db.exec('BEGIN'); ctx.db.get('SELECT COUNT(*) AS n FROM records') }
    const { exec } = DatabaseSync.prototype
    let vacuums = 0
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'VACUUM' && ++vacuums === at) { oldSearch.reindex(ctx, index.db); if (at === 1 && !held) ctx.db.exec('COMMIT') }
      return exec.call(this, sql)
    }
    let status
    try { ({ status } = await host.rescrubStore(w.home, w.env, { busyMs: 50 })) } finally { DatabaseSync.prototype.exec = exec }
    assert.ok(vacuums >= at)
    if (status === 'clean') assert.deepEqual(leaks(vault(w.home)), [])
    if (held) {
      assert.equal(status, 'pending')
      assert.equal((await host.rescrubStore(w.home, w.env, { busyMs: 50 })).status, 'pending')
      ctx.db.exec('COMMIT')
    }
    index.db.close()
    await job(w)
    assert.equal((await host.rescrubStore(w.home, w.env)).status, 'clean')
    assert.deepEqual(leaks(vault(w.home)), [])
    ctx.db.close()
    assert.deepEqual(leaks(vault(w.home)), [])
  })
}

test('a grant whose exact address changes is revoked and stays visible in its masked form', async () => {
  const { w, ctx } = await oldVault()
  ctx.db.close()
  const db = await host.openStore(w.home, w.env)
  const grant = (event, resource) => store.addGrant(db, { kind: 'url', resource, exposure: 'agent_readable', provider: 'claude', upkeep: false, bot_id: BOT_ID, expires_at: '2027-01-10T00:00:00.000Z', item: 1, event, approved_at: now.toISOString() }, now).grant
  const plain = grant('plain', 'https://example.invalid/orchids')
  const secret = grant('secret', `https://example.invalid/?next=${link('grant')}`)
  const gone = grant('gone', `https://example.invalid/?next=${link('gone')}`)
  const revoked = JSON.stringify({ item: 2, event: 'owner', at: now.toISOString() })
  db.db.run('UPDATE grants SET revoked = ? WHERE id = ?', revoked, gone.id)
  fs.writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
  await job(w)
  const row = id => db.db.get('SELECT resource, revoked FROM grants WHERE id = ?', id)
  try {
    assert.deepEqual({ ...row(plain.id) }, { resource: plain.resource, revoked: null })
    assert.equal(row(gone.id).revoked, revoked)
    const { grants } = await knowledgeReview(w.home, 'sources', {}, { env: w.env, now })
    const shown = grants.find(g => g.id === secret.id)
    assert.deepEqual([shown.state, shown.resource], ['revoked', `https://example.invalid/?next=${'*'.repeat(link('grant').length)}`])
    assert.ok(Date.parse(shown.revoked_at))
    assert.equal(grants.find(g => g.id === plain.id).state, 'active')
  } finally { db.db.close() }
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('a source too large for a whole job is reported and holds up nothing else', async () => {
  const { w, src, other, text } = await heavySource(60)
  await slowDisk({ read: 600, rename: 300 }, async disk => {
    let result
    let jobs = 0
    do { assert.ok(++jobs < 12); result = await job(w, 'dream', { clock: disk.clock }) } while (!/very many records/.test(result.notes?.join()))
    assert.match(jobHealth(w.home, 'dream', null, w.env).reason, /very many records/)
    await job(w, 'dream', { clock: disk.clock })
    assert.doesNotMatch(await text(other.source_id), new RegExp(SECRET))
    assert.match(await text(src.source_id), new RegExp(SECRET))
  })
  // On a faster disk it goes through, and the note ends.
  assert.equal((await job(w)).notes, undefined)
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('a VACUUM does not start without time to spare for the size of the file', async () => {
  const { w, ctx } = await oldVault()
  ctx.db.close()
  const { exec } = DatabaseSync.prototype
  let vacuums = 0
  DatabaseSync.prototype.exec = function (sql) { if (sql === 'VACUUM') vacuums++; return exec.call(this, sql) }
  try {
    await slowDisk({}, async () => {
      assert.equal((await host.rescrubStore(w.home, w.env, { budgetMs: 900 })).status, 'pending')
      assert.equal(vacuums, 0)
      assert.equal((await host.rescrubStore(w.home, w.env, { budgetMs: 2000 })).status, 'clean')
      assert.equal(vacuums, 2)
    })
  } finally { DatabaseSync.prototype.exec = exec }
  const size = 40 * 1024 * 1024
  assert.equal(vacuumMs({ get: sql => ({ page_count: size / 4096, page_size: 4096 }) }), 1000 + size / 20000)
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
  // The clock does not matter: the same time, an earlier one, the same chunk.
  await job(w)
  store.failCapture(ctx, { batch: 'b', chunk: 'c', reason: 'Failed', now })
  await job(w)
  for (const [chunk, at] of [['d', +now], ['e', +now - 1000], ['c', +now]]) {
    store.failCapture(ctx, { batch: 'b', chunk, reason: `Failed ${link('reason')}`, now: new Date(at) })
    await job(w)
    assert.equal(ctx.db.get('SELECT COUNT(*) AS n FROM captures WHERE instr(reason, ?)', SECRET).n, 0, chunk)
  }
  ctx.db.close()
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

test('text a v1.2.28 process saves is masked in every response before the next job', async () => {
  const { w, ctx } = await oldVault()
  await job(w)
  fs.writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
  // The old process saves a passage and a record with a pairing link, twice.
  // The link in the long body lies across the end of a read window.
  const sourceArgs = { request_id: 'late', source: { kind: 'text', title: `Title ${link('title')}`, text: `Late words\nsource ${link('late')} end\n` } }
  const src = oldStore.ingest(ctx, { args: sourceArgs, facts, now, secretCheck: oldHost.looksSecret })
  const fields = { kind: 'page', title: `Late ${link('name')}`, aliases: [`alias ${link('alias')}`], evidence: cite(src, 1, 2) }
  const first = write(ctx, 'late-1', { ...fields, body: `Early ${link('early')}` })
  const recordArgs = { ...fields, id: first.id, expected_revision: 1, expected_hash: first.hash, body: `Late body ${link('body')} end. ${'x'.repeat(400)}` }
  const rec = write(ctx, 'late-2', recordArgs)
  // Rows of later versions: a grant and capture receipts.
  const grant = { kind: 'url', resource: `https://example.invalid/?next=${link('grant')}`, exposure: 'agent_readable', provider: 'claude', upkeep: false, bot_id: BOT_ID, expires_at: '2027-01-10T00:00:00.000Z', item: 1, event: 'grant', approved_at: now.toISOString() }
  const granted = store.addGrant(ctx, grant, now).grant
  store.failCapture(ctx, { batch: 'b', chunk: 'c', reason: `Failed ${link('reason')}`, now })
  ctx.db.run('INSERT INTO requests (ns, request_id, digest, result, at) VALUES (?, ?, ?, ?, ?)', 'ingest:claude', 'page', store.digestOf({ tool: 'ingest', provider: 'claude', args: { request_id: 'page', source: { kind: 'text', title: 'T', text: 'Page.' } } }), JSON.stringify({ source_id: src.source_id, final_url: grant.resource }), now.toISOString())
  ctx.db.close()
  const before = bytes(vault(w.home))
  const now2 = new Date(+now + 1000)

  const out = {}
  for (const [view, args] of [['records', {}], ['record', { id: rec.id }], ['record', { id: rec.id, section: 'evidence' }], ['record', { id: rec.id, section: 'history' }], ['sources', {}]]) {
    const got = await knowledgeReview(w.home, view, args, { env: w.env, now: now2 })
    assert.equal(got.state, 'ready')
    out[`review ${args.section || view}`] = got
  }
  const real = host.orcaGoalsHost({ bot: w.bot, home: w.home, env: w.env, orca: fakeOrca(), session: {}, clock: () => now2 })
  const caller = { launch: { bot: w.bot, botId: BOT_ID }, provider: 'claude', session: { id: 'synthetic', chat: true }, run: { state: 'none' }, audience: { verified: true, kind: 'owner-private' }, receipts: [] }
  const tools = Object.fromEntries(knowledgeTools({ ...real, facts: async () => caller }).map(t => [t.name, t.handler]))
  const read = args => tools.knowledge_read({ id: rec.id, ...args })
  out.status = await tools.knowledge_status()
  out.record = await read({})
  out.window = await read({ offset: 0, limit: 30 })
  out.rest = await read({ offset: 30, limit: 300 })
  out.evidence = await read({ section: 'evidence' })
  out.history = await read({ section: 'history' })
  out.source = await read({ id: src.source_id, section: 'source' })
  out.column = await read({ id: src.source_id, section: 'source', offset: 1, column: 20 })
  out.list = await tools.knowledge_list({})
  out.search = await tools.knowledge_search({ query: 'late body' })
  out.reindex = await tools.knowledge_reindex()
  out['ingest retry'] = await tools.knowledge_ingest({ request_id: 'page', source: { kind: 'text', title: 'T', text: 'Page.' } })
  out['write retry'] = await tools.knowledge_write({ request_id: 'late-1', records: [{ ...fields, body: `Early ${link('early')}` }] })
  out['revoke'] = await tools.knowledge_control({ item: 1, operation: 'source_revoke', target: granted.id }).catch(err => ({ error: err.message }))
  for (const [name, value] of Object.entries(out)) assert.doesNotMatch(JSON.stringify(value), /zebra|fixture|orca:\/\/|value=/i, name)
  const hidden = tail => '*'.repeat(link(tail).length)
  assert.equal(out['review record'].body ?? out['review records'].body, `Late body ${hidden('body')} end. ${'x'.repeat(400)}`)
  assert.equal(out['review evidence'].passages[0].text, `Late words\nsource ${hidden('late')} end`)
  assert.equal(out['review sources'].grants[0].resource, `https://example.invalid/?next=${hidden('grant')}`)
  assert.equal(out.status.store.captures.attention[0].reason, `Failed ${hidden('reason')}`)
  assert.equal(out.status.store.grants.grants[0].resource, out['review sources'].grants[0].resource)
  assert.equal(out['ingest retry'].replayed, true)
  assert.equal(out['write retry'].replayed, true)
  assert.equal(out.search.results[0].id, rec.id)

  // The index holds masked wording only: no query finds a hidden part, in
  // the current or an earlier revision, a title or an alias.
  for (const query of [SECRET, ...['body', 'early', 'name', 'alias'].map(tail => SECRET + tail)]) assert.equal((await tools.knowledge_search({ query, mode: 'any' })).total, 0, query)
  assert.equal((await tools.knowledge_search({ query: 'early' })).results[0].match, 'superseded')
  assert.deepEqual(leaks(vault(w.home)).filter(f => f.startsWith('index')), [])

  // Reading changed no saved text; the next job does.
  const after = bytes(vault(w.home))
  for (const f of Object.keys(before)) if (/^(records|sources)/.test(f)) assert.equal(after[f], before[f])
  assert.match((await job(w)).notes.join(), /Restart the open sessions/)
  const store2 = await real.store()
  store2.db.close()
  await job(w)
  assert.deepEqual(leaks(vault(w.home)), [])
})

test('a search index made before the masking is rebuilt by the next search', async () => {
  const { w, ctx, first } = await oldVault()
  ctx.db.close()
  assert.ok(leaks(vault(w.home)).includes('index.sqlite'))
  const chat = await host.openStore(w.home, w.env)
  const index = await host.openIndex(w.home, w.env)
  const find = query => search.search(chat, index.db, { args: { query }, facts, now, linkStatus: none })
  try {
    assert.equal(find(`${SECRET}body`).total, 0)
    assert.equal(find('first wording').results[0].id, first.id)
  } finally { index.db.close(); chat.db.close() }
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

// The filter sees one of the grouped license codes in the digits of this
// complete UUID, as it does in about one of 10,000 random ones.
const CODED = 'abcd1234-1234-4678-9012-34567890abcd'
const LICENSE = ['ABCD', '1234', 'EFGH', '5678'].join('-')

test('a tool answer keeps complete identifiers in their fields and masks everything else', async () => {
  const mask = text => redact(text, [], true)
  assert.notEqual(mask(CODED), CODED)
  for (let i = 0; i < 10000; i++) {
    // Every second one has mostly digits, which the filter takes for a code often.
    const id = i % 2 ? randomUUID() : randomUUID().replace(/[b-f]/g, '7')
    const digest = createHash('sha256').update(id).digest('hex')
    const value = { id, hash: digest, grant: { id, kind: 'chat', resource: id }, passages: [{ source_id: id, source_hash: digest }], memory_ids: [digest.slice(0, 24), id], at: new Date(i * 1e8).toISOString(), state: 'agent_readable' }
    assert.deepEqual(store.maskDeep(value, mask), value)
    // The same characters as free text pass the filter.
    const free = { reason: id, title: id, body: id, note: digest, aliases: [id], kind: 'url', resource: id }
    assert.deepEqual(store.maskDeep(free, mask), { reason: mask(id), title: mask(id), body: mask(id), note: mask(digest), aliases: [mask(id)], kind: 'url', resource: mask(id) })
    assert.equal(store.maskDeep(id, mask), mask(id))
  }
  // Text around an identifier, and a wrong value in its field, pass the filter.
  for (const secret of [LICENSE, link(), `token=${CODED}`, `sk-${CODED}`, `Bearer ${CODED}`, `${LICENSE}-1234`, `note ${LICENSE} ${CODED}`]) {
    const out = store.maskDeep({ id: secret, body: `See ${secret} now` }, mask)
    assert.equal(out.id, mask(secret))
    assert.notEqual(out.id, secret)
    assert.equal(out.id.length, secret.length)
    assert.ok(!out.body.includes(secret) && out.body.includes('*'))
  }
})

test('a grant, source and chat whose ID looks like a license code keep it in every answer and after the cleaning', async () => {
  const { w, ctx: opened } = await oldVault()
  opened.db.close()
  const ctx = await host.openStore(w.home, w.env)
  const grant = { kind: 'chat', resource: CODED, exposure: 'agent_readable', provider: 'claude', upkeep: true, bot_id: BOT_ID, expires_at: '2027-01-10T00:00:00.000Z', item: 1, event: 'grant', approved_at: now.toISOString() }
  const granted = store.addGrant(ctx, grant, now).grant
  ctx.db.run('UPDATE grants SET id = ? WHERE id = ?', CODED, granted.id)
  const wrong = store.addGrant(ctx, { ...grant, kind: 'url', resource: LICENSE, event: 'wrong' }, now).grant
  const key = `chat:${CODED}\nagent_readable\npartial`
  const source = ingest(ctx, 'chat', 'A chat text.\n')
  ctx.db.run('UPDATE sources SET origin_key = ?, origin = ? WHERE id = ?', key, JSON.stringify({ kind: 'chat', grant: CODED, chat: CODED }), source.source_id)
  ctx.db.run('UPDATE sources SET id = ? WHERE id = ?', CODED, source.source_id)
  ctx.db.close()
  fs.writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))

  const orca = fakeOrca()
  const caller = { launch: { bot: w.bot, botId: BOT_ID }, provider: 'claude', session: { id: 'synthetic', chat: true }, run: { state: 'none' }, audience: { verified: true, kind: 'owner-private' }, receipts: [] }
  const at = new Date(+now + 1000)
  const real = host.orcaGoalsHost({ bot: w.bot, home: w.home, env: w.env, orca, session: {}, clock: () => at })
  const asked = []
  const approve = async ask => { asked.push(ask); return { approved: true, evidence: { item: 1, event: 'revoke', at: at.toISOString() } } }
  const tools = Object.fromEntries(knowledgeTools({ ...real, facts: async () => caller, approve }).map(t => [t.name, t.handler]))
  const check = async () => {
    const listed = (await tools.knowledge_status()).store.grants.grants
    assert.deepEqual(listed.filter(g => g.kind === 'chat').map(g => [g.id, g.resource]), [[CODED, CODED]])
    assert.ok(!JSON.stringify(listed).includes(LICENSE))
    const read = await tools.knowledge_read({ id: CODED, section: 'source' })
    assert.deepEqual([read.source_id, read.origin.chat], [CODED, CODED])
    const review = await knowledgeReview(w.home, 'sources', {}, { env: w.env, now: at })
    assert.ok(review.sources.some(s => s.id === CODED))
    assert.ok(review.grants.some(g => g.id === CODED && g.resource === CODED))
    assert.ok(!JSON.stringify(review).includes(LICENSE))
    return listed
  }
  await check()
  await job(w)
  const [chat] = await check()
  const db = (await real.store()).db
  assert.equal(db.get('SELECT origin_key FROM sources WHERE id = ?', CODED).origin_key, key)
  assert.equal(db.get('SELECT resource FROM grants WHERE id = ?', wrong.id).resource, '*'.repeat(LICENSE.length))
  // The returned ID is good for the next call.
  const out = await tools.knowledge_control({ item: 1, operation: 'source_revoke', target: chat.id })
  assert.deepEqual([out.grant.id, out.grant.revoked, asked[0].params.target], [CODED, true, CODED])
  assert.ok(asked[0].describe.includes(CODED))
  db.close()
})

for (const [what, damage, kept] of [
  ['a past revision', (db, v) => db.run('DELETE FROM revisions WHERE record_id = ? AND revision = 1', v.first.id), v => `records/${v.first.hash}.md`],
  ['the record of its revisions', (db, v) => db.run('DELETE FROM records WHERE id = ?', v.clean.id), () => null],
  ['a cited source', (db, v) => db.run('DELETE FROM sources WHERE id = ?', v.plain.source_id), v => `sources/${v.plain.hash}.txt`],
]) {
  test(`a store that lost the row of ${what} keeps every file and is reported`, async () => {
    const v = await oldVault()
    const files = () => Object.fromEntries(Object.entries(bytes(vault(v.w.home))).filter(([f]) => /^(records|sources)\//.test(f)))
    damage(v.ctx.db, v)
    v.ctx.db.close()
    // A file that a crash left, so that there is something to collect.
    fs.writeFileSync(join(vault(v.w.home), 'records', `${'a'.repeat(64)}.md`), 'left')
    const before = files()
    if (kept(v)) assert.ok(before[kept(v)])
    const report = async () => assert.match((await job(v.w)).notes.join(), /Knowledge store is damaged/)
    await report()
    assert.deepEqual(files(), before)
    // A session or a tool opens it too.
    const ctx = await host.openStore(v.w.home, v.w.env)
    assert.deepEqual(files(), before)
    ctx.db.close()
    await report()
    assert.deepEqual(files(), before)
  })
}

test('a row lost after the cleaning was done keeps its file too, until the row is back', async () => {
  const { w, ctx, first } = await oldVault()
  ctx.db.close()
  await job(w)
  const c = await host.openStore(w.home, w.env)
  const row = c.db.get('SELECT * FROM revisions WHERE record_id = ? AND revision = 1', first.id)
  c.db.run('DELETE FROM revisions WHERE record_id = ? AND revision = 1', first.id)
  c.db.close()
  const file = join(vault(w.home), 'records', `${row.hash}.md`)
  for (let i = 0; i < 2; i++) {
    assert.match((await job(w)).notes.join(), /Knowledge store is damaged/)
    ;(await host.openStore(w.home, w.env)).db.close()
    assert.ok(fs.existsSync(file))
  }
  const back = await host.openStore(w.home, w.env)
  back.db.run('INSERT INTO revisions (record_id, revision, hash, bytes, author, at, text_key) VALUES (?, ?, ?, ?, ?, ?, ?)', row.record_id, row.revision, row.hash, row.bytes, row.author, row.at, row.text_key)
  back.db.close()
  const left = join(vault(w.home), 'records', `${'a'.repeat(64)}.md`)
  fs.writeFileSync(left, 'left')
  assert.equal((await job(w)).notes, undefined)
  assert.deepEqual([fs.existsSync(file), fs.existsSync(left)], [true, false])
})

const vaultFiles = w => Object.fromEntries(Object.entries(bytes(vault(w.home))).filter(([f]) => /^(records|sources)\//.test(f)))
const leave = (w, text = 'left') => { fs.mkdirSync(join(vault(w.home), 'records'), { recursive: true }); const name = `records/${store.sha256(text)}.md`; fs.writeFileSync(join(vault(w.home), name), text); return name }

test('a UUID as the reason of a failure and in an error passes the filter, its IDs stay', async () => {
  const { w, ctx: opened } = await oldVault()
  opened.db.close()
  const ctx = await host.openStore(w.home, w.env)
  store.failCapture(ctx, { batch: CODED, chunk: 'c', reason: CODED, now })
  ctx.db.close()
  fs.writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
  const masked = redact(CODED, [], true)
  const caller = { launch: { bot: w.bot, botId: BOT_ID }, provider: 'claude', session: { id: 'synthetic', chat: true }, run: { state: 'none' }, audience: { verified: true, kind: 'owner-private' }, receipts: [] }
  const real = host.orcaGoalsHost({ bot: w.bot, home: w.home, env: w.env, orca: fakeOrca(), session: {}, clock: () => now })
  const tools = Object.fromEntries(knowledgeTools({ ...real, facts: async () => caller }).map(t => [t.name, t.handler]))
  const { attention } = (await tools.knowledge_status()).store.captures
  assert.deepEqual([attention[0].batch, attention[0].reason], [CODED, masked])
  await assert.rejects(() => tools.knowledge_read({ id: CODED }), err => err.code === 'not_found' && err.message.includes(masked) && !err.message.includes(CODED))
  ;(await real.store()).db.close()
})

test('grant and revoke by the returned ID work in many random runs', async () => {
  const { w, ctx } = await oldVault()
  ctx.db.close()
  fs.writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
  const caller = { launch: { bot: w.bot, botId: BOT_ID }, provider: 'claude', session: { id: 'synthetic', chat: true }, run: { state: 'none' }, audience: { verified: true, kind: 'owner-private' }, receipts: [] }
  let n = 0
  const real = host.orcaGoalsHost({ bot: w.bot, home: w.home, env: w.env, orca: fakeOrca(), session: {}, clock: () => now })
  const approve = async () => ({ approved: true, evidence: { item: 1, event: `event-${n++}`, at: now.toISOString() } })
  const { knowledge_control: control } = Object.fromEntries(knowledgeTools({ ...real, facts: async () => caller, approve }).map(t => [t.name, t.handler]))
  const { db } = await real.store()
  for (let i = 0; i < 300; i++) {
    const { grant } = await control({ item: 1, operation: 'source_grant', change: { kind: 'url', resource: `https://example.invalid/${i}`, exposure: 'local_only', expires_at: '2027-01-10T00:00:00.000Z' } })
    // Every third ID is one that the filter would change.
    const id = i % 3 ? grant.id : `${CODED.slice(0, 24)}${String(i).padStart(8, '1')}abcd`
    if (id !== grant.id) { assert.notEqual(redact(id, [], true), id); db.run('UPDATE grants SET id = ? WHERE id = ?', id, grant.id) }
    const out = await control({ item: 1, operation: 'source_revoke', target: id })
    assert.deepEqual([out.grant.id, out.grant.revoked], [id, true])
  }
  assert.equal(db.get('SELECT COUNT(*) AS n FROM grants WHERE revoked IS NULL').n, 0)
  db.close()
})

for (const [what, harm] of [
  ['a changed source file', file => fs.appendFileSync(file, 'x')],
  ['a missing source file', file => fs.unlinkSync(file)],
]) {
  test(`a tool that opens a store with ${what} removes nothing, nor does a job`, async () => {
    const { w, ctx, plain } = await oldVault()
    ctx.db.close()
    await job(w)
    fs.writeFileSync(join(w.home, 'mind/knowledge.json'), JSON.stringify({ enabled: true }))
    leave(w)
    harm(join(vault(w.home), 'sources', `${plain.hash}.txt`))
    const before = vaultFiles(w)
    const status = () => {
      const run = spawnSync(process.execPath, [join(pluginRoot, 'bin/mcp.mjs'), '--bot', w.bot], { env: { ...process.env, ...w.env }, encoding: 'utf8', input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'knowledge_status', arguments: {} } })}\n` })
      const { result } = JSON.parse(run.stdout.split('\n')[0])
      assert.ok(result && !result.isError, run.stdout + run.stderr)
    }
    status()
    assert.deepEqual(vaultFiles(w), before)
    assert.match((await job(w)).notes.join(), /Knowledge store is damaged/)
    status()
    assert.deepEqual(vaultFiles(w), before)
  })
}

test('a job whose look at the files ends early finds the damage before it removes a leftover', async () => {
  const w = fakeWorld()
  await manySources(w, 60)
  assert.equal((await host.rescrubStore(w.home, w.env)).status, 'clean')
  leave(w)
  const c = await host.openStore(w.home, w.env)
  // The look is sorted by kind and hash, so the last source is out of reach.
  const last = `sources/${c.db.all('SELECT hash FROM sources ORDER BY hash').at(-1).hash}.txt`
  fs.unlinkSync(join(vault(w.home), last))
  const before = vaultFiles(w)
  const { stat } = c.io
  try {
    await slowDisk({}, async disk => {
      const looked = []
      c.io.stat = name => { looked.push(name); disk.now += 1000; return stat(name) }
      assert.equal(rescrub(c, { mask: c.mask, version: REDACT_VERSION, deadline: disk.now + 15000 }).status, 'clean')
      assert.ok(!looked.includes(last))
      assert.throws(() => collectLeftovers(c, { deadline: disk.now + 15000 }), /missing or damaged/)
    })
  } finally { c.db.close() }
  assert.deepEqual(vaultFiles(w), before)
})

test('without time to check every file no leftover goes, and a later job removes it', async () => {
  const w = fakeWorld()
  await manySources(w, 60)
  assert.equal((await host.rescrubStore(w.home, w.env)).status, 'clean')
  const left = leave(w)
  const c = await host.openStore(w.home, w.env)
  const before = vaultFiles(w)
  try {
    await slowDisk({ read: 600 }, async disk => assert.equal(collectLeftovers(c, { deadline: disk.now + 15000 }), false))
    assert.deepEqual(vaultFiles(w), before)
    // A write during the check: nothing goes in this run.
    const { read } = c.io
    let wrote = false
    c.io.read = name => { if (!wrote) { wrote = true; const other = new DatabaseSync(join(vault(w.home), 'state.sqlite')); other.exec("UPDATE meta SET value = value + 1 WHERE key = 'generation'"); other.close() } return read(name) }
    assert.equal(collectLeftovers(c), false)
    assert.deepEqual(vaultFiles(w), before)
  } finally { c.db.close() }
  await job(w)
  const { [left]: _gone, ...rest } = before
  assert.deepEqual(vaultFiles(w), rest)
})

test('the end of a masking removes exactly the files it replaced, also of an excluded record', async () => {
  const { w, ctx, first } = await oldVault()
  ctx.db.close()
  let c = await host.openStore(w.home, w.env)
  const hash = c.db.get('SELECT hash FROM records WHERE id = ?', first.id).hash
  const kept = vaultFiles(w)
  // An exclusion keeps the bytes, as its approval says.
  store.exclude(c, { target: first.id, expected_hash: hash, approval })
  assert.deepEqual(vaultFiles(w), kept)
  const left = leave(w)
  const out = rescrub(c, { mask: c.mask, version: REDACT_VERSION })
  assert.equal(out.status, 'sweep')
  assert.ok(leaks(join(vault(w.home), 'records')).length)
  const replaced = c.db.all('SELECT kind, hash FROM redaction_replaced').map(r => r.kind === 'source' ? `sources/${r.hash}.txt` : `records/${r.hash}.md`)
  assert.ok(replaced.length >= 3)
  const before = vaultFiles(w)
  assert.ok(compact(c.db))
  // Not while a file that took the place of an old one is missing.
  const next = c.db.get("SELECT next FROM redaction_replaced WHERE kind = 'source'").next
  const file = join(vault(w.home), 'sources', `${next}.txt`)
  fs.renameSync(file, `${file}.away`)
  assert.equal(finish(c, { version: REDACT_VERSION, stamp: out.stamp }), false)
  fs.renameSync(`${file}.away`, file)
  assert.deepEqual(vaultFiles(w), before)
  assert.equal(finish(c, { version: REDACT_VERSION, stamp: out.stamp }), true)
  assert.deepEqual(Object.keys(before).filter(f => !(f in vaultFiles(w))).sort(), replaced.sort())
  assert.ok(left in vaultFiles(w))
  assert.equal(c.db.get('SELECT COUNT(*) AS n FROM redaction_replaced').n, 0)
  // The complete check passes, so the leftover goes too, and nothing else.
  const { [left]: _gone, ...rest } = vaultFiles(w)
  assert.equal(collectLeftovers(c), true)
  assert.deepEqual(vaultFiles(w), rest)
  c.db.close()
  for (const dir of ['records', 'sources']) assert.deepEqual(leaks(join(vault(w.home), dir)), [])
})
