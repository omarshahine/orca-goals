import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, fakeSession, BOT_ID } from './helpers.mjs'
import { collectSignals, configureSignals, signalScopes, signalStatus, SIGNAL_JOBS } from '../lib/source-signals.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { hasPendingCoverage } from '../lib/coverage.mjs'
import { jobHealth } from '../lib/health.mjs'
const now = new Date('2026-12-10T12:00:00Z')
const scope = { service: 'gmail', resource: 'gmail:thread:fixture', account: 'reader@example.com' }
function world(count = 1) {
 const w = fakeWorld(), orca = fakeOrca(), reads = []
 mkdirSync(join(w.home,'mind'),{ recursive:true }); writeFileSync(join(w.home,'mind/VERSION'),'fixture-runtime')
 let body = 'A synthetic source observation.', unavailable = null, total = count
 const original = orca.call
 orca.call = async args => {
  if (args.join(' ') === 'bot connectors') return { bot:w.bot, services:[{ source:'google',signedIn:true,actsAs:'owner' }] }
  if (args[0] !== 'gmail') return original(args)
  const offset = args.includes('--offset') ? Number(args[args.indexOf('--offset')+1]) : 0
  reads.push(offset)
  if (unavailable) throw Object.assign(new Error('Source unavailable'),{ code:unavailable })
  return { account:scope.account, messages:Array.from({ length:Math.min(100,total-offset) },(_,i) => ({ ref:`gmail:msg:record${offset+i}`, body:`${body} ${offset+i}`, at:'2026-12-09T10:00:00Z' })), nextOffset:offset+100 < total ? offset+100 : null }
 }
 const enable = (scopes=[scope]) => updateState(w.home,s => configureSignals(s,true,scopes,s.sourceSignals?.revision || 0,{ item:7,event:'fixture-approval' },BOT_ID),w.env)
 return { ...w,orca,reads,enable,change: value => { body=value },deny: code => { unavailable=code },count: value => { total=value } }
}
function bindRun(w,job,{manual=false}={}) {
 const id='fixture-job-session', automationId=`fixture-${job}`, facts=readState(w.home,w.env).health?.[job]
 w.orca.state.automations=w.orca.state.automations.filter(a=>a.id!==automationId)
 w.orca.state.automations.push({id:automationId,name:`orca-goals: ${job}`,bot:{botId:BOT_ID}})
 w.orca.automationRuns=async key=>key===automationId?[{id:'fixture-run',automationId,chatSessionId:id,status:'dispatched',trigger:manual?'manual':'scheduled',...(!manual?{precheckResult:{stdout:JSON.stringify({precheck:{id:facts.id}})}}:{})}]:[]
 return {...w,env:{...w.env,ORCA_AGENT_SESSION_ID:id}}
}
async function finish(w,job,time=now,manual=false) {
 const tools = Object.fromEntries(allTools({ ...bindRun(w,job,{manual}), clock:()=>time }).map(t => [t.name,t.handler]))
 const collected=await tools.source_signal_collect({job}), reads=w.reads.length
 assert.equal((await tools.source_signal_collect({job})).batch,collected.batch)
 assert.equal(w.reads.length,reads,'one collection phase per job run')
 const batch = tools.digest_read({ job })
 for (const chunk of batch.chunks) { tools.digest_read({ job,batch:batch.id,chunk:chunk.id }); tools.digest_consume({ job,batch:batch.id,chunk:chunk.id }) }
 await tools.run_report({ job,status:'ok',no_change:true,summary:'Reviewed the source evidence.',coverage_batch:batch.id })
 return batch
}
test('source polling is off by default and needs an owner-bound item answer', async () => {
 const w=world(), chat=fakeSession(w), orca=w.orca
 assert.equal((await collectSignals({ ...w,now })).off,true); assert.deepEqual(w.reads,[])
 assert.equal(signalStatus(w.home,w.env).enabled,false)
 orca.addItem(7)
 const tools=Object.fromEntries(allTools({ ...w,env:chat.env,clock:()=>now }).map(t=>[t.name,t.handler]))
 const args={ item:7,enabled:true,scopes:[scope] }, request=await tools.source_signal_control(args)
 assert.equal(request.needs_approval,true); assert.deepEqual(request.options,['Approve','Not now'])
 orca.comment(7,request.phrase,{ actor:{kind:'bot',botId:BOT_ID},at:new Date(now.getTime()+1000).toISOString() })
 assert.equal((await tools.source_signal_control(args)).needs_approval,true)
 const ask=orca.comment(7,request.question,{ actor:{kind:'bot',botId:BOT_ID},at:new Date(now.getTime()+2000).toISOString() })
 ask.data.ask={ context:request.context,questions:[{prompt:request.question,options:request.options.map(label=>({label}))}] }
 const answer=orca.comment(7,'Approve',{at:new Date(now.getTime()+3000).toISOString()}); answer.data.answers=ask.id
 assert.equal((await tools.source_signal_control(args)).enabled,true)
 assert.equal(readState(w.home,w.env).sourceSignals.approval.item,7)
 assert.equal((await tools.source_signal_control(args)).revision,1,'a committed approval retries without another ask')
 assert.deepEqual(w.reads,[],'approving scopes never connects or reads an account')
})
test('local due checks launch bot-turn collection with independent receipts and an honest scheduled-discovery gap', async () => {
 const w=world(); w.enable()
 const originals=['SOUL.md','MEMORY.md','AGENTS.md','CLAUDE.md','bot.json'].map(p=>readFileSync(join(w.home,p),'utf8'))
 const headless={...w.orca,call:args=>{ assert.notEqual(args.join(' '),'bot connectors'); assert.notEqual(args[0],'gmail'); return w.orca.call(args) }}
 for (const job of SIGNAL_JOBS) {
  const before=w.reads.length
  assert.equal((await runPrecheck({ ...w,orca:headless,job,now })).run,true,job)
  assert.equal(w.reads.length,before,'precheck never touches connected apps')
  assert.ok((await finish(w,job)).chunks.length>0)
  assert.equal(hasPendingCoverage(w.home,job,w.env),false)
  for (const other of SIGNAL_JOBS.slice(SIGNAL_JOBS.indexOf(job)+1)) assert.equal(hasPendingCoverage(w.home,other,w.env),true)
 }
 assert.equal(w.reads.length,3,'each real scheduled bot turn can poll its approved sources')
 const minute=new Date(now.getTime()+60000)
 for (const job of SIGNAL_JOBS) assert.equal((await runPrecheck({ ...w,orca:headless,job,now:minute })).run,false,job)
 const later=new Date(now.getTime()+3600000)
 for (const job of ['memory-upkeep','relationships']) {
  assert.equal((await runPrecheck({...w,orca:headless,job,now:later})).run,true)
  assert.equal((await finish(w,job,later)).chunks.length,0,'unchanged records are not requeued, although a bot turn was needed to check')
 }
 assert.equal((await runPrecheck({...w,orca:headless,job:'ideas',now:later})).run,false)
 w.change('A changed synthetic observation.')
 const before=w.reads.length
 assert.equal((await runPrecheck({...w,orca:headless,job:'memory-upkeep',now:new Date(later.getTime()+60000)})).run,false,'local metadata cannot discover a new connected-app record')
 assert.equal(w.reads.length,before)
 const next=new Date(later.getTime()+3600000)
 assert.equal((await runPrecheck({...w,orca:headless,job:'memory-upkeep',now:next})).run,true)
 await finish(w,'memory-upkeep',next)
 assert.equal(hasPendingCoverage(w.home,'ideas',w.env),true)
 assert.equal(hasPendingCoverage(w.home,'dream',w.env),false)
 assert.equal(hasPendingCoverage(w.home,'study',w.env),false)
 w.change('A manually refreshed synthetic observation.')

 const {runNow}=await import('../lib/enroll.mjs')
 for(const job of SIGNAL_JOBS){
  const count=w.reads.length
  assert.equal(await runNow({...w,orca:headless,job}),`fixture-${job}`)
  assert.equal(w.reads.length,count,'Run now precheck stays local too')
  await finish(w,job,new Date(),true)
  assert.equal(w.reads.length,count+1,'the manual run has no precheckResult and still performs the scoped read')
 }
 assert.deepEqual(['SOUL.md','MEMORY.md','AGENTS.md','CLAUDE.md','bot.json'].map(p=>readFileSync(join(w.home,p),'utf8')),originals)
})
test('source collection resumes within a provider page across restarts and never claims its unread tail', async () => {
 const w=world(120); w.enable()
 await collectSignals({ ...w,now })
 let p=Object.values(signalStatus(w.home,w.env).progress)[0]
 assert.deepEqual(p.cursor,{page:0,record:50}); assert.notEqual(p.status,'complete')
 assert.equal(jobHealth(w.home,'memory-upkeep',null,w.env).status,'unread_backlog')
 await collectSignals({ ...w,now:new Date(now.getTime()+60000) })
 p=Object.values(signalStatus(w.home,w.env).progress)[0]
 assert.equal(p.cursor,100)
 await collectSignals({ ...w,now:new Date(now.getTime()+120000) })
 p=Object.values(signalStatus(w.home,w.env).progress)[0]
 assert.equal(p.cursor,null); assert.equal(p.status,'complete')
 assert.deepEqual(w.reads,[0,0,100])
 assert.equal(Object.values(readState(w.home,w.env).coverage.sources).filter(s=>s.onlyJob==='ideas').length,120)
})
test('a lost collection lease resumes, while overlapping and revoked reads cannot publish', async () => {
 const w=world(); w.enable()
 updateState(w.home,s=>({...s,sourceSignals:{...s.sourceSignals,lease:{owner:'crashed',until:0}}}),w.env)
 let resolve, entered
 const wait=new Promise(r=>{entered=r}), original=w.orca.call
 w.orca.call=async args=>{ if(args[0]==='gmail'){ entered(); await new Promise(r=>{resolve=r}) } return original(args) }
 const first=collectSignals({ ...w,now }); await wait
 assert.equal((await collectSignals({ ...w,now })).busy,true)
 updateState(w.home,s=>configureSignals(s,false,[],s.sourceSignals.revision,{item:8,event:'fixture-revoke'},BOT_ID),w.env)
 resolve(); await first
 assert.equal(Object.values(readState(w.home,w.env).coverage.sources).length,0)
 assert.equal(signalStatus(w.home,w.env).enabled,false)
})
test('failure and capacity are isolated: no cursor advance or eviction of existing input', async () => {
 const w=world(); w.enable(); w.deny('scope_denied')
 await collectSignals({ ...w,now })
 assert.equal(Object.values(signalStatus(w.home,w.env).progress)[0].status,'unavailable')
 assert.match(jobHealth(w.home,'ideas',null,w.env).reason,/Connected-source/)
 const full=world(); full.enable()
 updateState(full.home,s=>({...s,coverage:{...s.coverage,sources:Object.fromEntries(Array.from({length:1024},(_,i)=>[`fixture${i}`,{id:`fixture${i}`,sourceSignal:true,archive:'a'.repeat(64),length:1,bytes:1,at:now.getTime(),retainedAt:now.getTime(),onlyJob:'ideas'}]))}}),full.env)
 await collectSignals({ ...full,now })
 assert.equal(Object.keys(readState(full.home,full.env).coverage.sources).length,1024)
 const p=Object.values(signalStatus(full.home,full.env).progress)[0]
 assert.equal(p.status,'blocked'); assert.equal(p.cursor,undefined)
 assert.match(p.reason,/retained/)
})
test('scope validation rejects flags and unknown permissions, and no disabled or unenrolled bot polls', async () => {
 for (const bad of [{...scope,resource:'--download'},{service:'linear',resource:'ws:--flag'},{...scope,actions:['send']},{...scope,account:'--account'}]) assert.throws(()=>signalScopes([bad]))
 const w=world(); w.enable()
 updateState(w.home,s=>({...s,paused:true}),w.env)
 assert.equal((await collectSignals({ ...w,now })).off,true); assert.deepEqual(w.reads,[])
 assert.equal((await collectSignals({ ...w,now,force:true })).off,true)
 assert.equal(w.reads.length,0,'source collection respects bot pause even during a manual turn')
 updateState(w.home,s=>configureSignals(s,false,[],s.sourceSignals.revision,{item:8,event:'fixture-disable'},BOT_ID),w.env)
 assert.equal((await collectSignals({ ...w,now,force:true })).off,true)
 assert.equal(w.reads.length,0,'force never bypasses an off source configuration')
 assert.deepEqual(signalScopes([scope]),[scope])
})

test('disabling scopes removes unread sources and fences already prepared chunks without touching chat receipts', async () => {
 const { archiveSources, prepareCoverage, readCoverageChunk }=await import('../lib/coverage.mjs')
 const w=world(); w.enable()
 archiveSources(w.home,[{id:'fixture-chat',messages:[{role:'user',at:now.getTime(),text:'A synthetic owner request.'}]}],w.env,'dream',{now:now.getTime()})
 const chatBatch=prepareCoverage(w.home,'dream',{env:w.env,now:now.getTime()})
 await collectSignals({...w,now})
 const batch=prepareCoverage(w.home,'ideas',{env:w.env,now:now.getTime()})
 updateState(w.home,s=>configureSignals(s,false,[],s.sourceSignals.revision,{item:8,event:'fixture-revoke'},BOT_ID),w.env)
 assert.throws(()=>readCoverageChunk(w.home,'ideas',batch.id,batch.chunks[0].id,w.env),/no coverage batch/)
 assert.match(readCoverageChunk(w.home,'dream',chatBatch.id,chatBatch.chunks[0].id,w.env).text,/synthetic owner request/)
 assert.equal((await collectSignals({...w,now})).off,true)
})
test('failed source reports do not acknowledge another job or a later retry', async () => {
 const w=world();w.enable()
 await runPrecheck({...w,job:'memory-upkeep',now})
 const tools=Object.fromEntries(allTools({...bindRun(w,'memory-upkeep'),clock:()=>now}).map(t=>[t.name,t.handler]))
 await tools.source_signal_collect({job:'memory-upkeep'})
 const batch=tools.digest_read({job:'memory-upkeep'})
 for(const chunk of batch.chunks){ tools.digest_read({job:'memory-upkeep',batch:batch.id,chunk:chunk.id});tools.digest_consume({job:'memory-upkeep',batch:batch.id,chunk:chunk.id}) }
 await tools.run_report({job:'memory-upkeep',status:'failed',summary:'A synthetic job failure.',coverage_batch:batch.id})
 assert.ok(SIGNAL_JOBS.every(job=>hasPendingCoverage(w.home,job,w.env)))
 assert.equal((await runPrecheck({...w,job:'memory-upkeep',now:new Date(now.getTime()+60000)})).run,true)
})
test('a bot identity change fences cached source reads and requires fresh approval', async () => {
 const {prepareCoverage,readCoverageChunk}=await import('../lib/coverage.mjs')
 const w=world();w.enable();await collectSignals({...w,now})
 const batch=prepareCoverage(w.home,'ideas',{env:w.env,now:now.getTime()})
 writeFileSync(join(w.home,'bot.json'),JSON.stringify({id:'00000000-0000-4000-8000-000000000002',agent:'claude',name:'Testbot'}))
 assert.throws(()=>readCoverageChunk(w.home,'ideas',batch.id,batch.chunks[0].id,w.env),/another bot identity/)
 assert.equal((await collectSignals({...w,now})).off,true)
 assert.equal(signalStatus(w.home,w.env).enabled,false)
 assert.match(signalStatus(w.home,w.env).warning,/identity changed/)
})
test('unknown coverage remains visible while local gates skip between due source checks', async () => {
 const w=world();w.enable([{service:'docs',resource:'example-document',account:scope.account}])
 w.orca.call=async args=>args.join(' ')==='bot connectors'?{bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]}:{account:scope.account,text:'An opaque synthetic document.'}
 assert.equal((await runPrecheck({...w,job:'ideas',now})).run,true)
 await finish(w,'ideas')
 assert.match(jobHealth(w.home,'ideas',null,w.env).reason,/complete coverage/)
 assert.equal((await runPrecheck({...w,job:'ideas',now:new Date(now.getTime()+3600000)})).run,false)
 assert.notEqual(Object.values(signalStatus(w.home,w.env).progress)[0].status,'complete')
})

test('many polling cycles retain bounded source state and never requeue consumed observations', async () => {
 const w=world();w.enable()
 for(let day=0;day<22;day++) {
  const time=new Date(now.getTime()+day*86400000)
  for(const job of SIGNAL_JOBS) {
   const result=await runPrecheck({...w,job,now:time})
   assert.equal(result.run,true,'a due opted-in source check needs a bot turn')
   const batch=await finish(w,job,time)
   if(day>0) assert.equal(batch.chunks.length,0,`${job} on day ${day} does not requeue old records`)
  }
 }
 const s=readState(w.home,w.env)
 assert.ok(Object.values(s.coverage.sources).filter(v=>v.sourceSignal).length<=3)
 assert.ok(Buffer.byteLength(JSON.stringify(s))<150000)
 assert.equal(Object.keys(s.sourceSignals.progress).length,1)
 assert.ok(!JSON.stringify(s).includes('A synthetic source observation'))
})
test('a full shared chat cache defers intake without evicting any chat record', async () => {
 const w=world();w.enable()
 updateState(w.home,s=>({...s,coverage:{...s.coverage,sources:Object.fromEntries(Array.from({length:2048},(_,i)=>[`chat${i}`,{id:`chat${i}`,archive:'b'.repeat(64),length:1,bytes:1,at:now.getTime(),retainedAt:now.getTime()}]))}}),w.env)
 await collectSignals({...w,now})
 assert.equal(Object.keys(readState(w.home,w.env).coverage.sources).length,2048)
 assert.ok(Object.keys(readState(w.home,w.env).coverage.sources).every(id=>id.startsWith('chat')))
 assert.equal(Object.values(signalStatus(w.home,w.env).progress)[0].status,'blocked')
})

test('live account failures isolate one scope while another selected scope still supplies evidence', async () => {
 const w=world(), second={...scope,resource:'gmail:thread:second'};w.enable([scope,second])
 const original=w.orca.call
 w.orca.call=async args=>{
  const result=await original(args)
  if(args[0]==='gmail' && args[2]===scope.resource) result.account='other@example.org'
  return result
 }
 await collectSignals({...w,now})
 const progress=Object.values(signalStatus(w.home,w.env).progress)
 assert.equal(progress.filter(p=>p.status==='complete').length,1)
 assert.equal(progress.filter(p=>p.reason==='scope_denied').length,1)
 const sources=Object.values(readState(w.home,w.env).coverage.sources)
 assert.equal(sources.length,3)
 assert.ok(SIGNAL_JOBS.every(job=>hasPendingCoverage(w.home,job,w.env)))
})
test('a cursor-publication crash can replay a page without duplicating cached records or consuming it', async () => {
 const w=world(120);w.enable();await collectSignals({...w,now})
 const before=Object.keys(readState(w.home,w.env).coverage.sources).sort()
 updateState(w.home,s=>({...s,sourceSignals:{...s.sourceSignals,progress:{},lease:{owner:'crashed-after-cache',until:0}}}),w.env)
 await collectSignals({...w,now:new Date(now.getTime()+60000)})
 assert.deepEqual(Object.keys(readState(w.home,w.env).coverage.sources).sort(),before)
 assert.deepEqual(Object.values(signalStatus(w.home,w.env).progress)[0].cursor,{page:0,record:50})
 assert.ok(SIGNAL_JOBS.every(job=>hasPendingCoverage(w.home,job,w.env)))
})
test('unenrolled bots and disabled consumers cannot acquire source input', async () => {
 const w=world();w.enable()
 updateState(w.home,s=>({...s,memoryUpkeep:{enabled:false}}),w.env)
 await collectSignals({...w,now})
 assert.equal(hasPendingCoverage(w.home,'memory-upkeep',w.env),false)
 assert.equal(hasPendingCoverage(w.home,'relationships',w.env),true)
 const empty=fakeWorld(), orca=fakeOrca()
 updateState(empty.home,s=>configureSignals(s,true,[scope],0,{item:7,event:'fixture-approval'},BOT_ID),empty.env)
 assert.equal((await collectSignals({...empty,orca,now})).off,true)
 assert.equal(orca.calls.length,0)
})

test('time-bounded collection resumes round-robin rather than starving later scopes', async () => {
 const w=world(), scopes=Array.from({length:5},(_,i)=>({...scope,resource:`gmail:thread:fixture${i}`}));w.enable(scopes)
 let time=0, first=true
 const resources=[],original=w.orca.call
 w.orca.call=async args=>{
  const result=await original(args)
  if(args[0]==='gmail'){resources.push(args[2]);if(first){first=false;time=10001}}
  return result
 }
 await collectSignals({...w,now,clock:()=>time})
 assert.deepEqual(resources,[scopes[0].resource])
 assert.match(jobHealth(w.home,'ideas',null,w.env).reason,/not been probed/)
 await collectSignals({...w,now:new Date(now.getTime()+60000),clock:()=>time})
 assert.deepEqual(resources,scopes.map(s=>s.resource))
 assert.equal(Object.keys(signalStatus(w.home,w.env).progress).length,5)
})
test('a superseded lease cannot overwrite a newer collection result', async () => {
 const w=world();w.enable()
 let resolve,entered,first=true
 const ready=new Promise(r=>{entered=r}),original=w.orca.call
 w.orca.call=async args=>{
  if(args[0]==='gmail'&&first){first=false;entered();await new Promise(r=>{resolve=r})}
  return original(args)
 }
 const stale=collectSignals({...w,now});await ready
 updateState(w.home,s=>({...s,sourceSignals:{...s.sourceSignals,lease:{...s.sourceSignals.lease,until:0}}}),w.env)
 const later=new Date(now.getTime()+60000)
 await collectSignals({...w,now:later})
 resolve();await stale
 assert.equal(Object.values(signalStatus(w.home,w.env).progress)[0].at,later.getTime())
 assert.equal(Object.keys(readState(w.home,w.env).coverage.sources).length,3)
})

test('a missing bot inventory never falls back to owner-level provider reads and retains captured input', async () => {
 const w=world();w.enable();await collectSignals({...w,now})
 const before=Object.keys(readState(w.home,w.env).coverage.sources).sort()
 const original=w.orca.call
 let providerReads=0
 w.orca.call=async args=>{
  if(args.join(' ')==='bot connectors') throw Object.assign(new Error('A real bot chat is required'),{code:'invalid_argument'})
  if(args[0]==='gmail') providerReads++
  return original(args)
 }
 await runPrecheck({...w,job:'memory-upkeep',now:new Date(now.getTime()+60000)})
 assert.equal(providerReads,0,'prechecks use no source APIs')
 const tools=Object.fromEntries(allTools({...bindRun(w,'memory-upkeep'),clock:()=>new Date(now.getTime()+60000)}).map(t=>[t.name,t.handler]))
 const result=await tools.source_signal_collect({job:'memory-upkeep'})
 assert.match(result.warning,/connection_unavailable/)
 assert.equal(providerReads,0,'no provider read is attempted without verified bot inventory')
 assert.deepEqual(Object.keys(readState(w.home,w.env).coverage.sources).sort(),before)
 assert.ok(SIGNAL_JOBS.every(job=>hasPendingCoverage(w.home,job,w.env)))
})
test('a due source check cannot silently report success without the bot-turn collection phase', async () => {
 const w=world();w.enable()
 const result=await runPrecheck({...w,job:'memory-upkeep',now})
 assert.equal(result.sourceSignalDue,true);assert.equal(w.reads.length,0)
 const tools=Object.fromEntries(allTools({...bindRun(w,'memory-upkeep'),clock:()=>now}).map(t=>[t.name,t.handler]))
 const batch=tools.digest_read({job:'memory-upkeep'})
 assert.throws(()=>tools.run_report({job:'memory-upkeep',status:'ok',no_change:true,summary:'No update.',coverage_batch:batch.id}),/source_signal_collect/)
 assert.equal(w.reads.length,0)
})
test('enabling source scopes does not widen the existing chat lookback', async () => {
 const {archiveSources}=await import('../lib/coverage.mjs')
 const w=world()
 archiveSources(w.home,[{id:'older-fixture-chat',messages:[{role:'user',at:now.getTime()-5*86400000,text:'Old synthetic chat outside the upkeep window.'}]}],w.env,'dream',{now:now.getTime()})
 w.enable()
 await runPrecheck({...w,job:'memory-upkeep',now})
 const tools=Object.fromEntries(allTools({...bindRun(w,'memory-upkeep'),clock:()=>now}).map(t=>[t.name,t.handler]))
 await tools.source_signal_collect({job:'memory-upkeep'})
 const batch=tools.digest_read({job:'memory-upkeep'})
 for(const chunk of batch.chunks) assert.doesNotMatch(tools.digest_read({job:'memory-upkeep',batch:batch.id,chunk:chunk.id}).text,/Old synthetic chat/)
})

test('adding a scope preserves pending input and a resumable cursor for unchanged scopes', async () => {
 const w=world(120);w.enable();await collectSignals({...w,now})
 const before=Object.keys(readState(w.home,w.env).coverage.sources).sort()
 const old=Object.values(signalStatus(w.home,w.env).progress)[0]
 w.enable([scope,{...scope,resource:'gmail:thread:second'}])
 assert.deepEqual(Object.keys(readState(w.home,w.env).coverage.sources).sort(),before)
 assert.ok(Object.values(signalStatus(w.home,w.env).progress).some(p=>JSON.stringify(p.cursor)===JSON.stringify(old.cursor)))
 assert.ok(SIGNAL_JOBS.every(job=>hasPendingCoverage(w.home,job,w.env)))
})

test('only the matching live automation session can complete a source-due precheck',async()=>{
 const w=world();w.enable();await runPrecheck({...w,job:'memory-upkeep',now})
 const tools=Object.fromEntries(allTools({...w,clock:()=>now}).map(t=>[t.name,t.handler]))
 assert.equal((await tools.source_signal_collect({job:'memory-upkeep'})).skipped,true)
 assert.equal(readState(w.home,w.env).sourceSignals.checked,undefined)
 assert.equal(w.reads.length,0)
 const bound=bindRun(w,'memory-upkeep'), original=w.orca.automationRuns
 w.orca.automationRuns=async id=>(await original(id)).map(r=>({...r,precheckResult:{stdout:JSON.stringify({precheck:{id:'older-precheck'}})}}))
 const stale=Object.fromEntries(allTools({...bound,clock:()=>now}).map(t=>[t.name,t.handler]))
 await assert.rejects(stale.source_signal_collect({job:'memory-upkeep'}),/automation session/)
 w.orca.automationRuns=original
 await finish(w,'memory-upkeep')
 assert.equal(readState(w.home,w.env).sourceSignals.checked['memory-upkeep'].precheckId,readState(w.home,w.env).health['memory-upkeep'].id)
})
test('disabling an unconfigured collector does not consume approval or touch providers',async()=>{
 const w=world(),chat=fakeSession(w)
 const tools=Object.fromEntries(allTools({...w,env:chat.env,clock:()=>now}).map(t=>[t.name,t.handler]))
 assert.equal((await tools.source_signal_control({item:7,enabled:false,scopes:[]})).enabled,false)
 assert.equal(readState(w.home,w.env).approvals && Object.keys(readState(w.home,w.env).approvals).length || 0,0)
 assert.equal(w.reads.length,0)
})
test('unknown source completeness is a warning, while failed reads still report source_failure',()=>{
 const w=world();w.enable()
 const key=createHash('sha256').update(JSON.stringify(scope)).digest('hex')
 updateState(w.home,s=>({...s,health:{'memory-upkeep':{status:'no_change',reason:'Checked',started:now.getTime()}},sourceSignals:{...s.sourceSignals,progress:{[key]:{status:'unknown',reason:'Provider cannot attest complete coverage'}},scopes:[{...scope}]}}),w.env)
 // Store progress under the canonical selected-scope key.
 assert.equal(jobHealth(w.home,'memory-upkeep',null,w.env,now.getTime()).status,'no_change')
 assert.match(jobHealth(w.home,'memory-upkeep',null,w.env,now.getTime()).reason,/incomplete/)
 updateState(w.home,s=>({...s,sourceSignals:{...s.sourceSignals,progress:{[key]:{status:'unavailable',reason:'timeout'}}}}),w.env)
 assert.equal(jobHealth(w.home,'memory-upkeep',null,w.env,now.getTime()).status,'source_failure')
 updateState(w.home,s=>({...s,reportRetentionWarning:'Retention cleanup deferred',health:{...s.health,dream:{status:'no_change',reason:'Checked',started:now.getTime()}}}),w.env)
 assert.equal(jobHealth(w.home,'dream',null,w.env,now.getTime()).status,'no_change','source consumers cannot change unrelated job outcomes')
})
test('source compaction clears stale offsets and transport references in the same update',async()=>{
 const w=world();w.enable();await runPrecheck({...w,job:'memory-upkeep',now});await finish(w,'memory-upkeep')
 const ids=Object.keys(readState(w.home,w.env).coverage.sources).filter(id=>readState(w.home,w.env).coverage.sources[id].onlyJob==='memory-upkeep')
 updateState(w.home,s=>({...s,sourceSignals:{...s.sourceSignals,progress:Object.fromEntries(Object.entries(s.sourceSignals.progress).map(([k,p])=>[k,{...p,nextPollAt:now.getTime()+7200000}]))},coverage:{...s.coverage,transport:{fixture:{sources:ids}}}}),w.env)
 await collectSignals({...w,now:new Date(now.getTime()+3600000)})
 const coverage=readState(w.home,w.env).coverage
 assert.ok(ids.every(id=>!Object.hasOwn(coverage.jobs['memory-upkeep'].offsets,id)))
 assert.equal(coverage.transport.fixture,undefined)
 assert.ok(ids.every(id=>coverage.jobs['memory-upkeep'].consumed[id]))
})

test('manual source collection rejects another automation and scheduled rows without a matching precheck',async()=>{
 const w=world();w.enable()
 await runPrecheck({...w,job:'memory-upkeep',now,force:true})
 const bound=bindRun(w,'memory-upkeep',{manual:true}), original=w.orca.automationRuns
 for(const patch of [{automationId:'another-automation'},{trigger:'scheduled'},{trigger:'manual',status:'completed'},{trigger:'manual',status:'running'}]){
  w.orca.automationRuns=async id=>(await original(id)).map(r=>({...r,...patch}))
  const tools=Object.fromEntries(allTools({...bound,clock:()=>now}).map(t=>[t.name,t.handler]))
  await assert.rejects(tools.source_signal_collect({job:'memory-upkeep'}),/automation session/)
  assert.equal(readState(w.home,w.env).sourceSignals.checked,undefined)
  assert.equal(w.reads.length,0)
 }
 w.orca.automationRuns=original
 updateState(w.home,s=>({...s,health:{...s.health,'memory-upkeep':{...s.health['memory-upkeep'],metrics:{...s.health['memory-upkeep'].metrics,force:false}}}}),w.env)
 const scheduledId=readState(w.home,w.env).health['memory-upkeep'].id
 const tools=Object.fromEntries(allTools({...bound,clock:()=>now}).map(t=>[t.name,t.handler]))
 await tools.source_signal_collect({job:'memory-upkeep'})
 const fresh=readState(w.home,w.env).health['memory-upkeep']
 assert.notEqual(fresh.id,scheduledId,'a manual invocation must create its own forced precheck')
 assert.equal(fresh.metrics.force,true)
 assert.equal(readState(w.home,w.env).sourceSignals.checked['memory-upkeep'].precheckId,fresh.id)
})

test('Orca UI manual runs create their own forced precheck with no stored forced precheck',async()=>{
 for(const job of SIGNAL_JOBS) for(const stored of ['none','scheduled']){
  const w=world();w.enable()
  if(stored==='scheduled') await runPrecheck({...w,job,now})
  const previous=readState(w.home,w.env).health?.[job]?.id
  const bound=bindRun(w,job,{manual:true})
  const tools=Object.fromEntries(allTools({...bound,clock:()=>now}).map(t=>[t.name,t.handler]))
  const result=await tools.source_signal_collect({job})
  const fresh=readState(w.home,w.env).health[job]
  assert.notEqual(fresh.id,previous);assert.equal(fresh.metrics.force,true)
  assert.equal(readState(w.home,w.env).sourceSignals.checked[job].precheckId,fresh.id)
  assert.equal((await tools.source_signal_collect({job})).batch,result.batch)
  assert.equal(readState(w.home,w.env).health[job].id,fresh.id,'retry does not create another precheck')
  const batch=tools.digest_read({job})
  for(const chunk of batch.chunks){tools.digest_read({job,batch:batch.id,chunk:chunk.id});tools.digest_consume({job,batch:batch.id,chunk:chunk.id})}
  await tools.run_report({job,status:'ok',no_change:true,summary:'Reviewed synthetic source input.',coverage_batch:batch.id})
  assert.notEqual(readState(w.home,w.env).health[job].status,'blocked')
 }
})

test('missing caller metadata skips app reads, preserves local work and retries the next run',async()=>{
 for(const missing of ['session','history']){
  const w=world();w.enable()
  const {archiveSources}=await import('../lib/coverage.mjs')
  archiveSources(w.home,[{id:'fixture-local-chat',messages:[{role:'user',at:now.getTime(),text:'A synthetic local observation.'}]}],w.env,'memory-upkeep',{now:now.getTime()})
  await runPrecheck({...w,job:'memory-upkeep',now})
  const bound=bindRun(w,'memory-upkeep')
  if(missing==='session') delete bound.env.ORCA_AGENT_SESSION_ID
  else w.orca.automationRuns=async()=>{throw new Error('fixture transport unavailable')}
  let appCalls=0; const originalCall=w.orca.call
  w.orca.call=async args=>{if(args.join(' ')==='bot connectors' || args[0]==='gmail')appCalls++;return originalCall(args)}
  const tools=Object.fromEntries(allTools({...bound,clock:()=>now}).map(t=>[t.name,t.handler]))
  const result=await tools.source_signal_collect({job:'memory-upkeep'})
  assert.equal(result.skipped,true);assert.equal(result.reads,0)
  assert.match(result.warning,missing==='session'?/ORCA_AGENT_SESSION_ID.*MCP/:/run history.*access/i)
  assert.equal(w.reads.length,0)
  assert.equal(appCalls,0,'neither bot inventory nor provider reads run without caller metadata')
  const batch=tools.digest_read({job:'memory-upkeep'})
  assert.ok(batch.chunks.length)
  for(const chunk of batch.chunks){tools.digest_read({job:'memory-upkeep',batch:batch.id,chunk:chunk.id});tools.digest_consume({job:'memory-upkeep',batch:batch.id,chunk:chunk.id})}
  await tools.run_report({job:'memory-upkeep',status:'ok',no_change:true,summary:'Reviewed local evidence; connected collection skipped.',coverage_batch:batch.id})
  const health=jobHealth(w.home,'memory-upkeep',null,w.env,now.getTime())
  assert.equal(health.status,'history_gap');assert.match(health.reason,/source collection skipped/i)
  assert.equal(readState(w.home,w.env).sourceSignals.checked,undefined)
  // A prior successful poll in this period must not suppress the deferred retry.
  updateState(w.home,s=>({...s,sourceSignals:{...s.sourceSignals,checked:{'memory-upkeep':{at:now.getTime(),revision:s.sourceSignals.revision,precheckId:'earlier-success'}},progress:{[createHash('sha256').update(JSON.stringify(scope)).digest('hex')]:{status:'complete',cursor:null,nextPollAt:now.getTime()+3600000}}}}),w.env)
  const later=new Date(now.getTime()+60000)
  assert.equal((await runPrecheck({...w,job:'memory-upkeep',now:later})).run,true)
  const {completionCheck}=await import('../lib/health.mjs')
  assert.throws(()=>completionCheck(w.home,'memory-upkeep',null,true,w.env),/source_signal_collect/,'a previous run’s skipped phase cannot satisfy the next run')
  await finish(w,'memory-upkeep',later)
  assert.equal(w.reads.length,1)
  assert.doesNotMatch(jobHealth(w.home,'memory-upkeep',null,w.env,later.getTime()).reason,/source collection skipped/i)
 }
})

test('an incomplete warning with no job facts never claims a failed read',()=>{
 const w=world();w.enable()
 const health=jobHealth(w.home,'memory-upkeep',null,w.env,now.getTime())
 assert.equal(health.status,'history_gap');assert.match(health.reason,/incomplete/)
})
test('ordinary chat cannot mark a completed source precheck deferred and a non-due precheck avoids history',async()=>{
 const w=world();w.enable()
 updateState(w.home,s=>({...s,health:{'memory-upkeep':{id:'completed',status:'no_change',metrics:{sourceSignalDue:true}}}}),w.env)
 let calls=0;w.orca.automationRuns=async()=>{calls++;throw new Error('must not query history')}
 let tools=Object.fromEntries(allTools({...w,clock:()=>now}).map(t=>[t.name,t.handler]))
 await tools.source_signal_collect({job:'memory-upkeep'})
 assert.equal(readState(w.home,w.env).sourceSignals.deferred,undefined)
 updateState(w.home,s=>({...s,health:{'memory-upkeep':{id:'not-due',status:'awaiting_report',metrics:{sourceSignalDue:false}}}}),w.env)
 tools=Object.fromEntries(allTools({...w,clock:()=>now}).map(t=>[t.name,t.handler]))
 await tools.source_signal_collect({job:'memory-upkeep'})
 assert.equal(calls,0);assert.equal(w.reads.length,0)
})
test('a missing or renamed source automation returns a reconcile hint without app reads',async()=>{
 const w=world();w.enable();await runPrecheck({...w,job:'memory-upkeep',now})
 const tools=Object.fromEntries(allTools({...w,env:{...w.env,ORCA_AGENT_SESSION_ID:'scheduled-session'},clock:()=>now}).map(t=>[t.name,t.handler]))
 const result=await tools.source_signal_collect({job:'memory-upkeep'})
 assert.equal(result.skipped,true);assert.match(result.warning,/missing or renamed.*Apply settings/i);assert.equal(w.reads.length,0)
 assert.equal(readState(w.home,w.env).sourceSignals.deferred['memory-upkeep'].precheckId,readState(w.home,w.env).health['memory-upkeep'].id)
})

test('polling retains an explicit unknown flag on an omitted opaque source',async()=>{
 const w=world();w.enable([{service:'docs',resource:'fixture_doc',account:scope.account}])
 const original=w.orca.call
 w.orca.call=async args=>args[0]==='docs'?{account:scope.account,body:'X'.repeat(33000)}:original(args)
 await collectSignals({...w,now})
 const progress=Object.values(readState(w.home,w.env).sourceSignals.progress)[0]
 assert.equal(progress.status,'partial');assert.equal(progress.unknown,true);assert.ok(progress.omitted>0)
})

test('manual run context collects against its isolated snapshot without completing scheduled source health', async () => {
 const w = world(); w.enable()
 const job = 'memory-upkeep'
 const scheduled = await runPrecheck({ ...w, job, now })
 const tools = Object.fromEntries(allTools({ ...bindRun(w, job, { manual: true }), clock: () => now }).map(t => [t.name, t.handler]))
 const context = await tools.run_context({ job })
 assert.notEqual(context.precheck_id, scheduled.precheck.id)
 const collected = await tools.source_signal_collect({ job })
 assert.ok(collected.batch)
 const batch = tools.digest_read({ job })
 for (const chunk of batch.chunks) { tools.digest_read({ job, batch: batch.id, chunk: chunk.id }); tools.digest_consume({ job, batch: batch.id, chunk: chunk.id }) }
 const result = tools.run_report({ job, status: 'ok', no_change: true, summary: 'Reviewed manual source input', coverage_batch: batch.id })
 assert.notEqual(result.status, 'unverified')
 const state = readState(w.home, w.env)
 assert.equal(state.health[job].id, scheduled.precheck.id)
 assert.equal(state.health[job].status, 'awaiting_report')
 assert.equal(state.healthRuns[context.precheck_id].sourceSignalChecked.precheckId, context.precheck_id)
 assert.notEqual(state.sourceSignals.checked?.[job]?.precheckId, scheduled.precheck.id)
})


test('a bound manual turn with unavailable history can finish local work with its own source gap', async () => {
 const w = world(); w.enable()
 const job = 'memory-upkeep'
 const scheduled = await runPrecheck({ ...w, job, now })
 const tools = Object.fromEntries(allTools({ ...bindRun(w, job, { manual: true }), clock: () => now }).map(t => [t.name, t.handler]))
 const context = await tools.run_context({ job })
 w.orca.automationRuns = async () => null
 const collected = await tools.source_signal_collect({ job })
 assert.equal(collected.skipped, true)
 assert.equal(w.reads.length, 0)
 const batch = tools.digest_read({ job })
 for (const c of batch.chunks) { tools.digest_read({ job, batch: batch.id, chunk: c.id }); tools.digest_consume({ job, batch: batch.id, chunk: c.id }) }
 const report = tools.run_report({ job, status: 'ok', no_change: true, summary: collected.warning, coverage_batch: batch.id })
 assert.equal(report.status, 'history_gap')
 const state = readState(w.home, w.env)
 assert.equal(state.health[job].id, scheduled.precheck.id)
 assert.equal(state.health[job].status, 'awaiting_report')
 assert.equal(state.healthRuns[context.precheck_id].sourceSignalDeferred.precheckId, context.precheck_id)
 assert.ok(state.healthRuns[context.precheck_id].finished)
})

for (const path of ['Orca UI', 'panel']) test(`${path} Run now collects fresh chat input once before source collection`, async t => {
 // Run now uses the wall clock; pin it to the same date as the chat fixture.
 t.mock.timers.enable({ apis: ['Date'], now: now.getTime() })
 const { runNow } = await import('../lib/enroll.mjs')
 for (const job of SIGNAL_JOBS) {
  const w = world(); w.enable()
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: w.bot, agent: 'codex' }))
  const scheduled = await runPrecheck({ ...w, job, now })
  const before = readState(w.home, w.env)
  const chat = 'aaaaaaaa-0000-4000-8000-000000000002'
  w.orca.state.chats.push({ id: chat, title: 'New chat', lastActivityAt: now.getTime() - 1000 })
  w.orca.state.reads[chat] = { entries: [{ kind: 'message', role: 'user', text: 'Fresh chat input for this manual turn.' }] }
  const bound = bindRun(w, job, { manual: true })
  let forced
  if (path === 'panel') {
   const history = w.orca.automationRuns
   let dispatched = false
   w.orca.automationRuns = async id => dispatched ? history(id) : []
   w.orca.runAutomation = async id => { dispatched = true; return { run: (await history(id))[0] } }
   await runNow({ ...w, job })
   forced = readState(w.home, w.env).health[job].id
  }
  const tools = Object.fromEntries(allTools({ ...bound, clock: () => now }).map(t => [t.name, t.handler]))
  const context = await tools.run_context({ job })
  let state = readState(w.home, w.env)
  const facts = state.healthRuns[context.precheck_id]
  assert.equal(facts.metrics.force, true)
  assert.equal(facts.metrics.read, 1, 'context binds an actual chat precheck, not an empty forced snapshot')
  assert.equal(w.orca.calls.filter(c => c[0] === 'agent' && c[1] === 'read').length, 1)
  if (path === 'panel') assert.equal(context.precheck_id, forced, 'panel context reuses the dispatched forced precheck')
  else {
   assert.notEqual(context.precheck_id, scheduled.precheck.id)
   assert.deepEqual(state.health[job], before.health[job])
   assert.equal(state.coverage.jobs[job].pending, before.coverage.jobs[job].pending)
   assert.deepEqual(state.pendingActivity, before.pendingActivity)
  }
  assert.equal((await tools.run_context({ job })).precheck_id, context.precheck_id)
  const collected = await tools.source_signal_collect({ job })
  state = readState(w.home, w.env)
  assert.equal(state.healthRuns[context.precheck_id].id, context.precheck_id)
  assert.equal(state.healthRuns[context.precheck_id].sourceSignalChecked?.precheckId || state.sourceSignals.checked?.[job]?.precheckId, context.precheck_id)
  assert.equal(w.orca.calls.filter(c => c[0] === 'agent' && c[1] === 'read').length, 1, 'source collection must not repeat the chat precheck')
  assert.equal((await tools.source_signal_collect({ job })).batch, collected.batch)
  const batch = tools.digest_read({ job })
  const texts = batch.chunks.flatMap(chunk => {
   const read = tools.digest_read({ job, batch: batch.id, chunk: chunk.id })
   tools.digest_consume({ job, batch: batch.id, chunk: chunk.id })
   return read.messages.map(message => message.text)
  })
  assert.match(texts.join('\n'), /Fresh chat input for this manual turn/)
  await tools.run_report({ job, status: 'ok', no_change: true, summary: 'Reviewed fresh chat and source input.', coverage_batch: batch.id })
  state = readState(w.home, w.env)
  assert.ok(state.healthRuns[context.precheck_id].finished)
  if (path === 'panel') assert.notEqual(state.health[job].status, 'awaiting_report')
  else assert.equal(state.health[job].id, scheduled.precheck.id)
 }
})
