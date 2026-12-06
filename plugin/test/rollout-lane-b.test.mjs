import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { enrollmentSettings, previewStep, savedSettingsPath } from '../lib/enroll-settings.mjs'
import { apply, plan, reconcileLaunches } from '../lib/enroll.mjs'
import { jobHealth } from '../lib/health.mjs'
import { resolveNode } from '../lib/platform.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { launchFor } from '../lib/jobs.mjs'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost, fakeOrca, fakeWorld } from './helpers.mjs'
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
  assert.throws(() => enrollmentSettings(join(w.root, 'missing')), /Cannot read saved/)
  writeFileSync(file, '{bad'); assert.throws(() => enrollmentSettings(file), /Cannot read saved/)
  assert.equal(savedSettingsPath({ env: { ORCA_USER_DATA_PATH: '/profile' }, platform: 'darwin' }), '/profile/plugins-data/omarshahine.goals/settings.json')
  assert.equal(savedSettingsPath({ env: { APPDATA: 'C:\\Data' }, platform: 'win32' }), 'C:\\Data\\orca\\plugins-data\\omarshahine.goals\\settings.json')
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
  activate(host, { cli: w.orca, env: w.env }); deactivate()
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
  activate(host, { cli: w.orca, env: w.env }); deactivate()
  await requests['mind.overview']({})
  assert.equal(logs.filter(line => line.startsWith('activation:')).length, 1)
  assert.match(logs.find(line => line.startsWith('activation:')), /agentModels.*available models/)
  await handlers.reconcile()
  assert.equal(logs.filter(line => line.startsWith('reconcile:')).length, 1)
})
