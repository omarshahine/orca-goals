import { allTools } from '../lib/tools/index.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { apply, plan, reconcileLaunches } from '../lib/enroll.mjs'
import { reconcileJob, launchOf, DEFAULTS, JOB_DEFAULTS, JOB_SETTINGS, checkinSpec, createArgs, launchFor } from '../lib/jobs.mjs'
import { checkinLaunch } from '../lib/tools/goals.mjs'
import { readState, updateState } from '../lib/state.mjs'
import activate, { deactivate } from '../worker.mjs'
import { BOT_ID, fakeHost, fakeOrca, fakeWorld } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const reading = ['memory-upkeep', 'relationships', 'inbox-delivery']
const expected = job => ({ model: reading.includes(job) ? 'claude-sonnet-5-5' : 'claude-opus-5-5', effort: reading.includes(job) ? 'medium' : 'high' })
async function enroll(w, orca, settings = {}) {
  const p = await plan({ bot: w.bot, orca, pluginRoot, env: w.env, settings, nodePath: process.execPath })
  await apply(p, { orca, pluginRoot, env: w.env })
  return p
}

test('all eight Claude jobs have documented defaults in both manifests and creation arguments', () => {
  for (const manifest of ['../orca-plugin.json', '../../orca-plugin.json']) {
    const settings = JSON.parse(readFileSync(new URL(manifest, import.meta.url))).contributes.settings
    for (const [job, key] of Object.entries(JOB_SETTINGS)) {
      assert.deepEqual(launchFor('claude', {}, job), expected(job))
      for (const field of ['model', 'effort']) {
        const settingKey = `${key}${field[0].toUpperCase()}${field.slice(1)}`
        assert.equal(DEFAULTS[settingKey], 'default')
        assert.equal(settings.find(s => s.key === settingKey).default, 'default')
        assert.ok(settings.find(s => s.key === settingKey).description.includes(expected(job)[field]))
      }
    }
  }
  const args = createArgs('ExampleBot', checkinSpec({ bot: 'ExampleBot', home: '/example', nodePath: process.execPath, slug: 'example', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', item: 1 }))
  assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5')
  assert.equal(args[args.indexOf('--effort') + 1], 'high')
})

test('per-job choices, legacy fallbacks, explicit inheritance and other agents', () => {
  assert.deepEqual(launchFor('claude', { dreamModel: 'custom', dreamEffort: 'low', model: 'fallback', effort: 'medium' }), { model: 'custom', effort: 'low' })
  assert.deepEqual(launchFor('claude', { dreamModel: '', dreamEffort: '', model: 'fallback', effort: 'medium' }), { model: 'fallback', effort: 'medium' })
  assert.deepEqual(launchFor('claude', { dreamModel: '', dreamEffort: '', model: '', effort: '' }), { model: null, effort: null })
  assert.deepEqual(launchFor('claude', { dreamModel: '', dreamEffort: 'high', model: '' }), { model: null, effort: null })
  assert.deepEqual(launchFor('claude', { model: 'legacy-custom', effort: 'low' }), { model: 'legacy-custom', effort: 'low' })
  assert.deepEqual(launchFor('copilot', DEFAULTS), { model: null, effort: null })
  assert.deepEqual(launchFor('copilot', { ...DEFAULTS, agentModels: 'copilot=custom:high' }, 'study'), { model: 'custom', effort: 'high' })
})

test('reconcile migrates plain sonnet for every job, preserves owner pins and responds only to changed settings', async () => {
  const w = fakeWorld(); const orca = fakeOrca()
  await enroll(w, orca)
  for (const a of orca.state.automations) { a.model = 'sonnet'; a.effort = 'medium' }
  updateState(w.home, s => ({ ...s, jobLaunchRequests: undefined,jobSettings:Object.fromEntries([...Object.keys(s.jobSettings),'goal-checkin'].map(job=>[job,{...s.jobSettings[job],agent:'claude',model:'sonnet',effort:'medium'}])) }), w.env)
  orca.state.automations.push({ id: 'checkin', name: 'orca-goals: goal-checkin example', bot: { botId: BOT_ID }, model: 'sonnet', effort: 'medium', enabled: true })
  await reconcileLaunches({ bot: w.bot, orca, env: w.env })
  for (const a of orca.state.automations) {
    const job = a.name.slice('orca-goals: '.length).split(' ')[0]
    assert.deepEqual({ model: a.model, effort: a.effort }, expected(job))
  }
  // Versioned Sonnet and other owner choices are not old defaults.
  orca.state.automations[0].model = 'claude-sonnet-5-5'
  orca.state.automations[0].effort = 'low'
  orca.state.automations[1].model = 'owner-model'
  const before = structuredClone(orca.state.automations)
  assert.equal(await reconcileLaunches({ bot: w.bot, orca, env: w.env }), false)
  assert.deepEqual(orca.state.automations, before)
  await reconcileLaunches({ bot: w.bot, orca, env: w.env, settings: { studyModel: 'new-choice', studyEffort: 'low' } })
  assert.equal(orca.state.automations[1].model, 'new-choice')
  assert.equal(orca.state.automations[1].effort, 'low')
  assert.equal(orca.state.automations[0].model, 'claude-sonnet-5-5')
  await reconcileLaunches({ bot: w.bot, orca, env: w.env, settings: { studyModel: '', studyEffort: '', model: '', effort: '' } })
  assert.equal(orca.state.automations[1].model, null)
  assert.equal(orca.state.automations[1].effort, null)
})

test('enroll reconcile preserves direct owner edits and applies per-job changes without changing siblings', async () => {
  const w = fakeWorld(); const orca = fakeOrca()
  await enroll(w, orca)
  orca.state.automations[0].model = 'owner-model'
  await enroll(w, orca)
  assert.equal(orca.state.automations[0].model, 'owner-model')
  await enroll(w, orca, { dreamModel: 'new-choice', dreamEffort: 'low', goalCheckinModel: 'checkin-choice', goalCheckinEffort: 'medium' })
  assert.equal(orca.state.automations[0].model, 'new-choice')
  assert.equal(orca.state.automations[1].model, 'claude-opus-5-5')
  assert.deepEqual(checkinLaunch(w.home, w.env), { agent: 'claude', launch: { model: 'checkin-choice', effort: 'medium', explicitLaunch: true } })
  const p = await enroll(w, orca, { dreamModel: 'new-choice', dreamEffort: 'low', goalCheckinModel: 'checkin-choice', goalCheckinEffort: 'medium' })
  assert.equal(p.steps.some(s => s.kind === 'edit-automation'), false)
  assert.equal(p.steps.some(s=>s.kind==='record-skill-schedule'),false,'unchanged skill schedules do not write another state revision')
})

test('activation migrates old defaults without changing owner schedules, prompts, pause or unrelated jobs', async () => {
  const w = fakeWorld(); const cli = fakeOrca()
  await enroll(w, cli)
  const a = cli.state.automations[0]
  Object.assign(a, { model: 'sonnet', effort: 'medium', rrule: 'FREQ=DAILY;BYHOUR=13;BYMINUTE=0', prompt: 'Owner prompt', enabled: false })
  updateState(w.home,s=>({...s,jobLaunchRequests:undefined,jobSettings:{...s.jobSettings,dream:{agent:'claude',model:'sonnet',effort:'medium'}}}),w.env)
  cli.state.automations[1].model = 'owner-choice'
  cli.state.automations.push({ id: 'unrelated', name: 'Other job', model: 'sonnet', bot: { botId: BOT_ID } })
  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli, env: w.env, autoApply: false })
  await requests['mind.overview']({})
  assert.deepEqual([a.model, a.effort, a.rrule, a.prompt, a.enabled], ['claude-opus-5-5', 'high', 'FREQ=DAILY;BYHOUR=13;BYMINUTE=0', 'Owner prompt', false])
  assert.equal(cli.state.automations[1].model, 'owner-choice')
  assert.equal(cli.state.automations.at(-1).model, 'sonnet')
})


test('activation launch failures are visible without blocking unrelated run controls', async () => {
  const w = fakeWorld(); const cli = fakeOrca()
  await enroll(w, cli)
  const list = cli.listAutomations; let fail = true
  cli.listAutomations = async () => { if (fail) { fail = false; throw new Error('Synthetic launch failure') } return list() }
  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli, env: w.env, autoApply: false })
  const view = (await requests['mind.overview']({})).bots[0]
  assert.match(view.jobModelWarning, /Synthetic launch failure/)
  assert.equal((await requests['mind.run']({ bot: w.bot, job: 'dream' })).started, cli.state.automations[0].id)
})


test('sentinel settings resolve intentional globals before job defaults and keep explicit choices', () => {
  for (const [job, key] of Object.entries(JOB_SETTINGS)) {
    assert.deepEqual(launchFor('claude', DEFAULTS, job), expected(job))
    assert.deepEqual(launchFor('claude', { ...DEFAULTS, model: 'sonnet', effort: 'medium' }, job), expected(job))
    assert.deepEqual(launchFor('claude', { ...DEFAULTS, model: 'owner-global', effort: 'low' }, job), { model: 'owner-global', effort: 'low' })
    assert.deepEqual(launchFor('claude', { ...DEFAULTS, model: 'owner-global', effort: 'low', [`${key}Model`]: expected(job).model, [`${key}Effort`]: 'high' }, job), { model: expected(job).model, effort: 'high' })
    assert.deepEqual(launchFor('claude', { ...DEFAULTS, [`${key}Model`]: '', [`${key}Effort`]: '' }, job), { model: null, effort: null })
    assert.deepEqual(launchFor('claude', { ...DEFAULTS, model: 'owner-global', effort: 'low', [`${key}Model`]: '', [`${key}Effort`]: '' }, job), { model: 'owner-global', effort: 'low' })
  }
})

test('activation with host-materialized defaults keeps saved global overrides on new jobs and check-ins', async () => {
  const w = fakeWorld(); const cli = fakeOrca()
  await enroll(w, cli)
  cli.state.automations = cli.state.automations.filter(a => a.name !== 'orca-goals: relationships')
  updateState(w.home, s => ({ ...s, relationshipUpkeep: {} }), w.env)
  const { host, requests } = fakeHost({ ...DEFAULTS, bots: w.bot, model: 'owner-global', effort: 'low' })
  activate(host, { cli, env: w.env, autoApply: false })
  await requests['mind.overview']({})
  const created = cli.state.automations.find(a => a.name === 'orca-goals: relationships')
  assert.deepEqual([created.model, created.effort], ['owner-global', 'low'])
  assert.deepEqual(checkinLaunch(w.home, w.env), { agent: 'claude', launch: { model: 'owner-global', effort: 'low', explicitLaunch: true } })
})

test('Codex and Copilot activation and reconcile preserve owner pins until agentModels changes', async () => {
  for (const agent of ['codex', 'copilot']) {
    const w = fakeWorld(); const cli = fakeOrca({ tools: { agent, own: [] } })
    writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent }))
    await enroll(w, cli)
    cli.state.automations[0].model = 'owner-pin'
    cli.state.automations[0].effort = 'low'
    cli.state.automations[1].model = 'sonnet'
    const { host, requests } = fakeHost({ ...DEFAULTS, bots: w.bot })
    activate(host, { cli, env: w.env, autoApply: false })
    await requests['mind.overview']({})
    await enroll(w, cli)
    assert.deepEqual([cli.state.automations[0].model, cli.state.automations[0].effort], ['owner-pin', 'low'])
    assert.equal(cli.state.automations[1].model, 'sonnet')
    await reconcileLaunches({ bot: w.bot, orca: cli, env: w.env, settings: { agentModels: `${agent}=new-choice:high` } })
    assert.deepEqual([cli.state.automations[0].model, cli.state.automations[0].effort], ['new-choice', 'high'])
    await reconcileLaunches({ bot: w.bot, orca: cli, env: w.env, settings: { agentModels: '' } })
    assert.deepEqual([cli.state.automations[0].model, cli.state.automations[0].effort], [null, null])
  }
})


test('older Orca listings without launch data or applied records receive the job defaults', async () => {
  const w = fakeWorld(); const cli = fakeOrca()
  await enroll(w, cli)
  for (const [i, a] of cli.state.automations.entries()) {
    if (i % 2) { a.model = null; a.effort = null }
    else { delete a.model; delete a.effort }
  }
  updateState(w.home, s => ({ ...s, jobSettings: {}, jobLaunchRequests: undefined }), w.env)
  assert.equal(await reconcileLaunches({ bot: w.bot, orca: cli, env: w.env }), true)
  for (const a of cli.state.automations) {
    const job = a.name.slice('orca-goals: '.length)
    assert.deepEqual({ model: a.model, effort: a.effort }, expected(job))
  }
})

test('legacy listings recover the applied agent and preserve owner plain-sonnet pins',()=>{
 const a={id:'one',name:'orca-goals: dream',model:'sonnet',bot:{botId:BOT_ID,agentSetup:{}}}
 assert.equal(launchOf(a,{agent:'claude',model:'sonnet'}).agent,'claude')
 const spec={agent:'codex',model:null,effort:null,name:a.name,prompt:'p',precheck:'c',rrule:'daily'}
 const steps=reconcileJob({bot:'ExampleBot',botId:BOT_ID,automations:[a],job:'dream',spec,applied:{agent:'claude',model:'sonnet'}})
 assert.ok(steps.some(s=>s.args?.includes('--agent')))
 const direct=reconcileJob({bot:'ExampleBot',botId:BOT_ID,automations:[{...a,bot:{botId:BOT_ID,agentSetup:{agent:'claude'}}}],job:'dream',spec:{...spec,agent:'claude',...expected('dream')},applied:{agent:'claude',model:'custom-model'}})
 assert.ok(direct.every(s=>!s.args?.includes('claude-opus-5-5')),'an owner sonnet pin is preserved')
})
test('new check-ins use their job default when no saved launch exists and keep the saved fallback',()=>{
 const w=fakeWorld(),previous=JOB_DEFAULTS.goalCheckin
 JOB_DEFAULTS.goalCheckin={model:'checkin-default',effort:'low'}
 try{
  assert.deepEqual(checkinLaunch(w.home,w.env).launch,{model:'checkin-default',effort:'low'})
  updateState(w.home,s=>({...s,jobSettings:{dream:{agent:'claude',model:'dream-custom',effort:'low'}}}),w.env)
  assert.deepEqual(checkinLaunch(w.home,w.env).launch,{model:'dream-custom',effort:'low'})
 }finally{JOB_DEFAULTS.goalCheckin=previous}
})

test('check-in reconciliation clears each independently recorded applied effort',async()=>{
 const w=fakeWorld(),orca=fakeOrca({automations:[1,2].map(i=>({id:`check-${i}`,name:`orca-goals: goal-checkin example-${i}`,bot:{botId:BOT_ID,agentSetup:{agent:'claude'}},model:'chosen-model',prompt:'p',precheck:'c',rrule:'daily',enabled:true}))})
 mkdirSync(join(w.home,'mind'),{recursive:true});writeFileSync(join(w.home,'mind/VERSION'),'fixture-runtime')
 updateState(w.home,s=>({...s,jobSettings:{'goal-checkin':{agent:'claude',model:'chosen-model',effort:'high'}},jobLaunchRequests:{'goal-checkin':{agent:'claude',model:'chosen-model',effort:null}}}),w.env)
 await reconcileLaunches({...w,orca,settings:{goalCheckinModel:'chosen-model',goalCheckinEffort:''}})
 const clears=orca.calls.filter(a=>a[0]==='automations' && a[1]==='edit' && a.includes('--agent'))
 assert.equal(clears.length,2,'each check-in clears its own previously applied effort')
 await reconcileLaunches({...w,orca,settings:{goalCheckinModel:'chosen-model',goalCheckinEffort:''}})
 assert.equal(orca.calls.filter(a=>a[0]==='automations' && a[1]==='edit' && a.includes('--agent')).length,2,'subsequent reconciles do not repeat either clear')
})
test('upkeep control recovery uses reading defaults when only a Dream launch is stored',async()=>{
 const w=fakeWorld(),orca=fakeOrca()
 mkdirSync(join(w.home,'mind'),{recursive:true});writeFileSync(join(w.home,'mind/VERSION'),'fixture-runtime')
 updateState(w.home,s=>({...s,jobSettings:{dream:{agent:'claude',model:'dream-custom',effort:'high'}}}),w.env)
 const tools=Object.fromEntries(allTools({...w,orca}).map(t=>[t.name,t.handler]))
 await tools.memory_control({operation:'enable',item:7});await tools.relationship_control({operation:'enable',item:7})
 for(const job of ['memory-upkeep','relationships']){
  const a=orca.state.automations.find(a=>a.name===`orca-goals: ${job}`)
  assert.deepEqual({model:a.model,effort:a.effort},expected(job))
 }
})

test('an explicit modern sonnet request keeps a direct owner effort pin',()=>{
 const requested={agent:'claude',model:'sonnet',effort:'high'}
 const a={id:'one',name:'orca-goals: dream',bot:{botId:BOT_ID,agentSetup:{agent:'claude'}},model:'sonnet',effort:'low',prompt:'p',precheck:'c',rrule:'daily'}
 const steps=reconcileJob({bot:'ExampleBot',botId:BOT_ID,automations:[a],job:'dream',spec:{...requested,name:a.name,prompt:a.prompt,precheck:a.precheck,rrule:a.rrule},applied:requested,previousRequest:requested})
 assert.ok(steps.every(s=>!s.args?.includes('--effort')))
})

test('model reconciliation preserves the skill schedule baseline used for explicit daily opt-in',async()=>{
 const w=fakeWorld(),orca=fakeOrca()
 await enroll(w,orca,{skillReviewDay:'MO'})
 const previous=readState(w.home,w.env).jobSettings['skill-review'].requestedSchedule
 await reconcileLaunches({...w,orca,settings:{skillReviewModel:'chosen-review-model'}})
 assert.equal(readState(w.home,w.env).jobSettings['skill-review'].requestedSchedule,previous)
 const p=await plan({...w,orca,pluginRoot,nodePath:process.execPath,settings:{skillReviewDay:'DAILY',skillReviewModel:'chosen-review-model'}})
 assert.ok(p.steps.some(s=>s.job==='skill-review' && s.kind==='edit-automation' && s.args.includes('--trigger') && s.args.some(a=>String(a).startsWith('FREQ=DAILY'))))
})

test('stale enrollment reconciliation keeps the existing skill schedule baseline',async()=>{
 const w=fakeWorld(),orca=fakeOrca(),settings={skillReviewDay:'MO'}
 await enroll(w,orca,settings)
 const automation=orca.state.automations.find(a=>a.name==='orca-goals: skill-review')
 orca.state.automations=orca.state.automations.filter(a=>a!==automation)
 const stale=await plan({...w,orca,settings,pluginRoot,nodePath:process.execPath})
 orca.state.automations.push(automation)
 const previous=readState(w.home,w.env).jobSettings['skill-review'].requestedSchedule
 await apply(stale,{orca,pluginRoot,env:w.env})
 assert.equal(readState(w.home,w.env).jobSettings['skill-review'].requestedSchedule,previous)
})

test('a listed model without agent evidence never infers Claude',()=>{
 assert.equal(launchOf({model:'custom-model',bot:{agentSetup:{}}},{model:'custom-model'}).agent,null)
})
test('a plain Sonnet pin requires an applied default before automatic upgrade',()=>{
 const automation={id:'one',name:'orca-goals: dream',model:'sonnet',effort:'medium',bot:{botId:BOT_ID,agentSetup:{agent:'claude'}}}
 const spec={agent:'claude',...expected('dream'),name:automation.name,prompt:'p',precheck:'c',rrule:'daily'}
 const without=reconcileJob({bot:'ExampleBot',botId:BOT_ID,automations:[automation],job:'dream',spec})
 assert.ok(without.every(s=>!s.args?.includes('claude-opus-5-5')))
 const withApplied=reconcileJob({bot:'ExampleBot',botId:BOT_ID,automations:[automation],job:'dream',spec,applied:{agent:'claude',model:'sonnet',effort:'medium'}})
 assert.ok(withApplied.some(s=>s.args?.includes('claude-opus-5-5')))
})

test('a Claude pin clears on Codex and a following job stays inherited on the return trip', async () => {
  const w = fakeWorld(), cli = fakeOrca()
  await enroll(w, cli)
  for (const a of cli.state.automations) {
    a.agentId = 'claude'
    a.bot.agentSetup = { agent: 'claude', launch: { model: a.model, options: { effort: a.effort } } }
    delete a.model
    delete a.effort
  }
  cli.state.tools.agent = 'codex'
  assert.equal(await reconcileLaunches({ ...w, orca: cli }), true)
  for (const a of cli.state.automations) {
    assert.equal(a.bot.agentSetup, undefined)
    a.agentId = 'codex'
  }
  for (const agent of ['codex', 'claude', 'claude', 'codex']) {
    cli.state.tools.agent = agent
    for (const a of cli.state.automations) a.agentId = agent
    assert.equal(await reconcileLaunches({ ...w, orca: cli }), false)
    await enroll(w, cli)
    assert.ok(cli.state.automations.every(a => !a.model && !a.bot.agentSetup))
  }
  await enroll(w, cli, { agentModels: 'codex=chosen:high' })
  assert.ok(cli.state.automations.every(a => a.model === 'chosen'))
})

test('model holds cannot transfer a stale Claude model onto Codex', () => {
  const name = 'orca-goals: dream'
  const a = { id: 'job', name, agentId: 'claude', bot: { botId: BOT_ID, agentSetup: { agent: 'claude', launch: { model: 'opus' } } } }
  const spec = { name, agent: 'codex', model: 'rejected', effort: null, precheck: null }
  const steps = reconcileJob({ job: 'dream', botId: BOT_ID, automations: [a], spec, launchWarning: 'held' })
  assert.deepEqual(steps.map(s => s.args), [['automations', 'edit', 'job', '--agent', 'bot']])
})

for (const delayed of [true, false]) for (const activation of [true, false]) test(`explicit pins equal to job defaults apply ${delayed ? "after" : "during"} a switch to Claude via ${activation ? 'activation' : 'enrollment'}`, async () => {
  const w = fakeWorld()
  const cli = fakeOrca({ tools: { agent: 'codex', own: [] } })
  await enroll(w, cli)
  cli.state.tools.agent = 'claude'
  for (const a of cli.state.automations) a.agentId = 'claude'
  const settings = {}
  const reconcile = () => activation ? reconcileLaunches({ ...w, orca: cli, settings }) : enroll(w, cli, settings)
  const dream = cli.state.automations.find(a => a.name === 'orca-goals: dream')
  if (delayed) {
    await reconcile()
    assert.ok(!dream.model && !dream.bot.agentSetup)
    assert.equal(readState(w.home, w.env).jobLaunchRequests.dream.explicitLaunch, false)
  }
  settings.agentModels = 'claude=claude-opus-5-5:high'
  await reconcile()
  assert.equal(readState(w.home, w.env).jobLaunchRequests.dream.explicitLaunch, true)
  assert.deepEqual([dream.model, dream.effort], ['claude-opus-5-5', 'high'])
  const count = cli.calls.length
  await reconcile()
  assert.ok(!cli.calls.slice(count).some(args => args[1] === 'edit'))
})
