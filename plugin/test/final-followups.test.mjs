import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs, { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'
import { runNow } from '../lib/enroll.mjs'
import { jobHealth, pruneRunCorrelations, runCorrelationPath } from '../lib/health.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { writeInHome } from '../lib/files.mjs'
import { fsOps } from '../lib/platform.mjs'
import { allTools } from '../lib/tools/index.mjs'
const now = new Date('2026-12-05T12:00:00Z')
const automation = { id: 'fixture-job', name: 'orca-goals: dream', bot: { botId: BOT_ID } }
const tools = (w, session = {}) => Object.fromEntries(allTools({ ...w, session, clock: () => now }).map(t => [t.name, t.handler]))

test('dispatch cleanup cannot mask success or the original dispatch error', async () => {
 for (const failed of [false, true]) {
  const w = fakeWorld(); const orca = fakeOrca({ automations: [automation] })
  const remove = fs.rmSync
  orca.runAutomation = async () => {
   fs.rmSync = () => { throw new Error('synthetic cleanup failure') }; syncBuiltinESMExports()
   if (failed) throw new Error('original dispatch failure')
   return { run: { id: 'fixture-run' } }
  }
  try {
   if (failed) await assert.rejects(runNow({ ...w, orca, job: 'dream' }), /original dispatch failure/)
   else assert.equal(await runNow({ ...w, orca, job: 'dream' }), automation.id)
  } finally { fs.rmSync = remove; syncBuiltinESMExports() }
 }
})

test('state binding survives an unavailable independent correlation receipt', async () => {
 const w = fakeWorld(); const orca = fakeOrca({ automations: [automation] }); const rename = fsOps.rename
 let context,expected
 w.env.ORCA_AGENT_SESSION_ID='fixture-session'
 orca.automationRuns=async()=>[{id:'fixture-run',automationId:automation.id,trigger:'manual',status:'dispatched',chatSessionId:'fixture-session'}]
 orca.runAutomation = async () => {
  expected=readState(w.home,w.env).health.dream.id
  context=tools({...w,orca}).run_context({job:'dream'})
  await new Promise(setImmediate)
  fsOps.rename = (from, to) => { if (String(to).replaceAll('\\','/').endsWith(runCorrelationPath('fixture-run'))) throw new Error('receipt unavailable'); return rename(from, to) }
  return { run: { id: 'fixture-run' } }
 }
 try { assert.equal(await runNow({ ...w, orca, job: 'dream' }), automation.id) }
 finally { fsOps.rename = rename }
 assert.equal((await context).precheck_id,expected)
 assert.equal(Object.values(readState(w.home,w.env).healthRuns).find(r => r.automationRun === 'fixture-run').key, 'dream')
})

test('overlapping dispatches keep separate live pending markers', async () => {
 const w = fakeWorld(); const orca = fakeOrca({ automations: [automation] }); const releases = []
 orca.runAutomation = () => new Promise(resolve => releases.push(resolve))
 const first = runNow({ ...w, orca, job: 'dream' })
 while (releases.length < 1) await new Promise(setImmediate)
 const second = runNow({ ...w, orca, job: 'dream' })
 while (releases.length < 2) await new Promise(setImmediate)
 const markers = () => readdirSync(join(w.home,'mind/run-correlations')).map(f => JSON.parse(readFileSync(join(w.home,'mind/run-correlations',f),'utf8'))).filter(r => r.precheck && !r.run)
 assert.equal(markers().length,2)
 releases[0]({ run: { id: 'first' } }); await first
 assert.equal(markers().length,1)
 releases[1]({ run: { id: 'second' } }); await second
 assert.equal(markers().length,0)
})

test('receipt pruning tolerates a file removed after directory enumeration', () => {
 const w = fakeWorld(); writeInHome(w.home,runCorrelationPath('vanished'),'{}',w.env)
 const read = fs.readFileSync, stat = fs.statSync
 fs.readFileSync = (path,...args) => { if (String(path).includes('run-correlations')) throw Object.assign(new Error('gone'),{code:'ENOENT'}); return read(path,...args) }
 fs.statSync = (path,...args) => { if (String(path).includes('run-correlations')) throw Object.assign(new Error('gone'),{code:'ENOENT'}); return stat(path,...args) }
 syncBuiltinESMExports()
 try { assert.doesNotThrow(() => pruneRunCorrelations(w.home,w.env)) }
 finally { fs.readFileSync=read; fs.statSync=stat; syncBuiltinESMExports() }
})

test('unsupported research schema produces a read-only health gap', () => {
 const w=fakeWorld();updateState(w.home,s=>({...s,research:{schema:99,records:{fixture:{private:'synthetic'}}}}),w.env)
 const before=readState(w.home,w.env)
 assert.equal(jobHealth(w.home,'study',null,w.env).status,'history_gap')
 assert.match(jobHealth(w.home,'study',null,w.env).reason,/Unsupported research schema/)
 assert.deepEqual(readState(w.home,w.env),before)
})

for (const busy of [false,true]) test(`source collection keeps scheduled coverage private when ${busy?'busy':'off'}`, async () => {
 const w=fakeWorld(); writeInHome(w.home,'mind/VERSION','fixture',w.env); const {runPrecheck}=await import('../lib/precheck.mjs'); const orca=fakeOrca()
 await runPrecheck({...w,orca,job:'memory-upkeep',force:true,now})
 const scheduled=readState(w.home,w.env).coverage.jobs['memory-upkeep'].pending
 if(busy) updateState(w.home,s=>({...s,sourceSignals:{schema:1,enabled:true,revision:1,botId:BOT_ID,scopes:[{service:'gmail',resource:'gmail:thread:fixture',account:'fixture@example.com'}],lease:{owner:'other',until:Date.now()+60000}}}),w.env)
 if(busy) {
  w.env.ORCA_AGENT_SESSION_ID='fixture-session'
  orca.state.automations=[{id:'upkeep',name:'orca-goals: memory-upkeep',bot:{botId:BOT_ID}}]
  orca.automationRuns=async()=>[{id:'scheduled',automationId:'upkeep',status:'dispatched',trigger:'scheduled',chatSessionId:'fixture-session',precheckResult:{stdout:JSON.stringify({precheck:{id:readState(w.home,w.env).health['memory-upkeep'].id}})}}]
 }
 const result=await tools({...w,orca}).source_signal_collect({job:'memory-upkeep'})
 assert.equal(result[busy?'busy':'off'],true)
 assert.notEqual(result.batch,scheduled)
 assert.equal(readState(w.home,w.env).coverage.jobs['memory-upkeep'].pending,scheduled)
})

test('relationship memory uses the retained invocation snapshot after ledger eviction', () => {
 const w=fakeWorld();const facts={id:'evicted',key:'relationships',status:'superseded',inputs:{activity:42}}
 const session={reportContracts:new Map([['relationships',facts.id]]),reportInputSnapshots:new Map([['relationships',facts]])}
 tools(w,session).memory_update({claims:[{id:'fixture',bank:'world',text:'Synthetic fact.',scope:'fixture',source:'[chat:fixture 2026-12-04]',date:'2026-12-04',speaker:'unknown'}]})
 assert.equal(session.relationshipMemoryPrecheck,facts.id)
})

test('dispatch fallback snapshots retain original inputs after early ledger eviction', async () => {
 const w=fakeWorld();const orca=fakeOrca({automations:[automation]});const enumerate=fs.readdirSync
 let evicted=false
 fs.readdirSync=(path,...args)=>{
  if(!evicted && String(path)===join(w.home,'mind/run-correlations')){evicted=true;updateState(w.home,s=>({...s,healthRuns:{}}),w.env)}
  return enumerate(path,...args)
 }
 syncBuiltinESMExports()
 orca.runAutomation=async()=>({run:{id:'evicted-run'}})
 try {await runNow({...w,orca,job:'dream'})} finally {fs.readdirSync=enumerate;syncBuiltinESMExports()}
 assert.ok(evicted)
 const receipt=JSON.parse(readFileSync(join(w.home,runCorrelationPath('evicted-run')),'utf8'))
 assert.ok(receipt.facts.inputs)
 assert.equal(receipt.facts.inputs.activity,readState(w.home,w.env).pendingActivity.dream)
})
