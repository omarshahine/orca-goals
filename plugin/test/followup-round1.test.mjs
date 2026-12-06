import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { fakeWorld, fakeOrca } from './helpers.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { fsOps } from '../lib/platform.mjs'
import { changeTopics } from '../lib/topics.mjs'
import { jobHealth } from '../lib/health.mjs'
import { writeCoverageDigest, consumeCoverageChunk, finishCoverageState, compactConsumedDigest } from '../lib/coverage.mjs'

const now = new Date('2001-01-02T12:00:00')
const normalized = path => String(path).replaceAll('\\','/')

test('both empty-Study precheck paths propagate the injected clock into an adopted projection', async () => {
 for (const context of [false,true]) {
  const w=fakeWorld();const goal=join(w.home,'goals/learn/GOAL.md')
  mkdirSync(join(w.home,'goals/learn'),{recursive:true})
  writeFileSync(goal,'---\ntitle: Fixture learning\nkind: learning\nquiz: off\n---\n')
  updateState(w.home,s=>({...s,research:{schema:1,enabled:false,records:{}},goals:{learn:{status:'active',kind:'learning',files:true}}}),w.env)
  changeTopics(w.home,[{slug:'learn',id:'actors',revision:0,topic:'Actors',band:'learning',last_evidence:'An observation [chat:fixture 2001-01-01]',next_review:'2001-01-10',prompts:['Explain isolation.','Give an example.']}],w.env,now)
  const owner='# Owner adopted this projection\n';writeFileSync(join(w.home,'goals/STUDYING.md'),owner)
  const chats=context ? [{id:'chat-context',title:'Fixture',lastActivityAt:now.getTime()-1000}] : []
  if(context) {
   const dir=claudeProjectDir(w.home,w.env);mkdirSync(dir,{recursive:true})
   writeFileSync(join(dir,'chat-context.jsonl'),JSON.stringify({type:'user',timestamp:new Date(now.getTime()-1000).toISOString(),message:{content:'<system-reminder>Context only.</system-reminder>'}})+'\n')
  }
  // The learning goal becomes available after the precheck input snapshot.
  // Publication must use the same injected clock when it adopts owner text.
  const read=fs.readFileSync,link=fsOps.link;let hidden=true,observed=false
  fs.readFileSync=(path,...args)=>{if(path===goal && hidden){observed=true;throw Object.assign(new Error('not available yet'),{code:'ENOENT'})}return read(path,...args)}
  fsOps.link=(from,to)=>{if(observed && normalized(to).includes('/mind/state/'))hidden=false;return link(from,to)}
  syncBuiltinESMExports()
  try { await runPrecheck({...w,orca:fakeOrca({chats}),job:'study',now}) }
  finally {fs.readFileSync=read;fsOps.link=link;syncBuiltinESMExports()}
  assert.equal(observed,true)
  const proposed=readState(w.home,w.env).learningTopics.proposed
  assert.ok(proposed)
  assert.match(readFileSync(join(w.home,proposed),'utf8'),/updated 2001-01-02/)
  assert.equal(readFileSync(join(w.home,'goals/STUDYING.md'),'utf8'),owner)
 }
})

test('dropping an orphan recovery preserves loss health for its affected job', async () => {
 const w=fakeWorld()
 updateState(w.home,s=>({...s,coverage:{sources:{},recovery:{gone:{chat:'gone',onlyJob:'dream',at:now.getTime(),observedAt:now.getTime()}}}}),w.env)
 await runPrecheck({...w,orca:fakeOrca(),job:'dream',now})
 const state=readState(w.home,w.env)
 assert.deepEqual(state.coverage.recovery,{})
 assert.equal(state.coverage.retention.evictedMessages,1)
 assert.equal(state.coverage.retention.at,now.getTime())
 assert.deepEqual(state.coverage.retention.jobs,['dream'])
 assert.equal(jobHealth(w.home,'dream',null,w.env,now.getTime()).status,'history_gap')
 assert.notEqual(jobHealth(w.home,'study',null,w.env,now.getTime())?.status,'history_gap')
})

test('Claude recovery checks candidate eligibility without parsing unrelated transcripts', async () => {
 const w=fakeWorld();const dir=claudeProjectDir(w.home,w.env);mkdirSync(dir,{recursive:true})
 writeFileSync(join(dir,'automation.jsonl'),[JSON.stringify({type:'custom-title',customTitle:'orca-goals: dream run 1'}),JSON.stringify({type:'user',timestamp:now.toISOString(),message:{content:'Run the dream job.'}})].join('\n'))
 writeFileSync(join(dir,'empty.jsonl'),'')
 const unrelated=join(dir,'unrelated.jsonl');writeFileSync(unrelated,'not JSON\n'.repeat(100000))
 updateState(w.home,s=>({...s,coverage:{sources:{},recovery:Object.fromEntries(['automation','empty'].map(chat=>[chat,{chat,onlyJob:'dream',at:now.getTime()}]))}}),w.env)
 const read=fs.readFileSync;let unrelatedReads=0
 fs.readFileSync=(path,...args)=>{if(path===unrelated)unrelatedReads++;return read(path,...args)};syncBuiltinESMExports()
 try {const result=await runPrecheck({...w,orca:fakeOrca(),job:'dream',now});assert.equal(result.run,false)}
 finally {fs.readFileSync=read;syncBuiltinESMExports()}
 assert.equal(unrelatedReads,0)
 const state=readState(w.home,w.env)
 assert.deepEqual(state.coverage.recovery,{})
 assert.equal(state.coverage.retention.evictedMessages,2)
})

test('consumed compaction rechecks the digest after source verification', () => {
 const w=fakeWorld();const sessions=[{id:'chat-fixture',lastActivityAt:now.getTime(),messages:[{role:'user',text:'Synthetic source text. '.repeat(3000)}]}]
 const d=writeCoverageDigest(w.home,'dream',0,{sessions,now,env:w.env,name:'dream'})
 const batch=readState(w.home,w.env).coverage.batches[d.coverage]
 for(const c of batch.chunks)consumeCoverageChunk(w.home,'dream',batch.id,c.id,w.env)
 updateState(w.home,s=>finishCoverageState(s,'dream',batch.id).state,w.env)
 const path=join(w.home,d.rel),newDigest='# A newer batch at the same dated path\n'
 const read=fs.readFileSync;let raced=false
 fs.readFileSync=(file,...args)=>{if(!raced && normalized(file).includes('/mind/coverage/sources/')){raced=true;writeFileSync(path,newDigest)}return read(file,...args)};syncBuiltinESMExports()
 try {assert.equal(compactConsumedDigest(w.home,'dream',batch.id,w.env),false)}
 finally {fs.readFileSync=read;syncBuiltinESMExports()}
 assert.equal(raced,true)
 assert.equal(readFileSync(path,'utf8'),newDigest)
})
