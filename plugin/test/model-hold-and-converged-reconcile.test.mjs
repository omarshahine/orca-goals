// v1.2.0 re-run, lane A: stale model holds (N1), the unmigrated plain sonnet
// on upkeep jobs (7), converged reconcile previews (N6) and the Windows node
// path (I5). All data is synthetic.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, plan, reconcileLaunches, reconcileMemoryUpkeep } from '../lib/enroll.mjs'
import { previewStep } from '../lib/enroll-settings.mjs'
import { namesModel, rejectedAgentModel, seedLaunchSince } from '../lib/model-health.mjs'
import { recordLaunch } from '../lib/jobs.mjs'
import { resolveNode } from '../lib/platform.mjs'
import { readState, updateState } from '../lib/state.mjs'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost, fakeOrca, fakeWorld } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))

async function enrolled(agent = 'claude', settings = {}) {
  const w = fakeWorld(), orca = fakeOrca({ tools: { agent, own: [] } })
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', name: w.bot, agent }))
  await apply(await plan({ ...w, orca, pluginRoot, nodePath: process.execPath, settings }), { orca, pluginRoot, env: w.env })
  return { ...w, orca }
}
const byName = (w, job) => w.orca.state.automations.find(a => a.name === `orca-goals: ${job}`)

// --- N1 -------------------------------------------------------------------

test('a rejection of a different model ID never holds the corrected value (N1)', async () => {
  const settings = { agentModels: 'copilot=selected-5.5' }
  const w = await enrolled('copilot', settings)
  const failing = byName(w, 'ideas')
  // The old typo failed dispatch; its error names a longer ID that merely
  // starts with the selected one.
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: 1000, error: "Invalid modelId 'selected-5.5S': not one of this session's models" }] : []
  assert.equal(await rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId: failing.bot.botId }), null)
  const preview = await plan({ ...w, pluginRoot, nodePath: process.execPath, settings })
  assert.ok(!preview.steps.some(step => step.kind === 'model-warning'))
  await reconcileLaunches({ ...w, settings })
  assert.equal(readState(w.home, w.env).jobModelWarning, null)
})

test('model rejection matching uses whole IDs, keeping sentence punctuation as a boundary (N1, #91)', () => {
  assert.equal(namesModel('unknown model gpt-5.1', 'gpt-5'), false)
  assert.equal(namesModel('unknown model gpt-5:latest', 'gpt-5'), false)
  assert.equal(namesModel('unknown model x-gpt-5', 'gpt-5'), false)
  assert.equal(namesModel("Invalid modelId 'gpt-5': not available", 'gpt-5'), true)
  assert.equal(namesModel('unknown model gpt-5.', 'gpt-5'), true)
  assert.equal(namesModel('unknown model gpt-5: try another', 'gpt-5'), true)
  // A label or provider prefix right before the ID still names it (round 1).
  assert.equal(namesModel('Unknown model:gpt-5', 'gpt-5'), true)
  assert.equal(namesModel('model openai/gpt-5 is not available', 'gpt-5'), true)
  assert.equal(namesModel('model openai/gpt-5.1 is not available', 'gpt-5'), false)
})

test('a later successful dispatch with the selected model clears an older rejection (N1)', async () => {
  const settings = { agentModels: 'copilot=selected-model' }
  const w = await enrolled('copilot', settings)
  const t = Date.now() + 10_000
  const failing = byName(w, 'ideas'), working = byName(w, 'dream')
  const botId = failing.bot.botId
  const rejection = { status: 'dispatch_failed', startedAt: t + 1000, error: 'Invalid modelId selected-model' }
  let success = { status: 'completed', startedAt: t + 2000 }
  w.orca.automationRuns = async id => id === failing.id ? [rejection] : id === working.id ? [success] : []
  const check = () => rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId })
  assert.equal(working.model, 'selected-model')
  assert.equal(await check(), null, 'a newer success on another job proves the model is accepted')
  success = { status: 'completed', startedAt: t + 500 }
  assert.match(await check(), /Launch updates are held/, 'an older success proves nothing')
  // Persisted health without history follows the same rule.
  w.orca.automationRuns = async id => id === working.id ? [{ status: 'completed', startedAt: t + 2000 }] : []
  updateState(w.home, s => ({ ...s, health: { ...s.health, ideas: { status: 'failed_run', dispatchFailed: true, reason: rejection.error, started: t + 1000 } } }), w.env)
  assert.equal(await check(), null)
})

test('a success clears a hold only for the model that run used, not the job\'s current model (round 1)', async () => {
  const settings = { agentModels: 'copilot=selected-model' }
  const w = await enrolled('copilot')
  const t = Date.now() + 10_000
  const failing = byName(w, 'ideas'), working = byName(w, 'dream')
  assert.notEqual(working.model, 'selected-model')
  // The job succeeded on its old model, then the owner switched it in Orca
  // without a run; the old success says nothing about the new model.
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: t + 1000, error: 'Invalid modelId selected-model' }] : id === working.id ? [{ status: 'completed', startedAt: t + 2000 }] : []
  working.model = 'selected-model'
  assert.match(await rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId: failing.bot.botId }), /Launch updates are held/)
})

test('any later success of the model clears the hold, and a newer timeout does not bring it back (round 1)', async () => {
  const settings = { agentModels: 'copilot=selected-model' }
  const w = await enrolled('copilot', settings)
  const t = Date.now() + 10_000
  const failing = byName(w, 'ideas'), working = byName(w, 'dream')
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: t + 1000, error: 'Invalid modelId selected-model' }]
    : id === working.id ? [{ status: 'timed_out', startedAt: t + 3000 }, { status: 'completed', startedAt: t + 2000 }] : []
  assert.equal(await rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId: failing.bot.botId }), null)
})

test('equal or missing run times never clear a hold (round 1)', async () => {
  const settings = { agentModels: 'copilot=selected-model' }
  const w = await enrolled('copilot', settings)
  const t = Date.now() + 10_000
  const failing = byName(w, 'ideas'), working = byName(w, 'dream')
  const check = () => rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId: failing.bot.botId })
  const error = 'Invalid modelId selected-model'
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: t, error }] : id === working.id ? [{ status: 'completed', startedAt: t }] : []
  assert.match(await check(), /held/, 'a success at the same moment is not later')
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', error }] : id === working.id ? [{ status: 'completed', startedAt: t }] : []
  assert.match(await check(), /held/, 'a rejection with no time cannot be shown older')
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', error }] : id === working.id ? [{ status: 'completed' }] : []
  assert.match(await check(), /held/, 'two missing times are not an ordering')
})

test('run history is read a few automations at a time (round 1)', async () => {
  const settings = { agentModels: 'copilot=selected-model' }
  const w = await enrolled('copilot', settings)
  const ours = w.orca.state.automations.filter(a => a.name.startsWith('orca-goals: '))
  assert.ok(ours.length > 3)
  let inFlight = 0, peak = 0, reads = 0
  w.orca.automationRuns = async () => { inFlight++; reads++; peak = Math.max(peak, inFlight); await new Promise(r => setTimeout(r, 5)); inFlight--; return [] }
  await rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId: ours[0].bot.botId })
  assert.equal(reads, ours.length)
  assert.ok(peak <= 3, `peak ${peak}`)
})

test('with a matching record, only a success after launchSince clears the hold (round 2)', async () => {
  const settings = { agentModels: 'copilot=selected-model' }
  const w = await enrolled('copilot', settings)
  const t = Date.now() + 10_000
  const failing = byName(w, 'ideas'), working = byName(w, 'dream')
  updateState(w.home, s => ({ ...s, launchSince: { ...s.launchSince, dream: { agent: 'copilot', model: 'selected-model', at: t + 3000 } } }), w.env)
  let success = { status: 'completed', startedAt: t + 2000 }
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: t + 1000, error: 'Invalid modelId selected-model' }] : id === working.id ? [success] : []
  const check = () => rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId: failing.bot.botId })
  assert.equal(working.model, 'selected-model')
  assert.match(await check(), /held/, 'a success before the model was recorded proves nothing')
  success = { status: 'completed', startedAt: t + 4000 }
  assert.equal(await check(), null)
  // A stamp for a different model, or Orca now listing another model, proves nothing.
  updateState(w.home, s => ({ ...s, launchSince: { ...s.launchSince, dream: { agent: 'copilot', model: 'old-model', at: t } } }), w.env)
  assert.match(await check(), /held/)
  updateState(w.home, s => ({ ...s, launchSince: { ...s.launchSince, dream: { agent: 'copilot', model: 'selected-model', at: t } } }), w.env)
  working.model = 'owner-model'
  assert.match(await check(), /held/)
})

test('recording the same launch again keeps its launchSince time (round 2)', () => {
  const record = { agent: 'copilot', model: 'selected-model', effort: 'high' }
  const first = recordLaunch({}, 'dream', record, 1000)
  assert.equal(recordLaunch(first, 'dream', { ...record }, 5000).launchSince.dream.at, 1000)
  assert.equal(recordLaunch(first, 'dream', { ...record, model: 'other-model' }, 5000).launchSince.dream.at, 5000)
})

test('an upgraded install seeds launchSince for converged and held jobs without touching them (round 2)', async () => {
  const settings = { agentModels: 'copilot=selected-model' }
  const w = await enrolled('copilot', settings)
  const failing = byName(w, 'ideas'), working = byName(w, 'dream')
  // An older plugin recorded launches but no launchSince.
  updateState(w.home, s => { const { launchSince, ...rest } = s; return rest }, w.env)
  const jobsBefore = JSON.stringify(w.orca.state.automations), settingsBefore = readState(w.home, w.env).jobSettings
  // Converged: reconcile changes nothing, yet stamps the jobs.
  w.orca.automationRuns = async () => []
  const before = Date.now()
  await reconcileLaunches({ ...w, settings })
  const seeded = readState(w.home, w.env).launchSince
  assert.equal(seeded.dream.model, 'selected-model')
  assert.ok(seeded.dream.at >= before)
  // Held: the stamp is still written while the hold stops every launch change.
  updateState(w.home, s => { const { launchSince, ...rest } = s; return rest }, w.env)
  const t = Date.now()
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: t - 5000, error: 'Invalid modelId selected-model' }] : id === working.id ? [{ status: 'completed', startedAt: t - 1000 }] : []
  await assert.rejects(reconcileLaunches({ ...w, settings }), /held/)
  const stamp = readState(w.home, w.env).launchSince.dream.at
  assert.ok(stamp >= t)
  assert.equal(JSON.stringify(w.orca.state.automations), jobsBefore, 'no job is edited')
  assert.deepEqual(readState(w.home, w.env).jobSettings, settingsBefore, 'no recorded setting changes')
  const check = () => rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId: failing.bot.botId })
  assert.match(await check(), /held/, 'a success from before the stamp does not count')
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: t - 5000, error: 'Invalid modelId selected-model' }] : id === working.id ? [{ status: 'completed', startedAt: stamp + 1000 }] : []
  assert.equal(await check(), null, 'a later success now clears the hold')
  // A job switched in Orca alone is not stamped.
  updateState(w.home, s => { const { launchSince, ...rest } = s; return rest }, w.env)
  working.model = 'owner-model'
  await assert.rejects(reconcileLaunches({ ...w, settings }), /held/)
  assert.equal(readState(w.home, w.env).launchSince?.dream, undefined)
})

test('the newest run decides even when history is listed oldest first (N1)', async () => {
  const settings = { agentModels: 'copilot=selected-model' }
  const w = await enrolled('copilot', settings)
  const automation = byName(w, 'ideas')
  w.orca.automationRuns = async id => id === automation.id ? [{ status: 'dispatch_failed', startedAt: 1000, error: 'Invalid modelId selected-model' }, { status: 'completed', startedAt: 2000 }] : []
  assert.equal(await rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: [automation], botId: automation.bot.botId }), null)
})

test('activation logs a held model update as a warning, not an error (N1)', async () => {
  const settings = { agentModels: 'copilot=rejected-model' }
  const w = await enrolled('copilot')
  const failing = byName(w, 'dream')
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: 5000, error: 'Invalid modelId rejected-model' }] : []
  const logs = [], warnings = []
  const { host, requests } = fakeHost({ bots: w.bot, ...settings })
  host.log = line => logs.push(line)
  activate(host, { cli: w.orca, env: w.env, warn: line => warnings.push(line), autoApply: false })
  await requests['mind.overview']({})
  assert.ok(warnings.some(line => /Job model update held: .*rejected-model/.test(line)), warnings.join('\n'))
  assert.ok(!logs.some(line => line.includes('Job model update failed')))
  assert.match(logs.find(line => line.startsWith('activation:')), /bots refreshed=0.*errors=0, model holds=1/)
  assert.match(readState(w.home, w.env).jobModelWarning, /held/)
})

// --- 7 --------------------------------------------------------------------

test('a plain sonnet upkeep job created without a launch record is migrated (7)', async () => {
  for (const path of ['preview', 'activation']) {
    const w = await enrolled()
    const upkeep = byName(w, 'memory-upkeep')
    Object.assign(upkeep, { model: 'sonnet', effort: 'medium' })
    // Older plugins created upkeep jobs without a jobSettings entry; the
    // launch request was recorded later.
    updateState(w.home, s => { const jobSettings = { ...s.jobSettings }; delete jobSettings['memory-upkeep']; return { ...s, jobSettings } }, w.env)
    assert.equal(readState(w.home, w.env).jobLaunchRequests['memory-upkeep'].model, 'claude-sonnet-5-5')
    if (path === 'preview') {
      const preview = await plan({ ...w, pluginRoot, nodePath: process.execPath })
      const edit = preview.steps.find(step => step.kind === 'edit-automation' && step.id === upkeep.id)
      assert.ok(edit?.args.includes('claude-sonnet-5-5'), JSON.stringify(preview.steps))
      await apply(preview, { orca: w.orca, pluginRoot, env: w.env })
    } else await reconcileLaunches(w)
    assert.deepEqual([upkeep.model, upkeep.effort], ['claude-sonnet-5-5', 'medium'])
    const again = await plan({ ...w, pluginRoot, nodePath: process.execPath })
    assert.ok(!again.steps.some(step => step.kind === 'edit-automation'), 'converged after migration')
  }
})

test('owner pins on upkeep jobs with a launch record stay untouched (7)', async () => {
  const w = await enrolled()
  const upkeep = byName(w, 'memory-upkeep')
  Object.assign(upkeep, { model: 'sonnet', effort: 'medium' })
  const before = readState(w.home, w.env).jobSettings['memory-upkeep']
  assert.equal(before.model, 'claude-sonnet-5-5')
  await reconcileLaunches(w)
  assert.equal(upkeep.model, 'sonnet', 'a direct owner edit after a recorded launch is a pin')
})

test('upkeep jobs the worker creates record their launch (7)', async () => {
  const w = await enrolled()
  w.orca.state.automations = w.orca.state.automations.filter(a => a.name !== 'orca-goals: memory-upkeep')
  updateState(w.home, s => { const jobSettings = { ...s.jobSettings }; delete jobSettings['memory-upkeep']; return { ...s, jobSettings, memoryUpkeep: { ...s.memoryUpkeep, automationSeen: false, creating: false } } }, w.env)
  assert.equal(await reconcileMemoryUpkeep({ ...w, pluginRoot }), true)
  assert.deepEqual(readState(w.home, w.env).jobSettings['memory-upkeep'], { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' })
})

// --- N6 -------------------------------------------------------------------

test('a converged reconcile previews an empty plan, and real drift still shows (N6)', async () => {
  const w = await enrolled()
  const preview = () => plan({ ...w, pluginRoot, nodePath: process.execPath })
  assert.deepEqual((await preview()).steps, [])
  // Next-run times move after every run; they are not drift.
  const mirror = join(w.home, 'cron.d', readdirSync(join(w.home, 'cron.d'))[0])
  writeFileSync(mirror, readFileSync(mirror, 'utf8').replace(/^next_run: .*$/m, 'next_run: 2026-12-06T10:00:00.000Z'))
  assert.deepEqual((await preview()).steps, [])
  // A changed template, a stale mirror and a changed request are drift.
  writeFileSync(join(w.home, 'mind/jobs/dream.md'), 'edited\n')
  writeFileSync(mirror, 'stale\n')
  updateState(w.home, s => ({ ...s, jobLaunchRequests: { ...s.jobLaunchRequests, dream: { agent: 'claude', model: 'older', effort: 'high' } } }), w.env)
  const kinds = (await preview()).steps.map(step => step.kind)
  assert.deepEqual(kinds.filter(kind => ['job-template', 'record-launch-requests', 'mirrors'].includes(kind)).sort(), ['job-template', 'mirrors', 'record-launch-requests'])
  await apply(await preview(), { orca: w.orca, pluginRoot, env: w.env })
  assert.deepEqual((await preview()).steps, [])
  // Bug 7's drift is visible in the preview, not hidden as converged.
  Object.assign(byName(w, 'memory-upkeep'), { model: 'sonnet', effort: 'medium' })
  updateState(w.home, s => { const jobSettings = { ...s.jobSettings }; delete jobSettings['memory-upkeep']; return { ...s, jobSettings } }, w.env)
  assert.ok((await preview()).steps.some(step => step.kind === 'edit-automation'))
})

test('the preview mirrors step names the files it writes and removes', async () => {
  const w = await enrolled()
  const preview = () => plan({ ...w, pluginRoot, nodePath: process.execPath })
  assert.deepEqual((await preview()).steps, [])
  // An owner automation created after activation needs a new mirror, and a
  // mirror whose automation is gone is removed.
  w.orca.state.automations.push({ id: 'owner-night-check', name: 'night check', enabled: true, once: { by: '2026-12-07T06:00:00.000Z' }, bot: { botId: byName(w, 'dream').bot.botId } })
  writeFileSync(join(w.home, 'cron.d', 'gone-automation.yaml'), 'id: gone-automation\n')
  const step = (await preview()).steps.find(s => s.kind === 'mirrors')
  assert.deepEqual(step.write, ['cron.d/owner-night-check.yaml'])
  assert.deepEqual(step.remove, ['cron.d/gone-automation.yaml'])
  const line = previewStep(step)
  assert.match(line, /cron\.d\/owner-night-check\.yaml/)
  assert.match(line, /cron\.d\/gone-automation\.yaml/)
  await apply(await preview(), { orca: w.orca, pluginRoot, env: w.env })
  assert.deepEqual((await preview()).steps, [])
})

// --- I5 -------------------------------------------------------------------

test('Windows prefers a stable path that resolves to the same versioned node (I5)', () => {
  const versioned = 'C:\\Program Files\\WinGet\\Packages\\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\\node-v24.20.0-win-x64\\node.exe'
  const links = 'C:\\Program Files\\WinGet\\Links\\node.exe'
  const userVersioned = 'C:\\Users\\example\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.LTS_x\\node-v24.20.0-win-x64\\node.exe'
  const userLinks = 'C:\\Users\\example\\AppData\\Local\\Microsoft\\WinGet\\Links\\node.exe'
  const shimDir = 'C:\\Tools\\bin'
  const same = (target, ...aliases) => p => [target, ...aliases].includes(p) ? target : null
  const base = { platform: 'win32', executable: () => true, env: { SYSTEMDRIVE: 'C:' } }
  // Machine-scope WinGet keeps its Links folder next to Packages.
  assert.equal(resolveNode({ ...base, execPath: versioned, exists: p => [versioned, links].includes(p), realpath: same(versioned, links) }), links)
  // A user-scope package without LOCALAPPDATA in the environment.
  assert.equal(resolveNode({ ...base, execPath: userVersioned, exists: p => [userVersioned, userLinks].includes(p), realpath: same(userVersioned, userLinks) }), userLinks)
  // A PATH entry linking to the same executable.
  assert.equal(resolveNode({ ...base, env: { ...base.env, Path: `${versioned.slice(0, -'\\node.exe'.length)};${shimDir}` }, execPath: 'C:\\Orca\\Orca.exe', exists: p => [versioned, `${shimDir}\\node.exe`].includes(p) || p === 'C:\\Orca\\Orca.exe', realpath: same(versioned, `${shimDir}\\node.exe`) }), `${shimDir}\\node.exe`)
  // A stable path to a different node is never substituted.
  assert.equal(resolveNode({ ...base, execPath: versioned, exists: p => [versioned, links].includes(p), realpath: p => p }), versioned)
  // Explicit settings are kept exactly.
  assert.equal(resolveNode({ ...base, explicit: versioned, exists: () => true, realpath: same(versioned, links) }), versioned)
})

// --- #91 follow-ups in this area ------------------------------------------

test('during a hold, missing jobs say the hold must clear and the evidence appears once (#91)', async () => {
  const settings = { agentModels: 'copilot=rejected-model' }
  const w = await enrolled('copilot')
  const failing = byName(w, 'dream')
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: 5000, error: 'Invalid modelId rejected-model' }] : []
  w.orca.state.automations = w.orca.state.automations.filter(a => !['orca-goals: study', 'orca-goals: skill-review'].includes(a.name))
  const preview = await plan({ ...w, pluginRoot, nodePath: process.execPath, settings })
  const warnings = preview.steps.filter(step => step.kind === 'model-warning')
  assert.equal(warnings.filter(step => step.note.includes('Invalid modelId')).length, 1, 'the provider error is reported once')
  for (const step of warnings.filter(step => step.job)) assert.match(step.note, /is not created while launch updates are held/)
  assert.ok(!preview.steps.some(step => step.kind === 'create-automation'))
  await apply(preview, { orca: w.orca, pluginRoot, env: w.env })
  assert.match(readState(w.home, w.env).jobModelWarning, /Invalid modelId/, 'the panel keeps the evidence, not a per-job line')
})

test('a per-job hold step never replaces the panel evidence (round 1)', async () => {
  const w = await enrolled('copilot')
  const evidence = 'agentModels for copilot requests rejected-model, which already failed dispatch: Invalid modelId rejected-model.'
  await apply({ ...w, pluginRoot, steps: [
    { kind: 'model-warning', note: evidence },
    { kind: 'model-warning', job: 'study', reason: evidence, note: 'orca-goals: study is not created while launch updates are held.' },
  ] }, { orca: w.orca, pluginRoot, env: w.env })
  assert.equal(readState(w.home, w.env).jobModelWarning, evidence)
})

test('a model hold on Ideas still applies saved delivery times (#91)', async () => {
  const settings = { agentModels: 'copilot=rejected-model' }
  const w = await enrolled('copilot')
  const failing = byName(w, 'dream')
  w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: 5000, error: 'Invalid modelId rejected-model' }] : []
  w.orca.state.automations = w.orca.state.automations.filter(a => a.name !== 'orca-goals: ideas')
  updateState(w.home, s => ({ ...s, ideasUpkeep: { ...s.ideasUpkeep, automationSeen: false, creating: false }, deliveryPolicy: { ...s.deliveryPolicy, pendingTrigger: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=5' } }), w.env)
  const { reconcileIdeas } = await import('../lib/enroll.mjs')
  await assert.rejects(reconcileIdeas({ ...w, settings }), error => error.code === 'model_hold')
  assert.equal(byName(w, 'inbox-delivery').rrule, 'FREQ=DAILY;BYHOUR=9;BYMINUTE=5')
  assert.equal(readState(w.home, w.env).deliveryPolicy.pendingTrigger, null)
})

test('activation counts failed bots as errors only, and reconcile counts launch changes only (#91)', async () => {
  const w = await enrolled()
  const logs = []
  let { host, handlers, requests } = fakeHost({ bots: w.bot })
  host.log = line => logs.push(line)
  const list = w.orca.listAutomations
  let fail = true
  w.orca.listAutomations = async () => { if (fail) { fail = false; throw new Error('synthetic list failure') } return list() }
  activate(host, { cli: w.orca, env: w.env, warn: () => {}, autoApply: false })
  await requests['mind.overview']({})
  assert.match(logs.find(line => line.startsWith('activation:')), /bots refreshed=0, .*errors=1/)
  // A prompt-only edit is not a launch change.
  byName(w, 'dream').prompt = 'Owner prompt'
  ;({ host, handlers, requests } = fakeHost({ bots: w.bot }))
  host.log = line => logs.push(line)
  activate(host, { cli: w.orca, env: w.env, warn: () => {}, autoApply: false })
  await requests['mind.overview']({})
  await handlers.reconcile()
  assert.match(logs.findLast(line => line.startsWith('reconcile:')), /launches changed=0/)
})


test('an unlisted launch cannot turn a success into proof of model acceptance', async () => {
 const settings = { agentModels: 'copilot=selected-model' }, w = await enrolled('copilot', settings)
 const failing = byName(w, 'ideas'), working = byName(w, 'dream'), at = Date.now() + 10000
 updateState(w.home, s => ({ ...s, launchSince: { ...s.launchSince, dream: { agent: 'copilot', model: 'selected-model', at } } }), w.env)
 delete working.model; delete working.effort; delete working.agent
 w.orca.automationRuns = async id => id === failing.id ? [{ status: 'dispatch_failed', startedAt: at + 1, error: 'Invalid modelId selected-model' }] : id === working.id ? [{ status: 'completed', startedAt: at + 2 }] : []
 assert.match(await rejectedAgentModel({ ...w, agent: 'copilot', settings, automations: w.orca.state.automations, botId: failing.bot.botId }), /held/)
})

test('seeding a current launch stamp never moves its acceptance boundary forward', async () => {
 const w = await enrolled('copilot', { agentModels: 'copilot=selected-model' })
 const before = readState(w.home, w.env).launchSince
 assert.equal(seedLaunchSince({ ...w, automations: w.orca.state.automations, botId: w.orca.state.automations[0].bot.botId, now: Date.now() + 100000 }), false)
 assert.deepEqual(readState(w.home, w.env).launchSince, before)
})


test('activation forgets launch request keys for check-in automations that no longer exist', async () => {
 const w = await enrolled()
 updateState(w.home, s => ({ ...s, jobLaunchRequests: { ...s.jobLaunchRequests, 'goal-checkin retired': { agent: 'claude', model: 'old-model' } } }), w.env)
 await reconcileLaunches(w)
 assert.equal(readState(w.home, w.env).jobLaunchRequests['goal-checkin retired'], undefined)
 assert.ok(readState(w.home, w.env).jobLaunchRequests.dream)
})
