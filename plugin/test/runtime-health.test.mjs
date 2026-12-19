import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reconcileRuntime, runtimeStamp } from '../lib/enroll.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { jobHealth, recordPrecheck, trackedPrecheck, runCorrelationPath } from '../lib/health.mjs'
import { dreamTools } from '../lib/tools/dream.mjs'
import { BOT_ID, fakeWorld, fakeOrca } from './helpers.mjs'
import { HOST, fsOps } from '../lib/platform.mjs'
import { createOrca } from '../lib/orca.mjs'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost } from './helpers.mjs'
import { allTools } from '../lib/tools/index.mjs'
const pluginRoot = fileURLToPath(new URL('..', import.meta.url))

test('upgraded bots retain report-only evidence until local job health exists', async () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind/reports'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  writeFileSync(join(w.home, 'mind/reports/2026-12-04-dream.md'), '# Dream\n\n- status: ok\n')
  const cli = fakeOrca({ automations: [{ id: 'legacy-dream', name: 'orca-goals: dream', bot: { botId: BOT_ID }, enabled: true }] })
  let status = 'completed'
  cli.automationRuns = async () => [{ status, startedAt: new Date('2026-12-04T04:00:00').getTime() }]
  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli, env: w.env })
  deactivate()
  for (status of ['completed', 'skipped_precheck']) {
    const job = (await requests['mind.overview']({})).bots[0].jobs.find(j => j.key === 'dream')
    assert.equal(job.health, null)
    assert.equal(job.lastRun.status, 'ok')
    assert.equal(job.lastRun.date, '2026-12-04')
  }
})

test('failed, blocked and unverified report outcomes outrank partial-input metrics', () => {
  for (const status of ['failed', 'blocked', 'unverified']) {
    for (const metrics of [{ skipped: 1 }, { deferred: 2 }, { omittedFrom: Date.now() }]) {
      const w = fakeWorld()
      recordPrecheck(w.home, 'dream', null, { started: Date.now(), status: 'quiet_skip', reason: 'Partial input', metrics }, w.env)
      dreamTools(w).find(t => t.name === 'run_report').handler({ job: 'dream', status: status === 'unverified' ? 'ok' : status, summary: 'Report outcome' })
      const health = jobHealth(w.home, 'dream', null, w.env)
      assert.equal(health.status, status)
      assert.deepEqual(health.metrics, metrics)
    }
  }
})

test('backlog classification uses structured counts, independent of reason wording', async () => {
  const w = fakeWorld()
  const result = await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: false, reason: 'Sources remain unread', sessions: { read: 0, deferred: 3 } }))
  assert.equal(result.precheck.status, 'unread_backlog')
  const quiet = await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: false, reason: 'No budget needed today', sessions: { read: 0, deferred: 0 } }))
  assert.equal(quiet.precheck.status, 'quiet_skip')
})

for (const supported of [true, false]) test(`concurrent history calls share one initial probe (supported: ${supported})`, async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const calls = []
  const cli = createOrca(async args => {
    calls.push(args)
    if (calls.length === 1) await gate
    return { code: supported ? 0 : 1, stdout: JSON.stringify(supported ? { ok: true, result: { runs: [{ id: args[3] }] } } : { ok: false, error: { code: 'unknown_command', message: 'unsupported' } }) }
  })
  const ids = ['one', 'two', 'three', 'four']
  const pending = Promise.all(ids.map(id => cli.automationRuns(id)))
  assert.equal(calls.length, 1)
  release()
  const results = await pending
  assert.equal(calls.length, supported ? ids.length : 1)
  assert.deepEqual(results, supported ? ids.map(id => [{ id }]) : ids.map(() => null))
})

test('a shared history probe failure remains visible and can be retried', async () => {
  let calls = 0
  const cli = createOrca(async () => ({ code: ++calls === 1 ? 1 : 0, stdout: JSON.stringify(calls === 1 ? { ok: false, error: { code: 'consent_required', message: 'consent required' } } : { ok: true, result: { runs: [] } }) }))
  const attempts = await Promise.allSettled([cli.automationRuns('one'), cli.automationRuns('two')])
  assert.equal(calls, 1)
  assert.ok(attempts.every(attempt => attempt.status === 'rejected' && attempt.reason.code === 'consent_required'))
  assert.deepEqual(await cli.automationRuns('one'), [])
  assert.equal(calls, 2)
})

test('manual backfill preserves scheduled-run health and cannot create a missing report', async () => {
  const w = fakeWorld()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'copilot' }))
  const previous = { started: Date.now() - 10000, finished: Date.now() - 5000, status: 'ok', reason: 'Scheduled run completed' }
  recordPrecheck(w.home, 'dream', null, previous, w.env)
  await runPrecheck({ ...w, job: 'dream', orca: fakeOrca(), backfill: { sinceMs: Date.now() - 86400000 } })
  assert.deepEqual(readState(w.home, w.env).health.dream, previous)
  assert.equal(jobHealth(w.home, 'dream', null, w.env, Date.now() + 7200000).status, 'ok')
  await runPrecheck({ ...w, job: 'study', orca: fakeOrca(), backfill: { sinceMs: Date.now() - 86400000 } })
  assert.equal(jobHealth(w.home, 'study', null, w.env, Date.now() + 7200000), null)
})

test('an unknown job is rejected without leaving a stray health record', async () => {
  const w = fakeWorld()
  await assert.rejects(runPrecheck({ ...w, job: 'unknown', orca: fakeOrca() }), /unknown job/)
  assert.equal(readState(w.home, w.env).health, undefined)
})

test('a partial Dream update is ok with explicitly unchanged remaining artifacts', async () => {
  const w = fakeWorld()
  await runPrecheck({ ...w, job: 'dream', orca: fakeOrca(), force: true })
  mkdirSync(join(w.home, 'dreams/alignment'), { recursive: true })
  writeFileSync(join(w.home, 'dreams/alignment/latest.md'), '# Updated dream\n')
  const report = dreamTools(w).find(t => t.name === 'run_report')
  report.handler({ job: 'dream', status: 'ok', summary: 'Updated dream; USER has no changes', no_change: true })
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'ok')
})

test('old runtime refresh preserves owner files, pause, approvals and custom schedules', () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  updateState(w.home, s => ({ ...s, paused: true, approvals: { kept: true }, jobSettings: { dream: { schedule: 'custom' } } }), w.env)
  const before = readState(w.home, w.env)
  const soul = readFileSync(join(w.home, 'SOUL.md'), 'utf8')
  assert.equal(reconcileRuntime({ ...w, pluginRoot }), true)
  assert.equal(readFileSync(join(w.home, 'mind/VERSION'), 'utf8').trim(), runtimeStamp(pluginRoot))
  assert.deepEqual(readState(w.home, w.env), before)
  assert.equal(readFileSync(join(w.home, 'SOUL.md'), 'utf8'), soul)
  assert.equal(reconcileRuntime({ ...w, pluginRoot }), false)
})

for (const platform of ['darwin', 'win32']) test(`${platform}: interrupted template copy keeps old stamp and retries safely`, () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  const original = { platform: HOST.platform, rename: fsOps.rename }
  HOST.platform = platform
  fsOps.rename = (from, to) => {
    if (String(to).endsWith('jobs/study.md')) throw Object.assign(new Error('interrupted copy'), { code: 'EIO' })
    return original.rename(from, to)
  }
  try {
    assert.throws(() => reconcileRuntime({ ...w, pluginRoot }), /interrupted/)
    assert.equal(readFileSync(join(w.home, 'mind/VERSION'), 'utf8'), '0.4.1')
  } finally { fsOps.rename = original.rename; HOST.platform = original.platform }
  assert.equal(reconcileRuntime({ ...w, pluginRoot }), true)
  assert.equal(readFileSync(join(w.home, 'mind/VERSION'), 'utf8').trim(), runtimeStamp(pluginRoot))
})

test('activation upgrades enrolled runtime and adds default memory upkeep without enrolling bots', async () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  const { host, requests } = fakeHost({})
  const cli = fakeOrca()
  activate(host, { cli, env: w.env, autoApply: false })
  const b = (await requests['mind.overview']({ refreshMirrors: false })).bots[0]
  assert.equal(b.runtimeCompatible, true)
  assert.equal(b.version, b.expectedRuntime)
  assert.equal(cli.state.automations.length, 3)
  assert.equal(cli.state.automations[0].name, 'orca-goals: memory-upkeep')
  assert.ok(cli.calls.every(args => args[0] === 'automations' && args[1] === 'create'))
})

test('an explicit empty bot selection prevents automatic runtime writes', async () => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  const { host, requests } = fakeHost({ bots: '' })
  activate(host, { cli: fakeOrca(), env: w.env })
  deactivate()
  await requests['mind.overview']({ refreshMirrors: false })
  assert.equal(readFileSync(join(w.home, 'mind/VERSION'), 'utf8'), '0.4.1')
})

test('quiet skip and failed precheck replace old success health', async () => {
  const w = fakeWorld()
  await runPrecheck({ ...w, job: 'study', orca: fakeOrca() })
  assert.equal(jobHealth(w.home, 'study', null, w.env).status, 'quiet_skip')
  const bad = fakeOrca()
  bad.listAutomations = async () => { throw new Error('consent required') }
  await assert.rejects(runPrecheck({ ...w, job: 'study', orca: bad }), /consent/)
  assert.equal(jobHealth(w.home, 'study', null, w.env).status, 'consent_failure')
})

test('successful automation without final report is incomplete', () => {
  const w = fakeWorld()
  const precheck = { id: 'synthetic-run', started: Date.now(), status: 'awaiting_report' }
  recordPrecheck(w.home, 'dream', null, precheck, w.env)
  assert.equal(jobHealth(w.home, 'dream', { status: 'completed', startedAt: precheck.started - 100, precheckResult: { stdout: JSON.stringify({ precheck }) } }, w.env).status, 'missing_report')
})

test('actual history preserves quiet skips, failures and timeouts instead of old success', () => {
  const w = fakeWorld()
  const at = Date.now()
  recordPrecheck(w.home, 'dream', null, { started: at - 10000, finished: at - 5000, status: 'ok' }, w.env)
  const precheck = { started: at, status: 'quiet_skip', reason: 'no new activity' }
  assert.equal(jobHealth(w.home, 'dream', { startedAt: at, status: 'skipped_precheck', precheckResult: { stdout: JSON.stringify({ precheck }) } }, w.env).status, 'quiet_skip')
  assert.equal(jobHealth(w.home, 'dream', { startedAt: at, status: 'failed' }, w.env).status, 'failed_run')
  assert.equal(jobHealth(w.home, 'dream', { startedAt: at, status: 'skipped_precheck', precheckResult: { timedOut: true } }, w.env).status, 'timeout')
  assert.equal(jobHealth(w.home, 'dream', { startedAt: at, status: 'completed' }, w.env).status, 'missing_report')
})

test('fresh artifact writes finish the contract and recovered tool errors are counted', async () => {
  const w = fakeWorld()
  await runPrecheck({ ...w, job: 'study', orca: fakeOrca(), force: true })
  const tools = Object.fromEntries(allTools(w).map(t => [t.name, t.handler]))
  assert.throws(() => tools.study_write({}), /goals/)
  tools.study_write({ goals: [] })
  tools.run_report({ job: 'study', status: 'ok', summary: 'Updated learning state' })
  const facts = jobHealth(w.home, 'study', null, w.env)
  assert.equal(facts.status, 'ok')
  assert.equal(facts.retries, 1)
  assert.ok(facts.report)
})

test('failed reads and unread backlog remain visible after a completion', () => {
  const w = fakeWorld()
  recordPrecheck(w.home, 'study', null, { started: Date.now(), status: 'ok', reason: 'partial', metrics: { skipped: 1 } }, w.env)
  assert.equal(jobHealth(w.home, 'study', null, w.env).status, 'source_failure')
  recordPrecheck(w.home, 'study', null, { started: Date.now(), status: 'ok', reason: 'partial', metrics: { deferred: 2 } }, w.env)
  assert.equal(jobHealth(w.home, 'study', null, w.env).status, 'unread_backlog')
})

test('history probes flag syntax and falls back only on unsupported capability', async () => {
  const calls = []
  const cli = createOrca(async args => {
    calls.push(args)
    return { stdout: JSON.stringify({ ok: false, error: { code: 'unknown_command', message: 'unsupported' } }), code: 1 }
  })
  assert.equal(await cli.automationRuns('example'), null)
  assert.equal(await cli.automationRuns('example'), null)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['automations', 'runs', '--id', 'example', '--limit', '20', '--json'])
  const denied = createOrca(async () => ({ stdout: JSON.stringify({ ok: false, error: { code: 'consent_required', message: 'consent required' } }), code: 1 }))
  await assert.rejects(denied.automationRuns('example'), /consent/)
})

test('ok report cannot hide omitted required writes; explicit no-change can finish', async () => {
  const w = fakeWorld()
  await runPrecheck({ ...w, job: 'dream', orca: fakeOrca(), force: true })
  const report = dreamTools({ ...w }).find(t => t.name === 'run_report')
  assert.throws(() => report.handler({ job: 'dream', status: 'ok', summary: 'done' }), /required writes/)
  const result = report.handler({ job: 'dream', status: 'ok', summary: 'No new evidence', no_change: true })
  assert.ok(result.report)
  assert.equal(jobHealth(w.home, 'dream', null, w.env).status, 'no_change')
})


test('a missing automation does not disable history for other jobs', async () => {
  const cli = createOrca(async args => ({ code: args[3] === 'missing' ? 1 : 0, stdout: JSON.stringify(args[3] === 'missing' ? { ok: false, error: { code: 'not_found', message: 'Automation not found' } } : { ok: true, result: { runs: [{ id: 'visible-run' }] } }) }))
  await assert.rejects(cli.automationRuns('missing'), { code: 'not_found' })
  assert.deepEqual(await cli.automationRuns('existing'), [{ id: 'visible-run' }])
})

test('report retry counts reset for the next report in the same session', () => {
  const w = fakeWorld()
  const tools = Object.fromEntries(allTools(w).map(t => [t.name, t.handler]))
  assert.throws(() => tools.study_write({}), /goals/)
  tools.study_write({ goals: [] })
  tools.run_report({ job: 'study', status: 'blocked', summary: 'Reviewed validation recovery' })
  assert.equal(readState(w.home, w.env).health.study.retries, 1)
  tools.run_report({ job: 'study', status: 'blocked', summary: 'Independent next report' })
  assert.equal(readState(w.home, w.env).health.study.retries, 0)
})

test('the precheck watchdog records timeout and exits without waiting for a hung CLI', async () => {
  const { spawn } = await import('node:child_process')
  const w = fakeWorld()
  // Speed up only the outer watchdog, retaining the real CLI and entry point.
  const preload = 'const original = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 55000 ? 1 : ms, ...args)'
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, join(pluginRoot, 'bin/precheck.mjs'), '--bot', w.bot, '--job', 'dream'], { env: { ...process.env, ...w.env, ORCA_GOALS_ORCA_BIN: process.execPath }, timeout: 5000 })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', data => { stdout += data })
    child.stderr.on('data', data => { stderr += data })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
  assert.equal(result.code, 1, result.stderr)
  const output = JSON.parse(result.stdout.trim())
  assert.equal(output.reason, 'timeout')
  assert.equal(output.precheck.status, 'timeout')
  assert.equal(readState(w.home, w.env).health.dream.status, 'timeout')
})


test('a successful read of another input cannot clear an unresolved read failure', async () => {
 const w = fakeWorld()
 const session = {}
 const tools = Object.fromEntries(allTools({ ...w, session }).map(t => [t.name, t.handler]))
 assert.throws(() => tools.digest_read({ job: 'study' }))
 assert.equal(session.toolErrors, 1)
 await runPrecheck({ ...w, job: 'dream', orca: fakeOrca(), force: true })
 tools.digest_read({ job: 'dream' })
 assert.equal(session.toolErrors, 1)
 await runPrecheck({ ...w, job: 'study', orca: fakeOrca(), force: true })
 tools.digest_read({ job: 'study' })
 assert.equal(session.toolErrors, 0)
 assert.throws(() => tools.digest_read({ job: 'study', batch: 'unavailable-batch' }))
 tools.run_report({ job: 'study', status: 'blocked', summary: 'Another input is still unavailable' })
 assert.equal(session.toolErrors, 0)
 assert.equal(session.toolRetries, 0)
})


for (const manualFirst of [false, true]) test(`overlapping reports use authenticated invocation snapshots (manual first: ${manualFirst})`, async () => {
 const { runNow } = await import('../lib/enroll.mjs')
 const w = fakeWorld()
 mkdirSync(join(w.home, 'dreams/alignment'), { recursive: true })
 const artifacts = ['dreams/alignment/latest.md', 'USER.md']
 for (const file of artifacts) writeFileSync(join(w.home, file), '# Baseline A\n')
 const scheduled = await trackedPrecheck({ ...w, job: 'dream' }, async () => ({ run: true, reason: 'scheduled' }))
 for (const file of artifacts) writeFileSync(join(w.home, file), '# Scheduled update B\n')
 const orca = fakeOrca({ automations: [{ id: 'dream-job', name: 'orca-goals: dream', bot: { botId: BOT_ID } }] })
 const runs = [{ id: 'scheduled-run', automationId: 'dream-job', chatSessionId: 'scheduled-session', trigger: 'scheduled', status: 'dispatched', precheckResult: { stdout: JSON.stringify({ precheck: scheduled.precheck }) } }]
 let historyReads = 0
 orca.automationRuns = async () => historyReads++ ? runs : [] // Schedule starts after the plugin guard.
 orca.runAutomation = async () => {
  const run = { id: 'manual-run', automationId: 'dream-job', chatSessionId: 'manual-session', trigger: 'manual', status: 'dispatched' }
  runs.push(run)
  return { run }
 }
 await runNow({ ...w, job: 'dream', orca })
 const manual = readState(w.home, w.env).health.dream
 const make = id => Object.fromEntries(allTools({ ...w, orca, env: { ...w.env, ORCA_AGENT_SESSION_ID: id } }).map(t => [t.name, t.handler]))
 const a = make('scheduled-session'); const b = make('manual-session')
 assert.equal((await a.run_context({ job: 'dream' })).precheck_id, scheduled.precheck.id)
 assert.equal((await b.run_context({ job: 'dream' })).precheck_id, manual.id)
 assert.throws(() => b.run_report({ job: 'dream', status: 'ok', summary: 'Manual has not changed its baseline' }), /required writes/)
 const scheduledReport = () => a.run_report({ job: 'dream', status: 'ok', summary: 'Scheduled wrote B' })
 const manualReport = () => b.run_report({ job: 'dream', status: 'ok', summary: 'Manual checked B', no_change: true })
 if (manualFirst) { assert.equal(manualReport().status, 'no_change'); assert.equal(scheduledReport().status, 'ok') }
 else { assert.equal(scheduledReport().status, 'ok'); assert.equal(readState(w.home, w.env).health.dream.id, manual.id); assert.equal(manualReport().status, 'no_change') }
 assert.equal(readState(w.home, w.env).health.dream.id, manual.id)
 assert.equal(readState(w.home, w.env).healthRuns[scheduled.precheck.id].status, 'ok')
 assert.equal(readState(w.home, w.env).health.dream.status, 'no_change')
 const later = await trackedPrecheck({ ...w, job: 'dream' }, async () => ({ run: true }))
 assert.equal(manualReport().status, 'unverified', 'a later report in the old session must not borrow the new run')
 assert.equal(readState(w.home, w.env).health.dream.id, later.precheck.id)
 assert.equal(readState(w.home, w.env).health.dream.status, 'awaiting_report')
})

test('unmatched invocation context cannot borrow a forced shared snapshot', async () => {
 const w = fakeWorld()
 const precheck = await trackedPrecheck({ ...w, job: 'study', force: true }, async () => ({ run: true }))
 const orca = fakeOrca({ automations: [{ id: 'study-job', name: 'orca-goals: study', bot: { botId: BOT_ID } }] })
 orca.automationRuns = async () => [{ id: 'other-run', automationId: 'study-job', chatSessionId: 'another-session', status: 'dispatched', trigger: 'manual' }]
 const tools = Object.fromEntries(allTools({ ...w, orca, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'unmatched-session' } }).map(t => [t.name, t.handler]))
 const context = await tools.run_context({ job: 'study' })
 assert.match(context.warning, /No matching live/)
 assert.equal(context.precheck_id, undefined)
 const result = tools.run_report({ job: 'study', status: 'ok', no_change: true, summary: context.warning })
 assert.equal(result.status, 'unverified')
 assert.equal(readState(w.home, w.env).health.study.id, precheck.precheck.id)
 assert.equal(readState(w.home, w.env).health.study.status, 'unverified')
})


test('legacy reporting ignores abandoned baselines from earlier attempts', async () => {
 const w = fakeWorld()
 mkdirSync(join(w.home, 'goals'), { recursive: true })
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# First baseline\n')
 await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: true }))
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Second baseline\n')
 const current = await trackedPrecheck({ ...w, job: 'study', force: true }, async () => ({ run: true }))
 const tools = Object.fromEntries(allTools(w).map(t => [t.name, t.handler]))
 assert.notEqual(tools.run_report({ job: 'study', status: 'ok', summary: 'Completed the latest legacy attempt', no_change: true }).status, 'unverified')
 assert.equal(readState(w.home, w.env).health.study.status, 'no_change')
 assert.equal(readState(w.home, w.env).health.study.id, current.precheck.id)
})


test('a direct manual invocation prepares one fresh baseline after dispatch visibility catches up', async () => {
 const w = fakeWorld()
 const scheduled = await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: true }))
 const orca = fakeOrca({ automations: [{ id: 'study-job', name: 'orca-goals: study', bot: { botId: BOT_ID } }] })
 let reads = 0
 orca.automationRuns = async () => ++reads < 2 ? [] : [{ id: 'direct-run', automationId: 'study-job', chatSessionId: 'direct-session', status: 'dispatched', trigger: 'manual' }]
 const tools = Object.fromEntries(allTools({ ...w, orca, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'direct-session' } }).map(t => [t.name, t.handler]))
 const first = await tools.run_context({ job: 'study' })
 assert.equal(reads, 2)
 assert.ok(first.precheck_id)
 assert.notEqual(first.precheck_id, scheduled.precheck.id)
 assert.deepEqual(await tools.run_context({ job: 'study' }), first)
 assert.equal(readState(w.home, w.env).health.study.id, scheduled.precheck.id)
 assert.equal(readState(w.home, w.env).healthRuns[first.precheck_id].automationRun, 'direct-run')
})


test('an evicted invocation binding never falls back to the latest shared snapshot', async () => {
 const w = fakeWorld()
 const first = await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: true }))
 const orca = fakeOrca({ automations: [{ id: 'study-job', name: 'orca-goals: study', bot: { botId: BOT_ID } }] })
 orca.automationRuns = async () => [{ id: 'scheduled-run', automationId: 'study-job', chatSessionId: 'scheduled-session', status: 'dispatched', trigger: 'scheduled', precheckResult: { stdout: JSON.stringify({ precheck: first.precheck }) } }]
 const tools = Object.fromEntries(allTools({ ...w, orca, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'scheduled-session' } }).map(t => [t.name, t.handler]))
 await tools.run_context({ job: 'study' })
 const current = await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: true }))
 updateState(w.home, st => { const runs = { ...st.healthRuns }; delete runs[first.precheck.id]; return { ...st, healthRuns: runs } }, w.env)
 assert.equal(tools.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Evicted baseline is unavailable' }).status, 'unverified')
 assert.equal(readState(w.home, w.env).health.study.id, current.precheck.id)
 assert.equal(readState(w.home, w.env).health.study.status, 'awaiting_report')
})


test('a legacy report cannot overwrite a precheck that starts while its report file is published', async () => {
 const { artifactSnapshot } = await import('../lib/health.mjs')
 const w = fakeWorld()
 mkdirSync(join(w.home, 'goals'), { recursive: true })
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Baseline\n')
 const first = await trackedPrecheck({ ...w, job: 'study' }, async () => ({ run: true }))
 writeFileSync(join(w.home, 'goals/STUDYING.md'), '# Updated artifact\n')
 const tools = Object.fromEntries(allTools(w).map(t => [t.name, t.handler]))
 const rename = fsOps.rename
 let injected = false
 fsOps.rename = (from, to) => {
  if (!injected && String(to).replaceAll('\\', '/').includes('/mind/reports/')) {
   injected = true
   recordPrecheck(w.home, 'study', null, { id: 'racing-precheck', started: Date.now(), status: 'awaiting_report', artifacts: artifactSnapshot(w.home, 'study', w.env) }, w.env)
  }
  return rename(from, to)
 }
 let result
 try { result = tools.run_report({ job: 'study', status: 'ok', summary: 'Published the first run report' }) }
 finally { fsOps.rename = rename }
 assert.equal(injected, true)
 assert.equal(result.status, 'ok')
 assert.equal(readState(w.home, w.env).health.study.id, 'racing-precheck')
 assert.equal(readState(w.home, w.env).health.study.status, 'awaiting_report')
 assert.equal(readState(w.home, w.env).healthRuns[first.precheck.id].status, 'ok')
})


test('a dispatched Run now stays successful if invocation correlation cannot be persisted', async () => {
 const { runNow } = await import('../lib/enroll.mjs')
 const w = fakeWorld()
 const orca = fakeOrca({ automations: [{ id: 'study-job', name: 'orca-goals: study', bot: { botId: BOT_ID } }] })
 const run = { id: 'dispatched-run', automationId: 'study-job', chatSessionId: 'manual-session', status: 'dispatched', trigger: 'manual' }
 let dispatches = 0
 const link = fsOps.link
 orca.runAutomation = async () => {
  dispatches++
  fsOps.link = () => { throw new Error('Correlation persistence unavailable') }
  return { run }
 }
 orca.automationRuns = async () => dispatches ? [run] : []
 try { assert.equal(await runNow({ ...w, job: 'study', orca }), 'study-job') }
 finally { fsOps.link = link }
 assert.equal(dispatches, 1)
 const initial = readState(w.home, w.env).health.study.id
 const tools = Object.fromEntries(allTools({ ...w, orca, env: { ...w.env, ORCA_AGENT_SESSION_ID: 'manual-session' } }).map(t => [t.name, t.handler]))
 assert.ok(existsSync(join(w.home, runCorrelationPath(run.id))))
 const context = await tools.run_context({ job: 'study' })
 assert.ok(context.precheck_id)
 assert.equal(context.precheck_id, initial)
 assert.equal(existsSync(join(w.home, runCorrelationPath(run.id))), false)
 await tools.run_report({ job: 'study', status: 'ok', summary: 'No changes needed', no_change: true })
 assert.equal(readState(w.home, w.env).health.study.id, initial)
 assert.equal(readState(w.home, w.env).health.study.status, 'no_change')
 assert.equal(dispatches, 1)
})


test('Run now exposes a successful dispatch when both correlation writes fail', async () => {
 const { runNow } = await import('../lib/enroll.mjs')
 const w = fakeWorld()
 const orca = fakeOrca({ automations: [{ id: 'study-job', name: 'orca-goals: study', bot: { botId: BOT_ID } }] })
 const { link, rename } = fsOps
 let dispatches = 0
 orca.runAutomation = async () => {
  dispatches++
  fsOps.link = fsOps.rename = () => { throw new Error('Storage unavailable') }
  return { run: { id: 'dispatched-run' } }
 }
 try {
  await assert.rejects(runNow({ ...w, job: 'study', orca }), /run started, but its report correlation could not be saved/)
 } finally { fsOps.link = link; fsOps.rename = rename }
 assert.equal(dispatches, 1)
 assert.equal(existsSync(join(w.home, runCorrelationPath('pending:study-job'))), false, 'failed post-dispatch correlation must release its pending marker')
})

test('the run watchdog only cancels dispatched runs past the timeout on a supported host', async () => {
  const { cancelOverdueRuns, RUN_TIMEOUT_MS } = await import('../lib/run-status.mjs')
  const now = Date.parse('2026-12-04T10:00:00Z')
  const start = now - RUN_TIMEOUT_MS - 1
  const runs = [
    { id: 'old', automationId: 'one', status: 'dispatched', startedAt: start },
    { id: 'at-limit', status: 'dispatched', startedAt: start + 1 },
    { id: 'slow-start', status: 'dispatched', startedAt: start, dispatchedAt: now - 5 },
    { id: 'dispatching', status: 'dispatching', startedAt: start },
    { id: 'failed', status: 'failed', startedAt: start },
    { id: 'other-job', automationId: 'two', status: 'dispatched', startedAt: start },
    { id: 'no-timestamp', status: 'dispatched' },
  ]
  for (const supported of [false, true]) {
    const calls = []
    const cli = createOrca(async args => {
      calls.push(args)
      if (args.includes('--help')) return { code: supported ? 0 : 1, stdout: supported ? '  --run <run-id>\n' : '' }
      return { code: 0, stdout: '{"ok":true,"result":{}}' }
    })
    await cancelOverdueRuns(cli, 'one', runs, now)
    assert.deepEqual(calls, [
      ['automations', 'cancel-run', '--help'],
      ...(supported ? [['automations', 'cancel-run', 'one', '--run', 'old', '--json']] : []),
    ])
  }
})

test('failed Orca runs appear in health without a plugin notification', async () => {
  const { createArgs, jobSpec } = await import('../lib/jobs.mjs')
  const w = fakeWorld()
  const now = Date.parse('2026-12-04T10:00:00Z')
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  const spec = jobSpec('dream', { ...w, settings: {}, nodePath: process.execPath })
  const args = createArgs(BOT_ID, spec)
  assert.equal(args[args.indexOf('--results-to') + 1], 'none')
  const cli = fakeOrca({ automations: [{ id: 'dream', name: spec.name, bot: { botId: BOT_ID }, enabled: true }] })
  cli.automationRuns = async () => [{ id: 'failed', status: 'failed', startedAt: now, error: 'Example failure' }]
  recordPrecheck(w.home, 'dream', null, { started: now, status: 'awaiting_report' }, w.env)
  const { host, requests } = fakeHost({ bots: w.bot })
  const methods = []
  const call = host.host.call
  host.host.call = (...args) => { methods.push(args[0]); return call(...args) }
  activate(host, { cli, env: w.env, autoApply: false })
  try {
    for (let i = 0; i < 2; i++) {
      const overview = await requests['mind.overview']({})
      assert.equal(overview.bots[0].jobs.find(job => job.id === 'dream').health.status, 'failed_run')
    }
    assert.ok(methods.every(method => ['settings.get', 'statusBar.update'].includes(method)))
  } finally { deactivate() }
})

test('the worker watchdog scans only selected enrolled bots’ plugin automations', async t => {
  const w = fakeWorld()
  const now = Date.parse('2026-12-04T10:00:00Z')
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  const cli = fakeOrca({ automations: [
    { id: 'plugin', name: 'orca-goals: dream', bot: { botId: BOT_ID } },
    { id: 'unrelated', name: 'Another automation', bot: { botId: BOT_ID } },
    { id: 'other-bot', name: 'orca-goals: dream', bot: { botId: 'example-other-bot' } },
  ] })
  cli.supportsFlag = async (_command, flag) => flag === 'run'
  const history = []
  cli.automationRuns = async id => {
    history.push(id)
    return [{ id: 'stuck', status: 'dispatched', startedAt: now - 3600001 }]
  }
  const collision = join(w.env.ORCA_GOALS_BOTS_ROOT, 'missing-bot')
  mkdirSync(collision)
  writeFileSync(join(collision, 'bot.json'), '{"id":"example-other-bot","name":"A different bot"}')
  const { host } = fakeHost({ bots: `Missing bot,${w.bot}` })
  const logs = []
  host.log = line => logs.push(line)
  t.mock.timers.enable({ apis: ['setInterval'] })
  activate(host, { cli, env: w.env, now: () => now, autoApply: false })
  try {
    t.mock.timers.tick(15 * 60 * 1000)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(history, ['plugin'])
    assert.ok(logs.some(line => line.includes('run watchdog: no bot home')))
    assert.deepEqual(cli.calls.find(args => args[1] === 'cancel-run'), ['automations', 'cancel-run', 'plugin', '--run', 'stuck'])
  } finally { deactivate() }
})

test('the run watchdog cancels nothing when settings cannot be read', async t => {
  const w = fakeWorld()
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.4.1')
  const cli = fakeOrca({ automations: [{ id: 'plugin', name: 'orca-goals: dream', bot: { botId: BOT_ID } }] })
  cli.supportsFlag = async () => true
  const now = Date.parse('2026-12-04T10:00:00Z')
  let reads = 0
  cli.automationRuns = async () => {
    reads++
    return [{ id: 'stuck', status: 'dispatched', startedAt: now - 3600001 }]
  }
  // A non-strict read would fall back to every enrolled bot.
  const { host } = fakeHost({ bots: null })
  const logs = []
  host.log = line => logs.push(line)
  t.mock.timers.enable({ apis: ['setInterval'] })
  activate(host, { cli, env: w.env, autoApply: false, now: () => now })
  try {
    t.mock.timers.tick(15 * 60 * 1000)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(logs.some(line => line.startsWith('run watchdog:')))
    assert.equal(reads, 0)
    assert.ok(!cli.calls.some(args => args[1] === 'cancel-run'))
  } finally { deactivate() }
})

test('a failed CLI help probe is retried and a successful probe is shared', async () => {
  let calls = 0
  const cli = createOrca(async () => ++calls === 1
    ? { code: 1, stdout: '' } : { code: 0, stdout: '  --recommended <n>\n' })
  const probe = () => cli.supportsFlag(['bot', 'item', 'set'], 'recommended')
  assert.deepEqual(await Promise.all([probe(), probe()]), [false, false])
  assert.deepEqual(await Promise.all([probe(), probe()]), [true, true])
  assert.equal(await probe(), true)
  assert.equal(calls, 2)
})
