import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { claudeProjectDir } from '../lib/paths.mjs'
import { latestActivity, runPrecheck } from '../lib/precheck.mjs'
import { readState, writeState, emptyState } from '../lib/state.mjs'
import { fakeOrca, fakeWorld } from './helpers.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/automations.json', import.meta.url), 'utf8'))
const T0 = Date.parse('2026-11-29T12:00:00Z')

function session(home, id, title, records) {
  const dir = claudeProjectDir(home)
  mkdirSync(dir, { recursive: true })
  const lines = [{ type: 'custom-title', customTitle: title, sessionId: id }, ...records]
  const p = join(dir, `${id}.jsonl`)
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return p
}

const user = (at, text) => ({ type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: text } })
const asst = (at, content) => ({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { role: 'assistant', content } })
const toolResult = (at) => ({ type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'SECRET TOOL OUTPUT' }] } })

test('AE1: no activity since the last run skips and still refreshes cron.d', async () => {
  const { home, bot } = fakeWorld()
  writeState(home, { ...emptyState(), watermarks: { dream: T0 + 1000 } })
  const orca = fakeOrca({ automations: fixture, chats: [{ id: 'c1', title: 'Home', lastActivityAt: T0 }] })
  const r = await runPrecheck({ bot, job: 'dream', home, orca })
  assert.equal(r.run, false)
  assert.equal(readdirSync(join(home, 'cron.d')).length, 3)
  assert.equal(existsSync(join(home, 'mind/digest')), false)
})

test('new activity runs and writes a digest with no tool output', async () => {
  const { home, bot } = fakeWorld()
  writeState(home, { ...emptyState(), watermarks: { dream: T0 } })
  session(home, 's-new', 'Home', [
    user(T0 - 5000, 'old message before the watermark'),
    user(T0 + 1000, 'Please plan my week'),
    asst(T0 + 2000, [{ type: 'thinking', thinking: 'private thinking' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }]),
    toolResult(T0 + 3000),
    asst(T0 + 4000, [{ type: 'text', text: 'Here is your week.' }]),
  ])
  const orca = fakeOrca({ automations: fixture, chats: [{ id: 'c1', title: 'Home', lastActivityAt: T0 + 4000 }] })
  const now = new Date(T0 + 86400000)
  const r = await runPrecheck({ bot, job: 'dream', home, orca, now })
  assert.equal(r.run, true)
  const digest = readFileSync(r.digest.path, 'utf8')
  assert.match(digest, /Please plan my week/)
  assert.match(digest, /Here is your week/)
  assert.match(digest, /chat:s-new/)
  assert.doesNotMatch(digest, /SECRET TOOL OUTPUT|private thinking|old message|"command"/)
  assert.equal(readState(home).pendingActivity.dream, T0 + 4000)
  assert.equal(readState(home).watermarks.dream, T0, 'watermark moves only on run_report ok')
})

test('a session file older than the watermark is ignored', async () => {
  const { home, bot } = fakeWorld()
  writeState(home, { ...emptyState(), watermarks: { dream: T0 } })
  const p = session(home, 's-old', 'Old chat', [user(T0 + 1000, 'should not appear')])
  utimesSync(p, new Date(T0 - 60000), new Date(T0 - 60000))
  const orca = fakeOrca({ chats: [{ id: 'c1', title: 'Home', lastActivityAt: T0 + 9000 }] })
  const r = await runPrecheck({ bot, job: 'dream', home, orca })
  assert.doesNotMatch(readFileSync(r.digest.path, 'utf8'), /should not appear/)
})

test("orca-goals' own runs count as neither activity nor digest text", async () => {
  const { home, bot } = fakeWorld()
  writeState(home, { ...emptyState(), watermarks: { dream: T0 } })
  session(home, 's-own', 'orca-goals: dream run 3', [user(T0 + 1000, 'Run the dream job')])
  const orca = fakeOrca({ chats: [{ id: 'c2', title: 'orca-goals: dream run 3', lastActivityAt: T0 + 1000 }] })
  const r = await runPrecheck({ bot, job: 'dream', home, orca })
  assert.equal(r.run, false)
  assert.equal(latestActivity([{ title: 'orca-goals: dream run 1', lastActivityAt: 5 }, { title: 'Home', lastActivityAt: 3 }]), 3)
})

test('a paused bot skips; force runs anyway', async () => {
  const { home, bot } = fakeWorld()
  writeState(home, { ...emptyState(), paused: true })
  const orca = fakeOrca({ chats: [{ id: 'c1', title: 'Home', lastActivityAt: T0 }] })
  assert.equal((await runPrecheck({ bot, job: 'dream', home, orca })).run, false)
  assert.equal((await runPrecheck({ bot, job: 'dream', home, orca, force: true })).run, true)
})

test('the precheck binary exits 1 on any error and logs it', async () => {
  const { spawnSync } = await import('node:child_process')
  const { home, env } = fakeWorld()
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/precheck.mjs', import.meta.url)), '--bot', 'Testbot', '--job', 'dream'], {
    env: { ...process.env, ...env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca' },
    encoding: 'utf8',
  })
  assert.equal(r.status, 1)
  assert.match(readFileSync(join(home, 'mind/logs/precheck.log'), 'utf8'), /error:/)
})

test('skill-review gets its own digest of at most one week and leaves the nightly one alone', async () => {
  const { home, bot } = fakeWorld()
  const now = new Date(T0 + 86400000)
  session(home, 's-week', 'Home', [user(now.getTime() - 10 * 86400000, 'ten days ago'), user(now.getTime() - 3 * 86400000, 'three days ago')])
  const orca = fakeOrca({ chats: [{ id: 'c1', title: 'Home', lastActivityAt: now.getTime() - 3 * 86400000 }] })
  const dream = await runPrecheck({ bot, job: 'dream', home, orca, now })
  const review = await runPrecheck({ bot, job: 'skill-review', home, orca, now })
  assert.equal(review.run, true)
  assert.notEqual(review.digest.path, dream.digest.path)
  assert.match(review.digest.path, /mind[\\/]digest[\\/]\d{4}-\d{2}-\d{2}-skill-review\.md$/)
  const text = readFileSync(review.digest.path, 'utf8')
  assert.match(text, /three days ago/)
  assert.doesNotMatch(text, /ten days ago/)
  assert.match(readFileSync(dream.digest.path, 'utf8'), /ten days ago/)
  assert.deepEqual(Object.keys(readState(home).pendingActivity).sort(), ['dream', 'skill-review'])
  await assert.rejects(runPrecheck({ bot, job: 'nope', home, orca, now }), /unknown job/)
})
