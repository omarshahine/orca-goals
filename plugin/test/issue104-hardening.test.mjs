import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { archiveSources, maintainCoverage, scrubCoverage } from '../lib/coverage.mjs'
import { REDACT_VERSION, redact, redactHashes } from '../lib/privacy.mjs'
import { looksSecret } from '../lib/knowledge/host.mjs'
import { writeInHome } from '../lib/files.mjs'
import { fsOps } from '../lib/platform.mjs'
import { runNow } from '../lib/enroll.mjs'
import { writeDigest } from '../lib/digest.mjs'
import { observeWork } from '../lib/work.mjs'
import { updateMemory } from '../lib/memory.mjs'
import { updateRelationships, relationshipId } from '../lib/relationships.mjs'
const sha = text => createHash('sha256').update(text).digest('hex')
const now = new Date('2026-12-07T12:00:00Z')
const automation = { id: 'fixture-job', name: 'orca-goals: dream', bot: { botId: BOT_ID } }

test('legacy alternate slug and short hash retain evidence and explain migration', () => {
 for (const key of ['older-alternate-slug', sha('Fixture Example').slice(0, 12)]) {
  const w = fakeWorld(), ref = `owner-chat:fixture:${key}`, id = relationshipId('person', ref)
  archiveSources(w.home, [{ id: 'fixture', messages: [{ role: 'user', text: 'Fixture Example was mentioned.', at: +now }] }], w.env)
  updateMemory(w.home, { claims: ['old-claim', 'new-claim'].map(id => ({ id, bank: 'world', text: 'Synthetic identity observation.', scope: ref, source: '[chat:fixture 2026-12-07]', date: '2026-12-07', speaker: 'owner' })) }, w.env, now)
  updateState(w.home, s => ({ ...s, relationships: { schema: 1, revision: 1, entities: { [id]: { id, kind: 'person', ref, refs: [ref], label: 'Fixture Example', aliases: [], members: [], claim_ids: ['old-claim'] } } } }), w.env)
  const result = updateRelationships(w.home, { entities: [{ kind: 'person', ref, label: 'Fixture Example', claim_ids: ['new-claim'] }] }, w.env, now)
  assert.match(result.skipped[0].reason, /existing evidence is retained; create an identity.*owner-approved relationship merge/)
  assert.deepEqual(readState(w.home, w.env).relationships.entities[id].claim_ids, ['old-claim'])
 }
})

test('heartbeat transient failure does not poison a successful final renewal', async t => {
 t.mock.timers.enable({ apis: ['setInterval'] })
 const w = fakeWorld(), orca = fakeOrca({ automations: [automation] }), waiting = Promise.withResolvers(), history = Promise.withResolvers()
 orca.automationRuns = () => { waiting.resolve(); return history.promise }
 const run = runNow({ ...w, orca, job: 'dream' })
 await waiting.promise
 const link = fsOps.link
 fsOps.link = (from, to) => { if (/[\\/]state[\\/]\d{12}\.json$/.test(String(to))) throw new Error('Synthetic transient write'); return link(from, to) }
 try { t.mock.timers.tick(30000) } finally { fsOps.link = link }
 t.mock.timers.tick(30000)
 history.resolve([])
 assert.equal(await run, automation.id)
})

test('reclaimed lease stops before forced precheck mutates inputs', async () => {
 const w = fakeWorld(), orca = fakeOrca({ automations: [automation] }), waiting = Promise.withResolvers(), history = Promise.withResolvers()
 orca.automationRuns = () => { waiting.resolve(); return history.promise }
 const run = runNow({ ...w, orca, job: 'dream' })
 await waiting.promise
 updateState(w.home, s => ({ ...s, manualDispatches: { [automation.id]: { token: 'replacement', expires: Date.now() + 120000 } } }), w.env)
 const before = readState(w.home, w.env)
 history.resolve([])
 await assert.rejects(run, /lease expired/)
 assert.deepEqual(readState(w.home, w.env).healthRuns, before.healthRuns)
 assert.equal(fs.existsSync(join(w.home, 'mind/digest')), false)
})

test('ordinary query URLs stay readable while credential suffixes remain masked', () => {
 for (const key of ['keyword', 'keywords', 'keys', 'sortKey', 'author', 'authority', 'signup', 'codec', 'country_code', 'currency_code']) {
  const url = `https://example.com/search?${key}=fixture`
  assert.equal(redact(url), url)
 }
 for (const key of ['clientSecret', 'privateKey', 'session_token', 'X-Amz-Signature', 'country_code_token']) assert.equal(redact(`https://example.com/?${key}=fixture`), '[REDACTED]')
})

test('pattern version upgrade rescrubs sources and transient unreadable blobs retry', () => {
 const w = fakeWorld()
 archiveSources(w.home, [{ id: 'fixture', title: null, messages: [{ role: 'user', text: 'Plain fixture text.', at: +now }] }], w.env)
 const source = Object.values(readState(w.home, w.env).coverage.sources)[0]
 const path = join(w.home, `mind/coverage/sources/${source.archive}.json`)
 updateState(w.home, s => ({ ...s, coverage: { ...s.coverage, scrubVersion: REDACT_VERSION - 1 } }), w.env)
 fs.renameSync(path, path + '.held')
 try {
  maintainCoverage(w.home, w.env)
  assert.notEqual(readState(w.home, w.env).coverage.scrubVersion, REDACT_VERSION)
  scrubCoverage(w.home, ['Plain fixture text.'], w.env)
 }
 finally { fs.renameSync(path + '.held', path) }
 // The restored blob can be read on the next ordinary upkeep pass.
 maintainCoverage(w.home, w.env)
 assert.equal(readState(w.home, w.env).coverage.scrubVersion, REDACT_VERSION)
 const restored = Object.values(readState(w.home, w.env).coverage.sources)[0]
 assert.equal(restored.title, null)
 assert.equal(JSON.parse(fs.readFileSync(join(w.home, `mind/coverage/sources/${restored.archive}.json`), 'utf8')).text, '*'.repeat('Plain fixture text.'.length))
})

test('chained digest recovery updates publication hash and removes committed journal', () => {
 const w = fakeWorld(), rel = 'mind/digest/2026-12-07.md', text = '# Chat digest\nfixture-first-value fixture-second-value\n'
 writeInHome(w.home, rel, text, w.env)
 updateState(w.home, s => ({ ...s, coverage: { batches: { fixture: { digest: { rel, hash: sha(text) } } } } }), w.env)
 const link = fsOps.link
 fsOps.link = (from, to) => { if (/[\\/]state[\\/]\d{12}\.json$/.test(String(to))) throw new Error('Synthetic state outage'); return link(from, to) }
 try { assert.throws(() => scrubCoverage(w.home, ['fixture-first-value'], w.env), /Synthetic state outage/) } finally { fsOps.link = link }
 scrubCoverage(w.home, ['fixture-second-value'], w.env)
 const after = fs.readFileSync(join(w.home, rel), 'utf8')
 assert.ok(!after.includes('fixture-first-value') && !after.includes('fixture-second-value'))
 assert.equal(readState(w.home, w.env).coverage.batches.fixture.digest.hash, sha(after))
 assert.deepEqual(fs.readdirSync(join(w.home, 'mind/privacy/digest-scrubs')), [])
})

test('textless turn markers do not render headings or inflate digest counts', () => {
 const w = fakeWorld(), sessions = [{ id: 'empty-fixture', title: 'Empty fixture', messages: [{ role: 'assistant', text: '', endTurn: true }] }, { id: 'full-fixture', messages: [{ role: 'user', text: 'Visible fixture' }, { role: 'assistant', text: '', endTurn: true }] }]
 const result = writeDigest(w.home, 0, { env: w.env, now, sessions })
 assert.equal(result.sessions, 1); assert.equal(result.messages, 1)
 assert.doesNotMatch(fs.readFileSync(result.path, 'utf8'), /Empty fixture|Bot: /)
 assert.equal(sessions[0].messages[0].endTurn, true)
})

test('textless markers preserve pre-upgrade work sequence anchors', () => {
 const w = fakeWorld(), messages = [{ role: 'assistant', text: 'Completed task A.', at: null }]
 const read = (messages, offset) => observeWork(w.home, [{ id: 'fixture', messages }], w.env, { readStart: +now + offset, readEnd: +now + offset + 1000 })
 read(messages, 0)
 // Simulate the intermediate release that persisted a textless marker hash.
 updateState(w.home, s => ({ ...s, workSeen: { ...s.workSeen, fixture: { ...s.workSeen.fixture, sequence: [...s.workSeen.fixture.sequence, sha(JSON.stringify(['seen', 'fixture', 'assistant', ''])).slice(0, 12)] } } }), w.env)
 read([...messages, { role: 'assistant', text: '', endTurn: true, at: null }, { role: 'assistant', text: 'Fixed and tested task B.', at: null }], 2000)
 assert.ok(Object.values(readState(w.home, w.env).workEvidence).some(e => e.summary.includes('task B')))
 assert.equal(readState(w.home, w.env).workSeen.fixture.sequence.length, 2)
})

test('installation guidance includes explicit Linux and Windows profile selection', () => {
 const readme = fs.readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
 const install = readme.slice(readme.indexOf('## Install'), readme.indexOf('## ', readme.indexOf('## Install') + 3))
 assert.match(install, /On Linux and Windows.*--settings <file>.*ORCA_USER_DATA_PATH/)
})

test('null source titles survive recollection and a source scrub rewrite', () => {
 const w = fakeWorld(), sessions = [{ id: 'fixture', title: null, messages: [{ role: 'user', text: 'fixture-sensitive-value', at: +now }] }]
 archiveSources(w.home, sessions, w.env)
 archiveSources(w.home, sessions, w.env)
 assert.equal(Object.values(readState(w.home, w.env).coverage.sources)[0].title, null)
 scrubCoverage(w.home, ['fixture-sensitive-value'], w.env)
 assert.equal(Object.values(readState(w.home, w.env).coverage.sources)[0].title, null)
})

test('pairing links are masked in new digests and in retained coverage from version 3', () => {
 const w = fakeWorld()
 const link = 'orca://pair?exchange=made(up)fixture'
 const placeholder = 'x'.repeat(link.length)
 const text = value => String.raw`Pair:\n` + value + ' when ready.'
 const mask = '*'.repeat(link.length)
 const sessions = value => [{ id: 'pairing-fixture', messages: [{ role: 'assistant', text: text(value), at: +now }] }]
 archiveSources(w.home, sessions(placeholder), w.env)
 const [source] = Object.values(readState(w.home, w.env).coverage.sources)
 const dir = join(w.home, 'mind/coverage/sources')
 const path = join(dir, source.archive + '.json')
 const blob = JSON.parse(fs.readFileSync(path, 'utf8'))
 const original = blob.text.replace(placeholder, link)
 const body = JSON.stringify({ ...blob, text: original }) + '\n'
 const archive = sha(body)
 fs.writeFileSync(join(dir, archive + '.json'), body)
 updateState(w.home, s => ({
  ...s,
  coverage: { ...s.coverage, scrubVersion: 3, sources: { [source.id]: {
   ...source, archive, hash: sha(source.hashEncoding === 'json-string' ? JSON.stringify(original) : original),
  } } },
 }), w.env)

 maintainCoverage(w.home, w.env)
 const coverage = readState(w.home, w.env).coverage
 assert.equal(coverage.scrubVersion, REDACT_VERSION)
 const retained = coverage.sources[source.id]
 assert.equal(JSON.parse(fs.readFileSync(join(dir, retained.archive + '.json'), 'utf8')).text, text(mask))
 assert.equal(fs.existsSync(join(dir, archive + '.json')), false)
 assert.equal(redact(text(link)), text('[REDACTED]'))
 assert.equal(redact(text(link), [], true), text(mask))
 const result = writeDigest(w.home, 0, { env: w.env, now, sessions: sessions(link) })
 assert.doesNotMatch(fs.readFileSync(result.path, 'utf8'), /orca:\/\/pair/)
 assert.equal(looksSecret(text(link)), true)
 const prefixRule = { hash: sha('orca'), length: 'orca'.length }
 assert.equal(redactHashes(text(link), [prefixRule], true), text(mask))
})

test('pairing link masks preserve offsets beside text, escaped whitespace and markup', () => {
 const link = 'orca://pair?exchange=made(up)fixture'
 const mask = '*'.repeat(link.length)
 const prefixRule = { hash: sha('orca'), length: 'orca'.length }
 const contexts = {
  letter: value => `a${value} tail`,
  digit: value => `7${value} tail`,
  underscore: value => `_${value} tail`,
  'literal newline escape': value => String.raw`Pair:\n${value} tail`,
  'literal tab escape': value => String.raw`Pair:\t${value} tail`,
  JSON: value => JSON.stringify({ output: `Pair:\n${value}` }),
  Markdown: value => `[Pair](${value}) tail`,
  'adjacent Markdown and bare links': value => `[Pair](${value})${value}`,
  'double quotes': value => `"${value}" tail`,
  'single quotes': value => `'${value}' tail`,
  backticks: value => '`' + value + '` tail',
  'end of text': value => `Pair: ${value}`,
 }
 for (const [name, context] of Object.entries(contexts)) {
  const original = context(link)
  assert.equal(redact(original, [], true), context(mask), name)
  assert.equal(redactHashes(original, [prefixRule], true), context(mask), name)
  assert.equal(redact(original), context('[REDACTED]'), name)
  assert.equal(redactHashes(original, [prefixRule]), context('[REDACTED]'), name)
  assert.equal(looksSecret(original), true, name)
 }
})
