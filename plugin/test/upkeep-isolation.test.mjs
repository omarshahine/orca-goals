import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca, OTHER_ID } from './helpers.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { archiveSources } from '../lib/coverage.mjs'
import { artifactSnapshot, recordPrecheck } from '../lib/health.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { researchGoals, reuseResearch } from '../lib/research.mjs'

const now=new Date('2026-12-05T12:00:00')

test('one job precheck leaves another job recovery entry and loss health untouched', async () => {
 const w=fakeWorld();const recovery={chat:'study-only',onlyJob:'study',at:now.getTime()}
 const dir=claudeProjectDir(w.home,w.env);mkdirSync(dir,{recursive:true})
 writeFileSync(join(dir,'study-only.jsonl'),JSON.stringify({type:'user',timestamp:now.toISOString(),message:{content:'An eligible study observation.'}})+'\n')
 updateState(w.home,s=>({...s,coverage:{sources:{},recovery:{study:recovery}}}),w.env)
 const result=await runPrecheck({...w,orca:fakeOrca(),job:'dream',now})
 assert.equal(result.run,false)
 const state=readState(w.home,w.env)
 assert.deepEqual(state.coverage.recovery.study,recovery)
 assert.equal(state.coverage.retention,undefined)
})

test('recovery and ordinary collection both ignore another bot automation prompt', async () => {
 const w=fakeWorld();const dir=claudeProjectDir(w.home,w.env);mkdirSync(dir,{recursive:true})
 const followup='A real owner follow-up for this bot.'
 writeFileSync(join(dir,'followup.jsonl'),[
  {type:'custom-title',customTitle:'orca-goals: dream run 1'},
  {type:'user',timestamp:new Date(now.getTime()-2000).toISOString(),message:{content:'Run the dream job.'}},
  {type:'user',timestamp:new Date(now.getTime()-1000).toISOString(),message:{content:followup}},
 ].map(row=>JSON.stringify(row)).join('\n'))
 updateState(w.home,s=>({...s,coverage:{sources:{},jobs:{dream:{since:0,offsets:{}}},recovery:{followup:{chat:'followup',onlyJob:'dream',at:now.getTime()-2000}}}}),w.env)
 const orca=fakeOrca({automations:[{id:'other-job',name:'orca-goals: dream',prompt:followup,bot:{botId:OTHER_ID}}]})
 const result=await runPrecheck({...w,orca,job:'dream',now})
 assert.equal(result.run,true,JSON.stringify(result))
 const state=readState(w.home,w.env)
 assert.equal(state.coverage.retention,undefined)
 assert.ok(Object.values(state.coverage.sources).some(source=>source.chat==='followup' && source.provenance==='human-request'))
})

test('capacity discards invalidate only the collecting job marker', () => {
 const w=fakeWorld();const collections={dream:{chat:100},study:{chat:100},relationships:{chat:99}}
 updateState(w.home,s=>({...s,coverage:{sources:{},collections}}),w.env)
 const sessions=[{id:'chat',lastActivityAt:100,messages:[{role:'user',text:'A synthetic observation.'}]}]
 archiveSources(w.home,sessions,w.env,'dream',{now:100,limits:{maxSources:0,maxBytes:0,maxBatches:16,maxCollections:4096,keepMs:1000}})
 const after=readState(w.home,w.env).coverage.collections
 assert.equal(after.dream.chat,undefined)
 assert.deepEqual(after.study,collections.study)
 assert.deepEqual(after.relationships,collections.relationships)
})

test('relationship reports count only actual memory commits in their own precheck session', () => {
 const w=fakeWorld();const orca=fakeOrca()
 const tools=()=>Object.fromEntries(allTools({...w,orca,clock:()=>now}).map(t=>[t.name,t.handler]))
 const reporting=tools(),other=tools()
 const fact=id=>({id,bank:'world',scope:'fixture',text:`Observation ${id}.`,date:'2026-12-04',source:'[chat:fixture 2026-12-04]',speaker:'unknown'})
 const begin=id=>recordPrecheck(w.home,'relationships',null,{id,status:'awaiting_report',artifacts:artifactSnapshot(w.home,'relationships',w.env)},w.env)
 begin('first')
 other.memory_update({claims:[fact('other')]})
 assert.throws(()=>reporting.run_report({job:'relationships',status:'ok',summary:'No changes by this session.'}),/required writes missing/)
 assert.equal(reporting.run_report({job:'relationships',status:'ok',no_change:true,summary:'Checked; no changes needed.'}).status,'no_change')
 begin('second')
 assert.equal(reporting.memory_update({claims:[fact('own')]}).changed,true)
 assert.equal(reporting.run_report({job:'relationships',status:'ok',summary:'Recorded a cited observation.'}).status,'ok')
 begin('third')
 assert.equal(reporting.memory_update({claims:[fact('own')]}).changed,false)
 assert.throws(()=>reporting.run_report({job:'relationships',status:'ok',summary:'A repeated no-op is not a write.'}),/required writes missing/)
})

function researchWorld(counts) {
 const w=fakeWorld()
 for(const [index,count] of counts.entries()) {
  const slug=`goal-${index}`;mkdirSync(join(w.home,'goals',slug),{recursive:true})
  const sources=Array.from({length:count},(_,n)=>({service:'gmail',resource:`gmail:thread:fixture-${index}-${n}`}))
  writeFileSync(join(w.home,'goals',slug,'GOAL.md'),`---\ntitle: Fixture ${index}\nkind: project\nresearch_sources: ${JSON.stringify(JSON.stringify(sources))}\n---\n`)
  updateState(w.home,s=>({...s,goals:{...s.goals,[slug]:{status:'active',kind:'project',files:true}}}),w.env)
 }
 const goals=researchGoals(w.home,w.env)
 updateState(w.home,s=>({...s,research:{schema:1,records:Object.fromEntries(goals.map(g=>[g.slug,{day:'2026-12-04',status:'blocked',inputHash:g.inputHash,notesHash:g.notesHash,sourceFingerprints:{}}]))}}),w.env)
 return w
}

test('read-budget exhaustion keeps the probe cursor on the partially probed goal', async () => {
 const w=researchWorld([4,5,5,5,2]);const orca={call:async()=>({})}
 await reuseResearch(w.home,w.env,now,{bot:w.bot,orca})
 assert.equal(readState(w.home,w.env).research.probeCursor,4)
 assert.equal(readState(w.home,w.env).research.records['goal-4'].day,'2026-12-04')
 await reuseResearch(w.home,w.env,now,{bot:w.bot,orca})
 assert.equal(readState(w.home,w.env).research.records['goal-4'].day,'2026-12-05')
})

test('time-budget exhaustion retries a partial goal that received only the remaining budget', async () => {
 const w=researchWorld([1,2]);const real=Date.now;let ticks=real()
 const orca={call:async()=>{ticks+=8000;return {}}}
 Date.now=()=>ticks
 try {await reuseResearch(w.home,w.env,now,{bot:w.bot,orca})} finally {Date.now=real}
 assert.equal(readState(w.home,w.env).research.probeCursor,1)
 assert.equal(readState(w.home,w.env).research.records['goal-1'].day,'2026-12-04')
})

// An unfinished first goal rotates fairly while its checked scopes survive.
test('a goal that exhausts a full pass resumes without starving later goals', async () => {
 const w=researchWorld([2,1]);const real=Date.now;let ticks=real()
 const orca={call:async()=>{ticks+=16000;return {}}}
 Date.now=()=>ticks
 try {
  for(let pass=0;pass<5;pass++) {
   await reuseResearch(w.home,w.env,now,{bot:w.bot,orca})
   const research=readState(w.home,w.env).research
   assert.ok(research.probeCursor>=0 && research.probeCursor<2)
   if(pass===0)assert.equal(research.records['goal-0'].day,'2026-12-04')
   if(pass===4)assert.equal(research.records['goal-0'].day,'2026-12-05')
   if(pass>0)assert.equal(research.records['goal-1'].day,'2026-12-05')
  }
 } finally {Date.now=real}
})
