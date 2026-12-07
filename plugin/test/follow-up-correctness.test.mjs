import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fsOps } from '../lib/platform.mjs'
import { layoutDigest } from '../lib/digest.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { runContextTools } from '../lib/tools/run-context.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { writeInHome } from '../lib/files.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { updateRelationships } from '../lib/relationships.mjs'
import { runNow } from '../lib/enroll.mjs'
import { jobHealth, runCorrelationPath } from '../lib/health.mjs'
import { archiveSources, cachedSession, maintainCoverage, prepareCoverage, previewCoverageScrub, scrubCoverage, sessionLabels, readCoverageChunk, writeCoverageDigest, hasOwnerChatMention, consumeCoverageChunk, finishCoverage } from '../lib/coverage.mjs'
import { redact } from '../lib/privacy.mjs'
import { savedSettingsPath } from '../lib/enroll-settings.mjs'
const now = new Date('2026-12-07T12:00:00Z')
const sha = text => createHash('sha256').update(text).digest('hex')
const tools = w => Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
const automation = { id: 'fixture-job', name: 'orca-goals: dream', bot: { botId: BOT_ID } }

test('a damaged check-in index replacement is content addressed and retired by the next result', () => {
 const w = fakeWorld()
 writeInHome(w.home, 'goals/fixture/GOAL.md', '---\ntitle: Fixture\nkind: project\n---\n# Fixture\n', w.env)
 updateState(w.home, s => ({ ...s, goals: { fixture: { title: 'Fixture', kind: 'project', status: 'active', files: true, item: 7 } } }), w.env)
 const t = tools(w), begin = t.goal_checkin_begin({ slug: 'fixture' })
 const canonical = `mind/checkin-index/fixture/${sha(JSON.stringify([begin.run_id]) + '\n')}.json`
 writeInHome(w.home, canonical, 'Owner evidence, preserved.', w.env)
 t.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'First', expected_revision: begin.revision, run_id: begin.run_id })
 const replacement = readState(w.home, w.env).goals.fixture.checkinReceiptIndexFile
 assert.notEqual(replacement, canonical)
 assert.ok(replacement.endsWith(`/${sha(fs.readFileSync(join(w.home, replacement)))}.json`))
 const next = t.goal_checkin_begin({ slug: 'fixture' })
 t.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Second', expected_revision: next.revision, run_id: next.run_id })
 assert.equal(fs.existsSync(join(w.home, replacement)), false)
 assert.equal(fs.readFileSync(join(w.home, canonical), 'utf8'), 'Owner evidence, preserved.')
})

test('manual correlation polling parses unchanged markers once and still observes dispatch publication', async t => {
 const w = fakeWorld(), env = { ...w.env, ORCA_AGENT_SESSION_ID: 'fixture-session' }
 const orca = fakeOrca({ automations: [automation] })
 orca.automationRuns = async () => [{ id: 'fixture-run', automationId: automation.id, chatSessionId: env.ORCA_AGENT_SESSION_ID, status: 'dispatched', trigger: 'manual' }]
 const pending = runCorrelationPath(`pending:${automation.id}:fixture-precheck`)
 writeInHome(w.home, pending, JSON.stringify({ automationId: automation.id, at: Date.now() }), w.env)
 let polls = 0, reads = 0
 const read = fs.readFileSync
 fs.readFileSync = (path, ...args) => { if (String(path).endsWith(pending.split('/').at(-1))) reads++; return read(path, ...args) }
 syncBuiltinESMExports()
 t.mock.method(globalThis, 'setTimeout', callback => {
  if (++polls === 3) writeInHome(w.home, runCorrelationPath('fixture-run'), JSON.stringify({ run: 'fixture-run', key: 'dream', precheck: 'fixture-precheck', facts: { key: 'dream', status: 'awaiting_report', metrics: { force: true }, inputs: {} } }), w.env)
  return setImmediate(callback)
 })
 try {
  const result = await runContextTools({ ...w, env, orca })[0].handler({ job: 'dream' })
  assert.equal(result.precheck_id, 'fixture-precheck')
  assert.equal(reads, 1)
 } finally { fs.readFileSync = read; syncBuiltinESMExports() }
})

test('manual dispatch refuses an expired or stolen lease before sending', async () => {
 const w = fakeWorld(), orca = fakeOrca({ automations: [automation] })
 let dispatched = false
 orca.automationRuns = async () => {
  updateState(w.home, s => ({ ...s, manualDispatches: { [automation.id]: { token: 'other-caller', expires: Date.now() + 120000 } } }), w.env)
  return []
 }
 orca.runAutomation = async () => { dispatched = true }
 await assert.rejects(runNow({ ...w, orca, job: 'dream' }), /lease expired/)
 assert.equal(dispatched, false)
 assert.equal(readState(w.home, w.env).manualDispatches[automation.id].token, 'other-caller')
})

test('dispatch failure replaces malformed stale health timestamps', () => {
 const w = fakeWorld()
 updateState(w.home, s => ({ ...s, health: { dream: { id: 'old', started: 'invalid', status: 'awaiting_report' } } }), w.env)
 assert.equal(jobHealth(w.home, 'dream', { id: 'failed', status: 'dispatch_failed', startedAt: 200, error: 'Model unavailable' }, w.env).dispatchFailed, true)
 assert.equal(readState(w.home, w.env).health.dream.started, 200)
})

test('unconfirmed platform profiles require an explicit settings location', () => {
 for (const platform of ['linux', 'win32']) assert.throws(() => savedSettingsPath({ platform, env: {} }), /--settings/)
 assert.match(savedSettingsPath({ platform: 'linux', env: { ORCA_USER_DATA_PATH: '/profile' } }), /^\/profile\//)
})

test('source replay preserves original order and nonexplicit provenance', () => {
 const w = fakeWorld(), session = { id: 'fixture-chat', title: 'Fixture', transportVersion: 'v1', lastActivityAt: now.getTime(), messages: [{ role: 'user', order: 9, at: now.getTime(), text: 'Owner input.' }, { role: 'assistant', order: 13, at: now.getTime(), text: 'Visible answer.' }] }
 archiveSources(w.home, [session], w.env)
 const before = readState(w.home, w.env).coverage.sources
 const replay = cachedSession(w.home, session.id, 'v1', 0, w.env)
 archiveSources(w.home, [replay], w.env)
 const after = readState(w.home, w.env).coverage.sources
 for (const id of Object.keys(before)) {
  assert.equal(after[id].order, before[id].order)
  assert.equal(after[id].provenanceExplicit, before[id].provenanceExplicit)
  assert.equal(after[id].provenance, before[id].provenance)
 }
})

test('a textless end_turn closes the owner turn before runtime chatter', () => {
 const labels = sessionLabels({ messages: [{ role: 'user', text: 'Owner input' }, { role: 'assistant', text: '', endTurn: true }, { role: 'user', text: '<system-reminder>Runtime</system-reminder>' }, { role: 'assistant', text: 'Runtime response' }] })
 assert.equal(labels[3].provenance, 'context-reply')
})

test('redaction preserves ordinary prose, service URLs, query names and uppercase UUIDs', () => {
 const text = 'bearer responsibility https://example.com/services/help?postcode=EXAMPLE123&barcode=ABCD12345 ABCDEF12-3456-7890-ABCD-123456789ABC'
 assert.equal(redact(text), text)
 assert.ok(!redact('Authorization: Bearer fixture-secret-token').includes('fixture-secret-token'))
 assert.ok(!redact('https://example.com/?access_token=fixture-secret-token').includes('fixture-secret-token'))
})

test('unchanged maintenance does not reread current source archives', () => {
 const w = fakeWorld()
 archiveSources(w.home, [{ id: 'fixture', messages: [{ role: 'user', text: 'Synthetic input.', at: now.getTime() }] }], w.env)
 maintainCoverage(w.home, w.env)
 let reads = 0
 const read = fs.readFileSync
 fs.readFileSync = (path, ...args) => { if (String(path).includes('coverage/sources/')) reads++; return read(path, ...args) }
 syncBuiltinESMExports()
 try { maintainCoverage(w.home, w.env); assert.equal(reads, 0) }
 finally { fs.readFileSync = read; syncBuiltinESMExports() }
})

test('scrub previews survive unrelated job progress and omit plain title hashes', () => {
 const w = fakeWorld(), value = 'synthetic-sensitive-title'
 archiveSources(w.home, [{ id: 'fixture', title: value, messages: [{ role: 'user', text: 'Synthetic input.', at: now.getTime() }] }], w.env)
 const preview = previewCoverageScrub(w.home, [value], w.env)
 assert.ok(preview.changes.length)
 assert.ok(preview.changes.every(change => change.beforeHash === undefined && change.hash === undefined))
 updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, jobs: { dream: { offsets: {}, revision: 1 } } } }), w.env)
 assert.equal(previewCoverageScrub(w.home, [value], w.env).preview, preview.preview)
 scrubCoverage(w.home, [value], w.env, { preview: preview.preview })
})

test('memory tools and upkeep prompt expose the accepted citation syntax before the first call', () => {
 const w = fakeWorld(), tool = allTools(w).find(t => t.name === 'memory_update')
 assert.match(tool.inputSchema.properties.claims.items.properties.source.description, /\[chat:ID YYYY-MM-DD\]/)
 assert.match(fs.readFileSync(new URL('../templates/jobs/memory-upkeep.md', import.meta.url), 'utf8'), /\[chat:ID YYYY-MM-DD\]/)
 const result = tool.handler({ claims: [{ bank: 'world', text: 'Synthetic observation.', scope: 'fixture', source: '[chat:fixture 2026-12-07]', date: '2026-12-07', speaker: 'unknown' }] })
 assert.ok(result)
})

test('archive publication retries both text and titles against a concurrent scrub', () => {
 const w = fakeWorld(), value = 'synthetic-scrub-value'
 const link = fsOps.link
 let injected = false
 fsOps.link = (from, to) => {
  if (!injected && /[\\/]state[\\/]\d{12}\.json$/.test(String(to))) {
   injected = true
   scrubCoverage(w.home, [value], w.env)
  }
  return link(from, to)
 }
 try { archiveSources(w.home, [{ id: 'fixture', title: value, messages: [{ role: 'user', text: `Keep ${value} private.`, at: now.getTime() }] }], w.env) }
 finally { fsOps.link = link }
 assert.ok(injected)
 for (const metadata of Object.values(readState(w.home, w.env).coverage.sources)) assert.ok(!metadata.title.includes(value))
 for (const name of fs.readdirSync(join(w.home, 'mind/coverage/sources'))) assert.ok(!fs.readFileSync(join(w.home, 'mind/coverage/sources', name), 'utf8').includes(value))
})

test('a digest scrub whose state commit failed repairs its recorded hash on retry', () => {
 const w = fakeWorld(), rel = 'mind/digest/2026-12-07.md', text = '# Chat digest\nsynthetic-sensitive-value\n'
 writeInHome(w.home, rel, text, w.env)
 updateState(w.home, s => ({ ...s, coverage: { batches: { fixture: { digest: { rel, hash: sha(text) } } } } }), w.env)
 const link = fsOps.link
 fsOps.link = (from, to) => { if (/[\\/]state[\\/]\d{12}\.json$/.test(String(to))) throw new Error('Synthetic state outage'); return link(from, to) }
 try { assert.throws(() => scrubCoverage(w.home, ['synthetic-sensitive-value'], w.env), /Synthetic state outage/) }
 finally { fsOps.link = link }
 const scrubbed = fs.readFileSync(join(w.home, rel), 'utf8')
 assert.ok(!scrubbed.includes('synthetic-sensitive-value'))
 scrubCoverage(w.home, ['synthetic-sensitive-value'], w.env)
 assert.equal(readState(w.home, w.env).coverage.batches.fixture.digest.hash, sha(scrubbed))
})

test('digest layout excludes classified context while preserving owner NO_REPLY', () => {
 const result = layoutDigest([{ id: 'fixture', messages: [{ role: 'user', text: '<system-reminder>Hidden runtime</system-reminder>' }, { role: 'assistant', text: 'Hidden response' }, { role: 'user', text: 'NO_REPLY' }] }], { date: '2026-12-07', sinceMs: 0 })
 assert.ok(!result.text.includes('Hidden runtime'))
 assert.ok(!result.text.includes('Hidden response'))
 assert.ok(result.text.includes('NO_REPLY'))
})

test('malformed scrub CLI input fails without echoing supplied data', () => {
 for (const input of ['{private-value', 'null', JSON.stringify({ home: '.', values: [42] }), JSON.stringify({ home: '.', values: ['synthetic-private'], apply: 'invalid' })]) {
  const result = spawnSync(process.execPath, [new URL('../scripts/scrub-digests.mjs', import.meta.url).pathname], { input, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.ok(!result.stderr.includes('private-value') && !result.stderr.includes('synthetic-private'))
 }
})

test('unavailable source history reports once for each job', () => {
 const w = fakeWorld()
 updateState(w.home, s => ({ ...s, coverage: { retention: { at: now.getTime(), evictedMessages: 1, evictedBytes: 1, since: now.getTime(), jobs: ['dream', 'study'], reported: [] } } }), w.env)
 const t = tools(w)
 const first = prepareCoverage(w.home, 'dream', { env: w.env, now: now.getTime() })
 const result = t.run_report({ job: 'dream', status: 'ok', no_change: true, coverage_batch: first.id, summary: 'Reviewed available evidence.' })
 assert.match(fs.readFileSync(join(w.home, result.report), 'utf8'), /## Unavailable source history/)
 const next = prepareCoverage(w.home, 'dream', { env: w.env, now: now.getTime() })
 assert.ok(!next.gaps.some(g => g.reference === 'coverage:retention'))
 const other = prepareCoverage(w.home, 'study', { env: w.env, now: now.getTime() })
 assert.ok(other.gaps.some(g => g.reference === 'coverage:retention'))
})

test('the Run now heartbeat renews its lease throughout a slow history read', async t => {
 let elapsed = now.getTime()
 t.mock.method(Date, 'now', () => elapsed)
 t.mock.timers.enable({ apis: ['setInterval'] })
 const w = fakeWorld(), orca = fakeOrca({ automations: [automation] }), waiting = Promise.withResolvers(), history = Promise.withResolvers()
 orca.automationRuns = () => { waiting.resolve(); return history.promise }
 const run = runNow({ ...w, orca, job: 'dream' })
 await waiting.promise
 for (let i = 0; i < 5; i++) { elapsed += 30000; t.mock.timers.tick(30000) }
 assert.equal(readState(w.home, w.env).manualDispatches[automation.id].expires, elapsed + 120000)
 history.resolve([])
 assert.equal(await run, automation.id)
})

test('a missing held job explains that the model hold must clear before reconcile', async () => {
 const w = fakeWorld()
 updateState(w.home, s => ({ ...s, jobModelWarning: 'Launch updates are held.' }), w.env)
 await assert.rejects(runNow({ ...w, orca: fakeOrca(), job: 'dream' }), /clear the model hold first, then reconcile/)
})


test('owner-chat admission checks the identity slug rather than a model-supplied common label', () => {
 const w = fakeWorld()
 archiveSources(w.home, [{ id: 'fixture', messages: [{ role: 'user', text: 'Remember the synthetic observation.', at: now.getTime() }] }], w.env)
 updateMemory(w.home, { claims: [{ id: 'fixture-claim', bank: 'world', text: 'An unverified synthetic identity.', scope: 'owner-chat:fixture:synthetic-person', source: '[chat:fixture 2026-12-07]', date: '2026-12-07', speaker: 'owner' }] }, w.env, now)
 const result = updateRelationships(w.home, { entities: [{ kind: 'person', ref: 'owner-chat:fixture:synthetic-person', label: 'Remember', claim_ids: ['fixture-claim'] }] }, w.env, now)
 assert.ok(result.skipped.some(s => /naming this identity/.test(s.reason)))
})

test('one source-sidecar cleanup failure does not stop independent files from being collected', () => {
 const w = fakeWorld(), first = 'a'.repeat(64), second = 'b'.repeat(64)
 for (const id of [first, second]) {
  const path = writeInHome(w.home, `mind/coverage/sources/${id}.json`, '{}', w.env)
  fs.utimesSync(path, new Date(0), new Date(0))
 }
 const remove = fs.rmSync
 fs.rmSync = (path, ...args) => { if (String(path).endsWith(`${first}.json`)) throw new Error('Synthetic file busy'); return remove(path, ...args) }
 syncBuiltinESMExports()
 try { maintainCoverage(w.home, w.env) }
 finally { fs.rmSync = remove; syncBuiltinESMExports() }
 assert.equal(fs.existsSync(join(w.home, `mind/coverage/sources/${first}.json`)), true)
 assert.equal(fs.existsSync(join(w.home, `mind/coverage/sources/${second}.json`)), false)
})

for (const key of ['client_secret', 'X-Amz-Signature', 'X-Goog-Signature', 'X-Amz-Security-Token', 'session_token', 'id_token', 'private_token', 'access_token', 'api_key', 'apiKey', 'accessToken', 'credential', 'clientSecret', 'sessionToken', 'idToken', 'privateKey', 'secretKey', 'userPassword', 'CLIENTSECRET', 'clientsecret', 'Client_Secret', 'client-secret', 'secretValue', 'secret_value', 'secret-value', 'tokenValue', 'privateKeyId', 'X-Custom-Private-Key-Value']) test(`credential URL query ${key} is masked`, () => {
 const url = `https://example.com/download?${key}=synthetic-private-value`
 assert.equal(redact(url), '[REDACTED]')
 assert.equal(redact(url, [], true), '*'.repeat(url.length))
})

for (const prefix of ['BEARER', 'Bearer', 'bEaReR', 'AUTHORIZATION: bearer', 'authorization: BEARER', 'Authorization: Bearer']) test(`credential prefix ${prefix} retains case-insensitive masking`, () => {
 const text = `${prefix} fixturetokenletters`
 assert.equal(redact(text), `${prefix} [REDACTED]`)
 assert.equal(redact(text, [], true), `${prefix} ${'*'.repeat('fixturetokenletters'.length)}`)
 assert.equal(redact('bearer responsibility'), 'bearer responsibility')
})

for (const [label, key] of [
 ['Fíxture Example', 'fixture-example'],
 ["Fixture O'Example", 'fixture-o-example'],
 ['Fixture Example', sha('Fixture Example')],
 ['Fixture Example', sha('Fixture Example').slice(0, 24)],
]) test(`owner-chat name admission supports ${key.length > 30 ? 'hashed names' : key}`, () => {
 const w = fakeWorld(), scope = `owner-chat:fixture:${key}`
 archiveSources(w.home, [{ id: 'fixture', messages: [{ role: 'user', text: `The owner mentioned ${label} in a synthetic example.`, at: now.getTime() }] }], w.env)
 updateMemory(w.home, { claims: [{ id: 'named-claim', bank: 'world', text: 'Synthetic identity observation.', scope, source: '[chat:fixture 2026-12-07]', date: '2026-12-07', speaker: 'owner' }] }, w.env, now)
 const result = updateRelationships(w.home, { entities: [{ kind: 'person', ref: scope, label, claim_ids: ['named-claim'] }] }, w.env, now)
 assert.deepEqual(result.skipped, [])
 assert.ok(Object.values(readState(w.home, w.env).relationships.entities).some(e => e.claim_ids.includes('named-claim')))
})


test('ordinary code query names remain readable across casing and separators', () => {
 for (const key of ['postcode', 'POSTCODE', 'post_code', 'post-code', 'barcode', 'barCode', 'BAR_CODE', 'bar-code', 'design']) {
  const url = `https://example.com/search?${key}=EXAMPLE123`
  assert.equal(redact(url), url)
 }
})

test('failed overlapping collection cannot delete another writer pending archive', () => {
 const w = fakeWorld(), sessions = [{ id: 'fixture-shared-chat', messages: [{ role: 'user', text: 'Shared synthetic observation.', at: now.getTime() }] }]
 const link = fsOps.link
 let nested = false, injected = false, pendingArchives = [], survivedFailure = false
 fsOps.link = (from, to) => {
  if (/[\\/]state[\\/]\d{12}\.json$/.test(String(to))) {
   if (nested) throw new Error('Synthetic second-writer state outage')
   if (!injected) {
    injected = true
    pendingArchives = fs.readdirSync(join(w.home, 'mind/coverage/sources'))
    assert.ok(pendingArchives.length)
    nested = true
    try { assert.throws(() => archiveSources(w.home, sessions, w.env), /second-writer state outage/) }
    finally { nested = false }
    survivedFailure = pendingArchives.every(file => fs.existsSync(join(w.home, 'mind/coverage/sources', file)))
   }
  }
  return link(from, to)
 }
 try { archiveSources(w.home, sessions, w.env) }
 finally { fsOps.link = link }
 assert.ok(injected)
 assert.equal(survivedFailure, true, 'the first writer still owns its pending archive after the second fails')
 const sources = Object.values(readState(w.home, w.env).coverage.sources)
 assert.equal(sources.length, 1)
 for (const source of sources) assert.ok(fs.existsSync(join(w.home, `mind/coverage/sources/${source.archive}.json`)))
 const batch = prepareCoverage(w.home, 'dream', { env: w.env, now: now.getTime() })
 assert.ok(batch.chunks.length)
 assert.match(readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env).text, /Shared synthetic observation/)
})

test('unchanged recollection preserves verified archive names and published source links', () => {
 const w = fakeWorld(), sessions = [{ id: 'fixture-stable-chat', messages: [{ role: 'user', text: 'The owner mentions Fixture Example. '.repeat(100), at: now.getTime() }] }]
 const written = writeCoverageDigest(w.home, 'dream', 0, { sessions, now, env: w.env })
 const batch = readState(w.home, w.env).coverage.batches[written.coverage]
 for (const chunk of batch.chunks) consumeCoverageChunk(w.home, 'dream', batch.id, chunk.id, w.env)
 assert.equal(finishCoverage(w.home, 'dream', batch.id, w.env).complete, true)
 const before = readState(w.home, w.env), source = Object.values(before.coverage.sources)[0]
 const linkText = `../coverage/sources/${source.archive}.json`
 assert.ok(fs.readFileSync(join(w.home, written.rel), 'utf8').includes(linkText))
 const rename = fsOps.rename
 let archiveWrites = 0
 fsOps.rename = (from, to) => { if (String(to).replaceAll('\\', '/').includes('/coverage/sources/')) archiveWrites++; return rename(from, to) }
 try { archiveSources(w.home, sessions, w.env) }
 finally { fsOps.rename = rename }
 const after = readState(w.home, w.env).coverage.sources[source.id]
 assert.equal(after.hash, source.hash)
 assert.equal(after.archive, source.archive)
 assert.equal(archiveWrites, 0)
 assert.ok(fs.existsSync(join(w.home, `mind/coverage/sources/${source.archive}.json`)))
 assert.ok(fs.readFileSync(join(w.home, written.rel), 'utf8').includes(linkText))
 assert.equal(hasOwnerChatMention(w.home, before, 'fixture-stable-chat', 'Fixture Example'), true, 'the reader holding the earlier state still reads its archive')
})

for (const mode of ['missing', 'corrupt']) test(`unchanged recollection replaces a ${mode} archive instead of trusting its metadata hash`, () => {
 const w = fakeWorld(), sessions = [{ id: 'fixture-repair-chat', messages: [{ role: 'user', text: 'Verified synthetic observation.', at: now.getTime() }] }]
 archiveSources(w.home, sessions, w.env)
 const source = Object.values(readState(w.home, w.env).coverage.sources)[0]
 const path = join(w.home, `mind/coverage/sources/${source.archive}.json`)
 if (mode === 'missing') fs.renameSync(path, `${path}.unavailable`)
 else fs.writeFileSync(path, JSON.stringify({ text: 'Different synthetic bytes.' }))
 archiveSources(w.home, sessions, w.env)
 const after = readState(w.home, w.env).coverage.sources[source.id]
 assert.equal(after.hash, source.hash)
 assert.notEqual(after.archive, source.archive)
 const batch = prepareCoverage(w.home, 'dream', { env: w.env, now: now.getTime() })
 assert.match(readCoverageChunk(w.home, 'dream', batch.id, batch.chunks[0].id, w.env).text, /Verified synthetic observation/)
})

test('run_context tolerates a transient EPERM while reading pending marker metadata', async () => {
 const w = fakeWorld(), env = { ...w.env, ORCA_AGENT_SESSION_ID: 'fixture-session' }
 const orca = fakeOrca({ automations: [automation] })
 orca.automationRuns = async () => [{ id: 'fixture-run', automationId: automation.id, chatSessionId: env.ORCA_AGENT_SESSION_ID, status: 'dispatched', trigger: 'manual' }]
 const pending = runCorrelationPath(`pending:${automation.id}:fixture-precheck`)
 writeInHome(w.home, pending, JSON.stringify({ automationId: automation.id, at: Date.now() }), w.env)
 const stat = fs.statSync
 let refused = 0, result
 fs.statSync = (path, ...args) => {
  if (String(path).endsWith(pending.split('/').at(-1))) { refused++; throw Object.assign(new Error('Synthetic transient marker access refusal'), { code: 'EPERM' }) }
  return stat(path, ...args)
 }
 syncBuiltinESMExports()
 try { await assert.doesNotReject(async () => { result = await runContextTools({ ...w, env, orca })[0].handler({ job: 'dream' }) }) }
 finally { fs.statSync = stat; syncBuiltinESMExports() }
 assert.ok(refused > 0, 'the pending marker stat exercised the transient error')
 assert.ok(result.precheck_id)
 assert.equal(readState(w.home, w.env).healthRuns[result.precheck_id].automationRun, 'fixture-run')
})
