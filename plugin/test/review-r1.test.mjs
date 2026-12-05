// Regression tests for the round 1 Codex review of PR #1.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, applyUnenroll, outsideCommands, plan, planUnenroll } from '../lib/enroll.mjs'
import { appendInHome, writeInHome } from '../lib/files.mjs'
import { GuardError, resolveWritable } from '../lib/guard.mjs'
import { log } from '../lib/precheck.mjs'
import { readState } from '../lib/state.mjs'
import { fakeOrca, fakeWorld, SYMLINK_SKIP } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const memory = (home) => readFileSync(join(home, 'MEMORY.md'), 'utf8')

async function enroll(bot, orca, settings = {}) {
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings })
  await apply(p, { orca, pluginRoot, now: new Date('2026-11-30T09:00:00') })
  return p
}

// P1-1: precheck logging
test('P1-1: a log file symlinked to MEMORY.md is refused and MEMORY.md is unchanged', { skip: SYMLINK_SKIP }, () => {
  const { home } = fakeWorld()
  const before = memory(home)
  mkdirSync(join(home, 'mind/logs'), { recursive: true })
  symlinkSync(join(home, 'MEMORY.md'), join(home, 'mind/logs/precheck.log'))
  assert.equal(log(home, 'synthetic review marker'), false)
  assert.equal(memory(home), before)
})

test('P1-1: a symlinked logs folder is refused and nothing is written outside', { skip: SYMLINK_SKIP }, () => {
  const { home } = fakeWorld()
  const outside = mkdtempSync(join(tmpdir(), 'orca-goals-outside-'))
  mkdirSync(join(home, 'mind'), { recursive: true })
  symlinkSync(outside, join(home, 'mind/logs'))
  assert.equal(log(home, 'marker'), false)
  assert.equal(existsSync(join(outside, 'precheck.log')), false)
})

test('P1-1: a log file hard-linked to MEMORY.md is refused', () => {
  const { home } = fakeWorld()
  const before = memory(home)
  mkdirSync(join(home, 'mind/logs'), { recursive: true })
  linkSync(join(home, 'MEMORY.md'), join(home, 'mind/logs/precheck.log'))
  assert.equal(log(home, 'marker'), false)
  assert.equal(memory(home), before)
})

test('P1-1: normal and error-path logging both land in mind/logs', async () => {
  const { spawnSync } = await import('node:child_process')
  const { home, env } = fakeWorld()
  assert.equal(log(home, 'normal line'), true)
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/precheck.mjs', import.meta.url)), '--bot', 'Testbot', '--job', 'dream'], {
    env: { ...process.env, ...env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca' },
    encoding: 'utf8',
  })
  assert.equal(r.status, 1)
  const text = readFileSync(join(home, 'mind/logs/precheck.log'), 'utf8')
  assert.match(text, /normal line/)
  assert.match(text, /error:/)
})

test('P1-1: append keeps only the tail of a long log', () => {
  const { home } = fakeWorld()
  appendInHome(home, 'mind/logs/x.log', 'a'.repeat(100))
  appendInHome(home, 'mind/logs/x.log', 'b'.repeat(100), { maxBytes: 150 })
  assert.equal(readFileSync(join(home, 'mind/logs/x.log'), 'utf8'), 'a'.repeat(50) + 'b'.repeat(100))
})

// P1-2: runtime copy and every guarded write
test('P1-2: a runtime file hard-linked to MEMORY.md is refused and MEMORY.md is unchanged', async () => {
  const { home, bot } = fakeWorld()
  const before = memory(home)
  mkdirSync(join(home, 'mind/bin'), { recursive: true })
  linkSync(join(home, 'MEMORY.md'), join(home, 'mind/bin/mcp.mjs'))
  await assert.rejects(enroll(bot, fakeOrca()), /hard links/)
  assert.equal(memory(home), before)
})

test('P1-2: a dangling runtime symlink pointing outside is refused and creates nothing', { skip: SYMLINK_SKIP }, async () => {
  const { home, bot } = fakeWorld()
  const outside = join(mkdtempSync(join(tmpdir(), 'orca-goals-outside-')), 'created.mjs')
  mkdirSync(join(home, 'mind/bin'), { recursive: true })
  symlinkSync(outside, join(home, 'mind/bin/mcp.mjs'))
  await assert.rejects(enroll(bot, fakeOrca()), /symlink/)
  assert.equal(existsSync(outside), false)
})

test('P1-2: the guard refuses dangling symlinks, linked parents and hard links', { skip: SYMLINK_SKIP }, () => {
  const { home } = fakeWorld()
  mkdirSync(join(home, 'goals'))
  symlinkSync('/nonexistent/target', join(home, 'goals/dangling.md'))
  assert.throws(() => resolveWritable(home, 'goals/dangling.md'), GuardError)
  symlinkSync(join(home, 'skills'), join(home, 'goals/linked'))
  assert.throws(() => resolveWritable(home, 'goals/linked/SKILL.md'), GuardError)
  linkSync(join(home, 'SOUL.md'), join(home, 'goals/soul-twin.md'))
  assert.throws(() => writeInHome(home, 'goals/soul-twin.md', 'x'), /hard links/)
  assert.equal(readFileSync(join(home, 'SOUL.md'), 'utf8'), 'I am a test bot.\n')
})

// P2-1: one message per day across processes
function runChildren(n, env) {
  const start = String(Date.now() + 600)
  const child = fileURLToPath(new URL('./fixtures/race-child.mjs', import.meta.url))
  return Promise.all(
    Array.from({ length: n }, () =>
      new Promise((resolve, reject) => {
        const c = spawn(process.execPath, [child], { env: { ...process.env, ...env, RACE_START: start } })
        let out = ''
        let err = ''
        c.stdout.on('data', (d) => (out += d))
        c.stderr.on('data', (d) => (err += d))
        c.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err))))
      }),
    ),
  )
}

test('P2-1: eight processes racing for the daily message: exactly one sends', async () => {
  const { home, bot, env } = fakeWorld()
  mkdirSync(join(home, 'mind'), { recursive: true })
  const results = await runChildren(8, { ...env, RACE_HOME: home, RACE_BOT: bot, RACE_MODE: 'message' })
  assert.equal(results.filter((r) => r === 'send').length, 1, results.join(','))
  assert.equal(results.filter((r) => r === 'hold').length, 7)
})

test('P2-1: state updates from separate processes are never lost', async () => {
  const { home, bot, env } = fakeWorld()
  mkdirSync(join(home, 'mind'), { recursive: true })
  await runChildren(6, { ...env, RACE_HOME: home, RACE_BOT: bot, RACE_MODE: 'incr' })
  assert.equal(readState(home).counter, 30)
  assert.deepEqual(readdirSync(join(home, 'mind/state')).filter((f) => f.startsWith('.tmp')), [], 'no temp files left')
})

// P2-2: model and effort reconcile
test('P2-2: changing model and effort after enrollment edits the automation', async () => {
  const { bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca, { model: 'sonnet', effort: 'medium' })
  const p = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { model: 'opus', effort: 'high' } })
  const edit = p.steps.find((s) => s.kind === 'edit-automation')
  assert.ok(edit, 'expected an edit step')
  assert.deepEqual(edit.args.slice(3), ['--model', 'opus', '--effort', 'high'])
  await apply(p, { orca, pluginRoot })
  assert.deepEqual([orca.state.automations[0].model, orca.state.automations[0].effort], ['opus', 'high'])
  const again = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { model: 'opus', effort: 'high' } })
  assert.equal(again.steps.some((s) => s.kind === 'edit-automation'), false)
})

test('P2-2: when Orca does not list model and effort, the recorded settings are used', async () => {
  const { bot } = fakeWorld()
  const orca = fakeOrca()
  await enroll(bot, orca)
  for (const a of orca.state.automations) {
    delete a.model
    delete a.effort
  }
  const same = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  assert.equal(same.steps.some((s) => s.kind === 'edit-automation'), false)
  const changed = await plan({ bot, orca, pluginRoot, nodePath: '/usr/local/bin/node', settings: { dreamEffort: 'low' } })
  assert.ok(changed.steps.some((s) => s.kind === 'edit-automation'))
})

// P3: unenroll
test('P3: unenroll removes automations, the MCP entry and the runtime, and keeps bot files', async () => {
  const { home, bot } = fakeWorld()
  const orca = fakeOrca({ automations: [{ id: 'keep-1', name: 'Not ours', bot: { botId: '00000000-0000-4000-8000-000000000001' } }] })
  orca.call = ((orig) => async (args) => {
    if (args[0] === 'automations' && args[1] === 'remove') {
      orca.state.automations = orca.state.automations.filter((a) => a.id !== args[2])
      orca.calls.push(args)
      return {}
    }
    if (args[0] === 'bot' && args[1] === 'tools' && args[2] === 'rm') {
      orca.state.tools.own = orca.state.tools.own.filter((t) => t.name !== args[3])
      orca.calls.push(args)
      return {}
    }
    return orig(args)
  })(orca.call)
  await enroll(bot, orca)
  writeInHome(home, 'dreams/alignment/latest.md', 'kept\n')
  const p = await planUnenroll({ bot, orca })
  assert.deepEqual(outsideCommands(p), [...orca.state.automations.slice(1).map((a) => `orca automations remove ${a.id}`), 'orca bot tools rm orca-goals --bot Testbot'])
  assert.deepEqual(orca.state.automations.slice(1).map((a) => a.name), ['orca-goals: dream', 'orca-goals: study', 'orca-goals: skill-review', 'orca-goals: inbox-delivery', 'orca-goals: memory-upkeep', 'orca-goals: relationships', 'orca-goals: ideas'])
  await applyUnenroll(p, { orca })
  assert.deepEqual(orca.state.automations.map((a) => a.id), ['keep-1'])
  assert.equal(orca.state.tools.own.length, 0)
  for (const gone of ['mind/bin', 'mind/lib', 'mind/templates', 'mind/VERSION']) assert.equal(existsSync(join(home, gone)), false, gone)
  for (const kept of ['USER.md', 'dreams/alignment/latest.md', 'mind/jobs/dream.md', 'mind/state', 'proposals/soul']) assert.ok(existsSync(join(home, kept)), kept)
})
