import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { enrollmentSettings, previewStep, savedSettingsPath } from '../lib/enroll-settings.mjs'
import { apply, plan, reconcileLaunches } from '../lib/enroll.mjs'
import { jobHealth } from '../lib/health.mjs'
import { rejectedAgentModel } from '../lib/model-health.mjs'
import { resolveNode } from '../lib/platform.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { launchFor } from '../lib/jobs.mjs'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost, fakeOrca, fakeWorld, fakeSession, withApproval } from './helpers.mjs'
const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
async function enrolled(agent = 'claude', settings = {}) {
  const w = fakeWorld(), orca = fakeOrca({ tools: { agent, own: [] } })
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', name: w.bot, agent }))
  await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath, settings }), { orca, pluginRoot, env: w.env })
  return { ...w, orca }
}

test('enrollment loads owner settings and reports only explicit overrides without writing them (3)', () => {
  const w = fakeWorld(), file = join(w.root, 'settings.json')
  const saved = { model: 'owner-model', agentModels: 'copilot=custom-model:high', dreamTime: '06:00', skillReviewDaily: false }
  writeFileSync(file, JSON.stringify(saved))
  assert.deepEqual(enrollmentSettings(file), { settings: saved, diff: {} })
  const result = enrollmentSettings(file, { effort: 'low', model: '' })
  assert.equal(result.settings.agentModels, saved.agentModels)
  assert.deepEqual(result.diff.model, { before: 'owner-model', after: '' })
  assert.deepEqual(JSON.parse(readFileSync(file)), saved)
  assert.throws(() => enrollmentSettings(join(w.root, 'missing')), error => error.message.includes(join(w.root, 'missing')) && error.message.includes('host using only defaults'))
  writeFileSync(file, '{bad'); assert.throws(() => enrollmentSettings(file), /Cannot read saved/)
  assert.throws(() => enrollmentSettings(file, {}, { allowMissing: true }), /Cannot read saved/, 'malformed defaults never become an empty settings object')
  const absent = enrollmentSettings(join(w.root, 'absent'), {}, { allowMissing: true })
  assert.deepEqual(absent.settings, {})
  assert.ok(absent.warning.includes(join(w.root, 'absent')))
  assert.equal(savedSettingsPath({ env: { ORCA_USER_DATA_PATH: '/profile' }, platform: 'darwin' }), '/profile/plugins-data/omarshahine.goals/settings.json')
  assert.equal(savedSettingsPath({ env: { ORCA_USER_DATA_PATH: 'C:\\Data\\orca' }, platform: 'win32' }), 'C:\\Data\\orca\\plugins-data\\omarshahine.goals\\settings.json')
})

test('enrollment help exits cleanly and preview names jobs and record values (14)', () => {
  const result = spawnSync(process.execPath, [join(pluginRoot, 'scripts/enroll.mjs'), '--help'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /--settings/)
  assert.match(previewStep({ kind: 'job-template', job: 'dream' }), /dream/)
  assert.match(previewStep({ kind: 'record-delivery-policy', limit: 1 }), /"limit":1/)
  assert.match(previewStep({ kind: 'record-launch-requests', requests: { dream: { model: 'custom' } } }), /custom/)
})

test('dispatch failures persist health and show provider errors without precheck evidence (5)', async () => {
  const w = await enrolled('copilot', { agentModels: 'copilot=custom-model' })
  const error = 'Invalid modelId custom-model: not one of this session models'
  updateState(w.home, s => ({ ...s, health: { 'memory-upkeep': { id: 'attempt', started: 2010, status: 'awaiting_report' } } }), w.env)
  assert.equal(jobHealth(w.home, 'memory-upkeep', { status: 'dispatch_failed', startedAt: 2000, error, precheckResult: { stdout: JSON.stringify({ precheck: { id: 'attempt' } }) } }, w.env).status, 'failed_run')
  w.orca.automationRuns = async () => [{ status: 'dispatch_failed', createdAt: 2000, error }]
  const { host, requests } = fakeHost({ bots: w.bot, agentModels: 'copilot=custom-model' })
  activate(host, { cli: w.orca, env: w.env, autoApply: false })
  const view = await requests['mind.overview']({})
  for (const job of view.bots[0].jobs.filter(j => j.ours)) {
    assert.equal(job.health.status, 'failed_run')
    assert.equal(job.health.reason, error)
    assert.equal(readState(w.home, w.env).health[job.key].reason, error)
  }
  updateState(w.home, s => ({ ...s, health: { ...s.health, dream: { status: 'ok', started: 3000, finished: 4000 } } }), w.env)
  assert.equal(jobHealth(w.home, 'dream', { status: 'dispatch_failed', createdAt: 2000, error }, w.env).status, 'ok')
})

test('an earlier recorded request is applied to every job still on its recorded launch (6)', async () => {
  const w = await enrolled('copilot')
  const settings = { agentModels: 'copilot=custom-model:high' }
  const baseline = w.orca.state.automations[0]
  w.orca.state.automations.push({ ...structuredClone(baseline), id: 'checkin', name: 'orca-goals: goal-checkin example' })
  // Older state may describe a launch that the listing never applied.
  updateState(w.home, s => ({ ...s, jobSettings: { ...s.jobSettings, dream: { agent: 'copilot', model: 'old-model', effort: 'medium' } } }), w.env)
  updateState(w.home, s => ({ ...s, jobLaunchRequests: Object.fromEntries(Object.keys(s.jobLaunchRequests).map(job => [job, { agent: 'copilot', ...launchFor('copilot', settings, job) }])) }), w.env)
  await reconcileLaunches({ ...w, settings })
  for (const a of w.orca.state.automations) assert.deepEqual([a.model, a.effort], ['custom-model', 'high'])
  w.orca.state.automations[0].model = 'owner-edit'
  await reconcileLaunches({ ...w, settings })
  await reconcileLaunches({ ...w, settings })
  assert.equal(w.orca.state.automations[0].model, 'owner-edit')
  // An explicit cleared launch remains cleared after its observation is recorded.
  w.orca.state.automations[1].model = null
  w.orca.state.automations[1].effort = null
  await reconcileLaunches({ ...w, settings })
  await reconcileLaunches({ ...w, settings })
  assert.equal(w.orca.state.automations[1].model, null)
})

test('one goal check-in owner pin does not suppress another pending check-in request', async () => {
  const w = await enrolled('copilot')
  const baseline = w.orca.state.automations[0]
  w.orca.state.automations.push(
    { ...structuredClone(baseline), id: 'check-owner', name: 'orca-goals: goal-checkin owner', model: 'owner-model', effort: 'low' },
    { ...structuredClone(baseline), id: 'check-pending', name: 'orca-goals: goal-checkin pending', model: null, effort: null, bot: { ...baseline.bot, agentSetup: { agent: 'copilot' } } },
  )
  const settings = { agentModels: 'copilot=custom-model:high' }
  updateState(w.home, s => ({ ...s, jobSettings: { ...s.jobSettings, 'goal-checkin': { agent: 'copilot', model: null, effort: null } }, jobLaunchRequests: { ...s.jobLaunchRequests, 'goal-checkin': { agent: 'copilot', ...launchFor('copilot', settings, 'goal-checkin') } } }), w.env)
  await reconcileLaunches({ ...w, settings })
  await reconcileLaunches({ ...w, settings })
  assert.equal(w.orca.state.automations.find(a => a.id === 'check-owner').model, 'owner-model')
  assert.equal(w.orca.state.automations.find(a => a.id === 'check-pending').model, 'custom-model')
})

test('plain legacy default migrates despite an already recorded modern request (7)', async () => {
  const w = await enrolled()
  const a = w.orca.state.automations.find(a => a.name === 'orca-goals: memory-upkeep')
  Object.assign(a, { model: 'sonnet', effort: 'medium' })
  updateState(w.home, s => ({ ...s, jobSettings: { ...s.jobSettings, 'memory-upkeep': { agent: 'claude', model: 'sonnet', effort: 'medium' } } }), w.env)
  await reconcileLaunches(w)
  assert.deepEqual([a.model, a.effort], ['claude-sonnet-5-5', 'medium'])
})

test('reconcile refreshes stale applied launch records from the live automation (16)', async () => {
  for (const activation of [false, true]) {
    const w = await enrolled()
    updateState(w.home, s => ({ ...s, jobSettings: { ...s.jobSettings, dream: { ...s.jobSettings.dream, model: 'sonnet', effort: 'medium' } } }), w.env)
    if (activation) await reconcileLaunches(w)
    else await apply(await plan({ ...w, pluginRoot, nodePath: process.execPath }), { orca: w.orca, pluginRoot, env: w.env })
    assert.equal(readState(w.home, w.env).jobSettings.dream.model, 'claude-opus-5-5')
    assert.equal(readState(w.home, w.env).jobSettings.dream.effort, 'high')
  }
})

test('Windows prefers a stable native shim over the versioned running executable (I5)', () => {
  const env = { LOCALAPPDATA: 'C:\\Data' }
  const shim = 'C:\\Data\\Microsoft\\WinGet\\Links\\node.exe'
  const versioned = 'C:\\packages\\node-v26\\node.exe'
  assert.equal(resolveNode({ platform: 'win32', env, execPath: versioned, exists: p => [shim, versioned].includes(p), executable: () => true }), shim)
  assert.equal(resolveNode({ platform: 'win32', env, explicit: versioned, exists: () => true, executable: () => true }), versioned)
})

test('activation and reconcile each log one summary and warn that agent model IDs need provider validation (I4, 5)', async () => {
  const w = await enrolled()
  const logs = [], { host, handlers, requests } = fakeHost({ bots: w.bot })
  host.log = line => logs.push(line)
  activate(host, { cli: w.orca, env: w.env, autoApply: false })
  await requests['mind.overview']({})
  assert.equal(logs.filter(line => line.startsWith('activation:')).length, 1)
  assert.match(logs.find(line => line.startsWith('activation:')), /agentModels.*available models/)
  await handlers.reconcile()
  assert.equal(logs.filter(line => line.startsWith('reconcile:')).length, 1)
})


test('round 1: check-ins preserve owner pins and clears and apply pending requests in either order', async () => {
  for (const reversed of [false, true]) for (const scenario of ['cleared', 'pending']) {
    const w = await enrolled('copilot')
    const desired = { agent: 'copilot', model: 'requested-model', effort: 'high' }
    const old = scenario === 'pending' ? { agent: 'copilot', model: 'previous-model', effort: 'medium' } : desired
    const baseline = w.orca.state.automations[0]
    const checks = [
      { ...structuredClone(baseline), id: 'owner-check', name: 'orca-goals: goal-checkin owner', model: 'owner-pin', effort: 'low' },
      { ...structuredClone(baseline), id: 'other-check', name: 'orca-goals: goal-checkin other', model: scenario === 'pending' ? old.model : null, effort: scenario === 'pending' ? old.effort : null },
    ].map(a => ({ ...a, bot: { ...a.bot, agentSetup: { agent: 'copilot' } } }))
    w.orca.state.automations.push(...(reversed ? checks.reverse() : checks))
    updateState(w.home, s => ({ ...s, jobSettings: { ...s.jobSettings, 'goal-checkin': old }, jobLaunchRequests: { ...s.jobLaunchRequests, 'goal-checkin': desired } }), w.env)
    const settings = { agentModels: 'copilot=requested-model:high' }
    await reconcileLaunches({ ...w, settings })
    const records = readState(w.home, w.env).jobSettings
    assert.equal(records['goal-checkin owner'].model, 'owner-pin')
    assert.equal(w.orca.state.automations.find(a => a.id === 'owner-check').model, 'owner-pin')
    const expected = scenario === 'pending' ? desired.model : null
    assert.equal(w.orca.state.automations.find(a => a.id === 'other-check').model, expected)
    assert.equal(records['goal-checkin other'].model, expected)
    const edits = w.orca.calls.length
    await reconcileLaunches({ ...w, settings })
    assert.deepEqual(readState(w.home, w.env).jobSettings, records)
    assert.equal(w.orca.calls.length, edits, 'a second activation neither resets owner edits nor changes sibling records')
  }
})

test('round 1: a rejected agent model is held with first-error health and preview warnings', async () => {
  const w = await enrolled('copilot')
  const failing = w.orca.state.automations[0]
  failing.model = 'rejected-model'
  const error = "Invalid modelId 'rejected-model': not one of this session models"
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: 5000, error }] : []
  const settings = { agentModels: 'copilot=rejected-model:high' }
  const before = readState(w.home, w.env)
  const preview = await plan({ ...w, pluginRoot, nodePath: process.execPath, settings })
  assert.deepEqual(readState(w.home, w.env), before, 'preview stays read-only')
  assert.match(preview.steps.find(step => step.kind === 'model-warning').note, /rejected-model.*already failed dispatch/)
  assert.ok(preview.steps.filter(step => step.args).every(step => !step.args.includes('rejected-model')))
  const unpinned = w.orca.state.automations.filter(a => a.id !== failing.id).map(a => a.id)
  await apply(preview, { orca: w.orca, pluginRoot, env: w.env })
  assert.match(readState(w.home, w.env).jobModelWarning, /Invalid modelId/)
  await assert.rejects(reconcileLaunches({ ...w, settings }), /Launch updates are held/)
  assert.equal(readState(w.home, w.env).health.dream.status, 'failed_run')
  assert.equal(readState(w.home, w.env).health.dream.reason, error)
  assert.ok(w.orca.state.automations.filter(a => unpinned.includes(a.id)).every(a => a.model == null))
  await reconcileLaunches({ ...w, settings: { agentModels: 'copilot=accepted-model:high' } })
  assert.ok(w.orca.state.automations.every(a => a.model === 'accepted-model'))
})

test('round 1: persisted model rejection still warns when history is unavailable', async () => {
  const w = await enrolled('copilot')
  updateState(w.home, s => ({ ...s, health: { dream: { status: 'failed_run', dispatchFailed: true, reason: 'Invalid modelId rejected-model', started: 5000 } } }), w.env)
  const preview = await plan({ ...w, pluginRoot, nodePath: process.execPath, settings: { agentModels: 'copilot=rejected-model' } })
  assert.match(preview.steps.find(step => step.kind === 'model-warning').note, /Invalid modelId/)
  await assert.rejects(reconcileLaunches({ ...w, settings: { agentModels: 'copilot=rejected-model' } }), /already failed dispatch/)
})


test('round 1: goal scheduling immediately records a direct owner launch edit for that goal', async () => {
  const w = await enrolled()
  const chat = fakeSession(w)
  const tools = Object.fromEntries(allTools({ ...w, env: chat.env, clock: () => new Date('2026-11-30T10:00:00') }).map(tool => [tool.name, tool.handler]))
  tools.goal_search({ query: 'example' })
  await withApproval(() => tools.goal_create({ title: 'Example goal', kind: 'learning', outcome: 'Learn a topic', item: 7 }), w.orca, 7)
  const schedule = () => tools.goal_checkin_schedule({ slug: 'example-goal', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' })
  await withApproval(schedule, w.orca, 7)
  const automation = w.orca.state.automations.find(a => a.name === 'orca-goals: goal-checkin example-goal')
  automation.model = 'owner-pin'
  await withApproval(schedule, w.orca, 7)
  assert.equal(readState(w.home, w.env).jobSettings['goal-checkin example-goal'].model, 'owner-pin')
  assert.equal(readState(w.home, w.env).jobSettings['goal-checkin example-goal'].ownerOverride, true)
})


test('round 2: rescheduling during a model hold updates the rule and preserves the live launch', async () => {
  const w = await enrolled()
  const chat = fakeSession(w)
  const tools = Object.fromEntries(allTools({ ...w, env: chat.env, clock: () => new Date('2026-11-30T10:00:00') }).map(tool => [tool.name, tool.handler]))
  tools.goal_search({ query: 'example' })
  await withApproval(() => tools.goal_create({ title: 'Example goal', kind: 'learning', outcome: 'Learn a topic', item: 7 }), w.orca, 7)
  await withApproval(() => tools.goal_checkin_schedule({ slug: 'example-goal', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }), w.orca, 7)
  const checkin = w.orca.state.automations.find(a => a.name === 'orca-goals: goal-checkin example-goal')
  const launch = { model: checkin.model, effort: checkin.effort }
  updateState(w.home, s => ({ ...s, upkeepSettings: { ...s.upkeepSettings, agentModels: 'claude=rejected-model:high' }, health: { dream: { started: 5000, status: 'failed_run', dispatchFailed: true, reason: 'Invalid modelId rejected-model' } } }), w.env)
  const result = await withApproval(() => tools.goal_checkin_schedule({ slug: 'example-goal', schedule: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=0' }), w.orca, 7)
  assert.equal(result.error, undefined)
  assert.equal(checkin.rrule, 'FREQ=DAILY;BYHOUR=10;BYMINUTE=0')
  assert.equal(readState(w.home, w.env).goals['example-goal'].checkin, checkin.rrule)
  assert.deepEqual({ model: checkin.model, effort: checkin.effort }, launch)
  w.orca.state.automations = w.orca.state.automations.filter(a => a.id !== checkin.id)
  const missing = await withApproval(() => tools.goal_checkin_schedule({ slug: 'example-goal', schedule: 'FREQ=DAILY;BYHOUR=11;BYMINUTE=0' }), w.orca, 7)
  assert.match(missing.error, /Launch updates are held/)
  assert.ok(!w.orca.state.automations.some(a => a.name === checkin.name), 'the hold still prevents creating a job with a rejected launch')
})

test('round 2: a temporary model hold does not create a permanent owner override', async () => {
  const w = await enrolled('copilot')
  const settings = { agentModels: 'copilot=rejected-model:high' }
  const failing = w.orca.state.automations[0]
  failing.model = 'rejected-model'
  let status = 'dispatch_failed'
  w.orca.automationRuns = async id => id === failing.id ? [{ status, startedAt: 5000, error: 'Invalid modelId rejected-model' }] : []
  updateState(w.home, s => ({ ...s, jobSettings: { ...s.jobSettings, study: { agent: 'copilot', model: 'old-model', effort: 'medium' } } }), w.env)
  const preview = await plan({ ...w, pluginRoot, nodePath: process.execPath, settings })
  await apply(preview, { orca: w.orca, pluginRoot, env: w.env })
  assert.notEqual(readState(w.home, w.env).jobSettings.study.ownerOverride, true)
  status = 'completed'
  await reconcileLaunches({ ...w, settings })
  assert.ok(w.orca.state.automations.every(a => a.model === 'rejected-model' && a.effort === 'high'))
  assert.equal(readState(w.home, w.env).jobModelWarning, null)
})


test('round 3: a newer failed or timed-out dispatched run supersedes an older model rejection', async () => {
  const w = await enrolled('copilot')
  const automation = w.orca.state.automations[0]
  const settings = { agentModels: 'copilot=selected-model' }
  const rejection = { status: 'dispatch_failed', startedAt: 1000, error: 'Invalid modelId selected-model' }
  updateState(w.home, s => ({ ...s, health: { dream: { started: 1000, status: 'failed_run', dispatchFailed: true, reason: rejection.error } } }), w.env)
  for (const status of ['failed', 'timed_out']) {
    w.orca.automationRuns = async id => id === automation.id ? [{ status, startedAt: 2000, error: 'The job failed after dispatch' }, rejection] : []
    assert.equal(await rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: [automation], botId: automation.bot.botId }), null)
    await reconcileLaunches({ ...w, settings })
    assert.ok(w.orca.state.automations.every(a => a.model === 'selected-model'))
  }
})

test('round 3: plain enrollment uses defaults when profile settings are absent and names the missing path', { skip: process.platform === 'win32' ? 'POSIX synthetic CLI' : false }, () => {
  const w = fakeWorld()
  const fake = join(w.root, 'fake-orca')
  writeFileSync(fake, `#!${process.execPath}\nconst a=process.argv.slice(2); const result=a[0]==='automations'&&a[1]==='list'?{automations:[]}:a[0]==='bot'&&a[1]==='tools'?{own:[]}:{};process.stdout.write(JSON.stringify({ok:true,result}));\n`)
  chmodSync(fake, 0o755)
  const profile = join(w.root, 'empty-profile')
  const missing = savedSettingsPath({ env: { ORCA_USER_DATA_PATH: profile } })
  const result = spawnSync(process.execPath, [join(pluginRoot, 'scripts/enroll.mjs'), '--bot', w.bot, '--node', process.execPath], { env: { ...process.env, ...w.env, ORCA_USER_DATA_PATH: profile, ORCA_GOALS_ORCA_BIN: fake }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stderr.includes(missing))
  assert.match(result.stderr, /No saved plugin settings.*using defaults/)
  assert.match(result.stdout, /Settings diff.*nodePath/)
  assert.match(result.stdout, /create-automation/)
  const explicit = spawnSync(process.execPath, [join(pluginRoot, 'scripts/enroll.mjs'), '--settings', missing, '--bot', w.bot], { env: { ...process.env, ...w.env }, encoding: 'utf8' })
  assert.equal(explicit.status, 1, 'a misspelled explicit settings path still fails closed')
})


test('merged health: an older bound dispatch failure closes only its own run facts', () => {
  const w = fakeWorld()
  const newer = { id: 'new-precheck', started: 5000, status: 'awaiting_report' }
  updateState(w.home, s => ({ ...s, health: { dream: newer }, healthRuns: { 'old-precheck': { id: 'old-precheck', key: 'dream', automationRun: 'old-run', started: 2000, status: 'awaiting_report', inputs: { coverageBatch: 'old-batch' } } } }), w.env)
  const run = { id: 'old-run', status: 'dispatch_failed', startedAt: 1000, error: 'Invalid modelId selected-model' }
  assert.equal(jobHealth(w.home, 'dream', run, w.env).status, 'failed_run')
  const state = readState(w.home, w.env)
  assert.deepEqual(state.health.dream, newer)
  assert.equal(state.healthRuns['old-precheck'].status, 'failed_run')
  assert.equal(state.healthRuns['old-precheck'].automationRun, 'old-run')
  assert.deepEqual(state.healthRuns['old-precheck'].inputs, { coverageBatch: 'old-batch' })
})


for (const [tool, job, key] of [['memory_control', 'memory-upkeep', 'memoryUpkeep'], ['relationship_control', 'relationships', 'relationshipUpkeep']]) {
  test(`round 4: ${tool} cannot create upkeep with a rejected model`, async () => {
    const w = await enrolled()
    w.orca.state.automations = w.orca.state.automations.filter(a => a.name !== `orca-goals: ${job}`)
    updateState(w.home, s => ({ ...s, upkeepSettings: { ...s.upkeepSettings, agentModels: 'claude=rejected-model:high' }, [key]: { ...s[key], enabled: false, ownerEnabled: false }, health: { dream: { started: 5000, status: 'failed_run', dispatchFailed: true, reason: 'Invalid modelId rejected-model' } } }), w.env)
    const chat = fakeSession(w)
    const tools = Object.fromEntries(allTools({ ...w, env: chat.env, clock: () => new Date('2026-11-30T10:00:00') }).map(t => [t.name, t.handler]))
    await assert.rejects(withApproval(() => tools[tool]({ operation: 'enable', item: 7 }), w.orca, 7), /Launch updates are held/)
    assert.ok(!w.orca.state.automations.some(a => a.name === `orca-goals: ${job}`))
    assert.equal(readState(w.home, w.env)[key].ownerEnabled, true)
    assert.equal(readState(w.home, w.env)[key].creating, true, 'the approved enable intent remains pending rather than looking owner-deleted')
    updateState(w.home, s => ({ ...s, upkeepSettings: { ...s.upkeepSettings, agentModels: 'claude=accepted-model:high' } }), w.env)
    assert.equal((await tools[tool]({ operation: 'enable', item: 7 })).enabled, true)
    assert.equal(w.orca.state.automations.find(a => a.name === `orca-goals: ${job}`).model, 'accepted-model')
  })
}

test('headless enrollment rejects a malformed Dream forget bot list', () => {
  const w = fakeWorld()
  const file = join(w.root, 'settings.json')
  for (const value of [null, ['Testbot'], '"Testbot']) {
    writeFileSync(file, JSON.stringify({ dreamForgetBots: value }))
    assert.throws(() => enrollmentSettings(file), /Dream forget commands setting: bad bot list/)
  }
})

test('headless enrollment validates the saved managed-bot selector before filtering settings', () => {
  const w = fakeWorld()
  const file = join(w.root, 'settings.json')
  for (const value of [null, ['Testbot'], '"Testbot']) {
    writeFileSync(file, JSON.stringify({ bots: value }))
    assert.throws(() => enrollmentSettings(file), /Bots setting: bad bot list/)
  }
  writeFileSync(file, JSON.stringify({ bots: '@enrolled' }))
  assert.deepEqual(enrollmentSettings(file).settings, {})
})
