import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, BOT_ID } from './helpers.mjs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { jobHealth, recordPrecheck } from '../lib/health.mjs'
import { main } from '../scripts/run-now.mjs'

for (const agent of ['claude', 'copilot']) for (const job of ['dream', 'study', 'skill-review']) test(`direct manual ${agent} ${job} collects and closes its own health`, async () => {
 const w = fakeWorld(), now = new Date()
 writeFileSync(join(w.home,'bot.json'),JSON.stringify({id:BOT_ID,agent}))
 const entry = {type:'user',timestamp:now.toISOString(),message:{role:'user',content:'Remember this synthetic project decision.'}}
 const dir=claudeProjectDir(w.home);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'fixture.jsonl'),JSON.stringify(entry)+'\n')
 const orca=fakeOrca({automations:[{id:'job',name:`orca-goals: ${job}`,bot:{botId:BOT_ID}}],chats:[{id:'fixture-chat',lastActivityAt:now.getTime()}]})
 orca.state.reads['fixture-chat']={entries:[{kind:'message',role:'user',text:entry.message.content}]}
 const run={id:'manual',automationId:'job',trigger:'manual',status:'dispatched',chatSessionId:'session',startedAt:now.toISOString()}
 orca.automationRuns=async()=>[run]
 const t=Object.fromEntries(allTools({...w,orca,env:{...w.env,ORCA_AGENT_SESSION_ID:'session'},clock:()=>now}).map(t=>[t.name,t.handler]))
 const context=await t.run_context({job});assert.ok(context.precheck_id)
 const batch=t.digest_read({job});assert.equal(batch.chunks.length>0,withInput)
 for(const chunk of batch.chunks){t.digest_read({job,batch:batch.id,chunk:chunk.id});t.digest_consume({job,batch:batch.id,chunk:chunk.id})}
 t.run_report({job,status:'ok',no_change:true,coverage_batch:batch.id,summary:'Reviewed the synthetic input.'})
 const facts=readState(w.home,w.env).healthRuns[context.precheck_id]
 assert.ok(facts.finished);assert.notEqual(facts.status,'awaiting_report')
 // Run-specific health must work even while another scheduled snapshot owns shared health.
 updateState(w.home,s=>({...s,health:{...s.health,[job]:{id:'scheduled',started:now.getTime()-100,status:'awaiting_report'}}}),w.env)
 assert.equal(jobHealth(w.home,job,{...run,status:'completed'},w.env).id,context.precheck_id)
 assert.notEqual(jobHealth(w.home,job,{...run,status:'completed'},w.env).status,'awaiting_report')
})
for(const status of ['dispatching','dispatched']) test(`headless Run now refuses ${status} before collecting`,async()=>{
 const w=fakeWorld(),orca=fakeOrca({automations:[{id:'job',name:'orca-goals: dream',bot:{botId:BOT_ID}}]})
 orca.automationRuns=async()=>[{id:'active',status}]
 await assert.rejects(main(['--bot',w.bot,'--job','dream'],{orca,env:w.env}),/already in flight/)
 assert.equal(readState(w.home,w.env).health?.dream,undefined)
 assert.deepEqual(readState(w.home,w.env).manualDispatches,{})
})
test('headless Run now uses forced precheck and reports the automation',async()=>{
 const w=fakeWorld(),orca=fakeOrca({automations:[{id:'job',name:'orca-goals: dream',bot:{botId:BOT_ID}}]});let output
 orca.automationRuns=async()=>[]
 await main(['--bot',w.bot,'--job','dream'],{orca,env:w.env,output:value=>{output=JSON.parse(value)}})
 assert.equal(output.started,'job');assert.equal(readState(w.home,w.env).health.dream.metrics.force,true)
})
test('Skill review template binds manual inputs before digest reads',()=>{
 const template=readFileSync(new URL('../templates/jobs/skill-review.md',import.meta.url),'utf8')
 assert.ok(template.includes('`run_context`'))
 assert.ok(template.indexOf('`run_context`')<template.indexOf('`digest_read'))
})

test('completed manual history selects its bound health over stale shared health',()=>{
 const w=fakeWorld(),started=Date.now()-1000
 updateState(w.home,s=>({...s,health:{dream:{id:'stale',status:'awaiting_report',started}},healthRuns:{manual:{id:'manual',key:'dream',automationRun:'run',started,finished:started+500,status:'no_change'}}}),w.env)
 assert.equal(jobHealth(w.home,'dream',{id:'run',status:'completed',startedAt:started},w.env).status,'no_change')
})
for(const history of ['unsupported','error','missing']) test(`Run now warns and proceeds with ${history} history`,async()=>{
 const w=fakeWorld(),orca=fakeOrca({automations:[{id:'job',name:'orca-goals: dream',bot:{botId:BOT_ID}}]});let output
 if(history!=='missing') orca.automationRuns=async()=>{if(history==='unsupported')return null;throw new Error('history unavailable')}
 await main(['--bot',w.bot,'--job','dream'],{orca,env:w.env,output:value=>{output=JSON.parse(value)}})
 assert.equal(output.started,'job')
 assert.match(output.warnings.join(' '),/in-flight runs could not be checked/)
 assert.equal(readState(w.home,w.env).health.dream.metrics.force,true)
})
for(const job of ['dream','study','skill-review']) test(`manual ${job} keeps a bound local snapshot when the read budget is spent`,async()=>{
 const w=fakeWorld(),now=new Date()
 writeFileSync(join(w.home,'bot.json'),JSON.stringify({id:BOT_ID,agent:'copilot'}))
 const orca=fakeOrca({automations:[{id:'job',name:`orca-goals: ${job}`,bot:{botId:BOT_ID}}],chats:[{id:'fixture-chat',lastActivityAt:now.getTime()}]})
 orca.automationRuns=async()=>[{id:'manual',automationId:'job',trigger:'manual',status:'dispatched',chatSessionId:'session'}]
 orca.agentRead=()=>new Promise(()=>{})
 const env={...w.env,ORCA_AGENT_SESSION_ID:'session',ORCA_GOALS_READ_BUDGET_MS:'1'}
 const t=Object.fromEntries(allTools({...w,orca,env,clock:()=>now}).map(t=>[t.name,t.handler]))
 const context=await t.run_context({job})
 assert.ok(context.precheck_id)
 assert.match(context.warning,/read budget spent/)
 assert.match(context.warning,/Do not claim unread chats were reviewed/)
 const facts=readState(w.home,w.env).healthRuns[context.precheck_id]
 assert.equal(facts.automationRun,'manual');assert.equal(facts.status,'awaiting_report')
 assert.match(facts.inputGap,/read budget spent/)
 t.run_report({job,status:'ok',no_change:true,summary:context.warning})
 assert.equal(readState(w.home,w.env).healthRuns[context.precheck_id].status,'history_gap')
})

for (const withInput of [false, true]) for (const priorStatus of ['dispatch_failed', 'dispatched']) test(`manual Copilot Memory upkeep writes a report and respects ${priorStatus} scheduled health (input: ${withInput})`, async () => {
 const w=fakeWorld(),now=new Date(),job='memory-upkeep'
 mkdirSync(join(w.home,'mind'),{recursive:true});writeFileSync(join(w.home,'mind/VERSION'),'fixture-runtime')
 writeFileSync(join(w.home,'bot.json'),JSON.stringify({id:BOT_ID,agent:'copilot'}))
 recordPrecheck(w.home,job,null,{id:'stale',started:now.getTime()-10000,status:'awaiting_report',artifacts:{},metrics:{force:false}},w.env)
 const orca=fakeOrca({automations:[{id:'job',name:`orca-goals: ${job}`,bot:{botId:BOT_ID}}],chats:withInput?[{id:'fixture-chat',lastActivityAt:now.getTime()-1000}]:[]})
 orca.state.reads['fixture-chat']={entries:[{kind:'message',role:'user',text:'Keep this synthetic maintenance observation.'}]}
 const manual={id:'manual',automationId:'job',trigger:'manual',status:'dispatched',chatSessionId:'session',startedAt:now.getTime()}
 orca.automationRuns=async()=>[manual,{id:'earlier',automationId:'job',trigger:'scheduled',status:priorStatus,precheckResult:{stdout:JSON.stringify({precheck:{id:'stale'}})}}]
 const t=Object.fromEntries(allTools({...w,orca,env:{...w.env,ORCA_AGENT_SESSION_ID:'session'}}).map(t=>[t.name,t.handler]))
 const context=await t.run_context({job})
 assert.equal(readState(w.home,w.env).health[job].id,'stale','collection leaves shared health alone until report')
 await t.source_signal_collect({job})
 const batch=t.digest_read({job});assert.equal(batch.chunks.length>0,withInput)
 for(const c of batch.chunks){t.digest_read({job,batch:batch.id,chunk:c.id});t.digest_consume({job,batch:batch.id,chunk:c.id})}
 const result=t.run_report({job,status:'ok',no_change:true,coverage_batch:batch.id,summary:'Reviewed the manual maintenance input.'})
 assert.ok(result.report,'an authenticated manual run retains a report even without changed claims')
 assert.match(readFileSync(join(w.home,result.report),'utf8'),/Reviewed the manual maintenance input/)
 const state=readState(w.home,w.env)
 assert.ok(state.healthRuns[context.precheck_id].finished)
 assert.notEqual(state.healthRuns[context.precheck_id].status,'awaiting_report')
 assert.equal(state.health[job].id,priorStatus==='dispatch_failed'?context.precheck_id:'stale')
 if(priorStatus==='dispatch_failed') assert.ok(state.health[job].finished)
 assert.notEqual(jobHealth(w.home,job,{...manual,status:'completed'},w.env).status,'awaiting_report')
})
