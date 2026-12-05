import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { studyInputs } from '../lib/study-inputs.mjs'
import { fakeWorld } from './helpers.mjs'
const now=new Date('2026-12-05T03:00:00')
const topic=(over={})=>({topic:'Actors',band:'learning',last_evidence:'Owner explained isolation [chat:fixture 2026-12-04]',next_review:'2026-12-08',prompts:['Explain isolation.','Give an example.'],...over})
function world() {
 const w=fakeWorld(); mkdirSync(join(w.home,'goals/learn'),{recursive:true})
 writeFileSync(join(w.home,'goals/learn/GOAL.md'),'---\ntitle: Fixture learning\nkind: learning\nquiz: off\n---\n# Owner learning instructions\n')
 updateState(w.home,s=>({...s,goals:{learn:{status:'active',kind:'learning',files:true,title:'Fixture learning',item:1}}}),w.env)
 const tools=(session={})=>Object.fromEntries(allTools({...w,clock:()=>now,session}).map(t=>[t.name,t.handler]))
 return {...w,tools,t:tools()}
}
function legacy(w) {
 const md='# Studying\n\n## Fixture learning (`goals/learn`)\n\n### Actors\n\n- Mastery: learning\n- Last evidence: Owner explained isolation [chat:fixture 2026-12-04]\n- Next review: 2026-12-08\n- Retrieval prompts:\n  1. Explain isolation.\n  2. Give an example.\n\n### Tasks\n\n- Mastery: solid\n- Last evidence: Owner implemented cancellation [item:42]\n- Next review: 2026-12-09\n- Retrieval prompts:\n  1. Explain cancellation.\n  2. Show cleanup.\n'
 writeFileSync(join(w.home,'goals/STUDYING.md'),md);return md
}
test('legacy topic migration preserves evidence, dates and prompts, with omitted topics retained',()=>{
 const w=world(); const original=legacy(w)
 w.t.study_write({goals:[{slug:'learn',topics:[topic()]}]})
 const topics=w.t.topic_read({slug:'learn'}).topics
 assert.equal(topics.length,2); const tasks=topics.find(t=>t.id==='tasks')
 assert.equal(tasks.band,'solid');assert.equal(tasks.nextReview,'2026-12-09');assert.equal(tasks.lastEvidence,'Owner implemented cancellation [item:42]');assert.deepEqual(tasks.prompts,['Explain cancellation.','Show cleanup.'])
 assert.equal(tasks.evidence.length,1)
 const dir=join(w.home,'goals/hidden_files/learning'); assert.ok(readdirSync(dir).some(f=>readFileSync(join(dir,f),'utf8')===original))
 w.t.study_write({goals:[]}); assert.equal(w.t.topic_read({slug:'learn'}).topics.length,2)
})
test('revisioned updates retain evidence and reject a stale writer and stale archive',()=>{
 const w=world();const first=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
 const second=w.t.topic_upsert({slug:'learn',id:'actors',revision:first.revision,last_evidence:'Owner implemented an actor [chat:new 2026-12-05]',evidence_type:'owner-performance'})
 assert.throws(()=>w.tools().topic_upsert({slug:'learn',id:'actors',revision:first.revision,last_evidence:'Old text [chat:old]'}),/revision|stale/)
 assert.throws(()=>w.t.topic_archive({slug:'learn',id:'actors',revision:first.revision,reason:'Old plan'}),/revision|stale/)
 assert.equal(w.t.topic_read({slug:'learn'}).topics[0].evidence.length,2)
 w.t.topic_archive({slug:'learn',id:'actors',revision:second.revision,reason:'Explicitly archived.'})
 assert.equal(w.t.topic_read({slug:'learn'}).topics.length,0)
 assert.equal(w.t.topic_read({slug:'learn',include_archived:true}).topics[0].status,'archived')
 w.t.study_write({goals:[{slug:'learn',topics:[topic()]}]}); assert.equal(w.t.topic_read({slug:'learn'}).topics.length,0)
})
test('prerequisites reject missing refs and cycles and show an archived prerequisite',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'tasks',revision:0,...topic({topic:'Tasks'}),prerequisites:['missing']}),/prerequisite/)
 w.t.topic_upsert({slug:'learn',id:'tasks',revision:0,...topic({topic:'Tasks'}),prerequisites:['actors']})
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,prerequisites:['tasks']}),/cycle/)
 w.t.topic_archive({slug:'learn',id:'actors',revision:a.revision,reason:'Retired topic'})
 assert.match(w.t.topic_read({slug:'learn'}).issues.join(' '),/archived prerequisite/)
})
test('misconception resolution requires new cited owner evidence and retains its history',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic(),misconceptions:[{id:'thread',text:'An actor always owns a thread.',evidence:'Owner said it [chat:misconception]',status:'open'}]})
 const resolve=evidence=>({slug:'learn',id:'actors',revision:a.revision,misconceptions:[{id:'thread',status:'resolved',resolution_evidence:evidence}]})
 assert.throws(()=>w.t.topic_upsert(resolve('Owner said it [chat:misconception]')),/new.*evidence/)
 assert.throws(()=>w.t.topic_upsert(resolve('Uncited correction')),/cit/)
 assert.throws(()=>w.t.topic_upsert({...resolve('Rephrased same source [chat:misconception]'),evidence_type:'owner-performance'}),/new.*evidence/)
 w.t.topic_upsert({...resolve('Owner explained executor hopping [chat:answer]'),evidence_type:'owner-performance'})
 const m=w.t.topic_read({slug:'learn'}).topics[0].misconceptions[0]
 assert.equal(m.status,'resolved');assert.match(m.evidence,/misconception/);assert.match(m.resolutionEvidence,/answer/)
})
test('reading a paper cannot promote mastery and unchanged evidence cannot move an overdue review',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic({next_review:'2026-12-05'})})
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,band:'mastered',last_evidence:'Bot read a paper [digest:2026-12-05]',evidence_type:'research'}),/mastery|performance/)
 assert.throws(()=>w.t.study_write({goals:[{slug:'learn',topics:[topic({band:'mastered',last_evidence:'Bot read a paper [digest:2026-12-05]'})]}]}),/mastery|performance/)
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,next_review:'2026-12-09'}),/new evidence/)
 assert.ok(studyInputs(w.home,w.env,now).due)
})
test('paused or deleted goals retain topics but cannot appear in active review or accept writes',()=>{
 const w=world();w.t.topic_upsert({slug:'learn',revision:0,...topic()});const before=readFileSync(join(w.home,'goals/learn/GOAL.md'),'utf8')
 updateState(w.home,s=>({...s,goals:{learn:{...s.goals.learn,status:'paused'}}}),w.env)
 assert.equal(studyInputs(w.home,w.env,now).topics.size,0)
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'other',revision:0,...topic()}),/active learning/)
 updateState(w.home,s=>({...s,goals:{learn:{...s.goals.learn,status:'active'}}}),w.env);unlinkSync(join(w.home,'goals/learn/GOAL.md'))
 assert.equal(studyInputs(w.home,w.env,now).topics.size,0)
 assert.equal(w.t.topic_read({slug:'learn',include_archived:true}).topics.length,1)
 assert.match(before,/quiz: off/)
})
test('legacy calls merge concurrent evidence instead of replacing a topic ledger',()=>{
 const w=world();w.t.study_write({goals:[{slug:'learn',topics:[topic()]}]})
 const a=w.t.topic_read({slug:'learn'}).topics[0]
 w.t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,last_evidence:'Owner demonstrated suspension [chat:new 2026-12-05]'})
 w.tools().study_write({goals:[{slug:'learn',topics:[topic()]}]})
 const after=w.t.topic_read({slug:'learn'}).topics[0]
 assert.match(after.lastEvidence,/chat:new/);assert.equal(after.evidence.length,2)
})
test('owner-edited or deleted learning projection is preserved and publication can recover',()=>{
 const w=world();w.t.topic_upsert({slug:'learn',revision:0,...topic()})
 const path=join(w.home,'goals/STUDYING.md');writeFileSync(path,'# Owner learning correction\n')
 const a=w.t.topic_read({slug:'learn'}).topics[0]
 const saved=w.t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,last_evidence:'Owner answered correctly [chat:answer 2026-12-05]'})
 assert.equal(readFileSync(path,'utf8'),'# Owner learning correction\n');assert.ok(saved.proposed)
 unlinkSync(path);w.t.study_write({goals:[]});assert.throws(()=>readFileSync(path,'utf8'),/ENOENT/)
})

test('mastery needs a new performance observation and stable ids survive topic renaming',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,band:'mastered',evidence_type:'owner-performance'}),/new.*evidence/)
 const b=w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,topic:'Actor isolation',band:'mastered',evidence_type:'owner-performance',last_evidence:'Owner independently solved an isolation bug [chat:answer 2026-12-05]'})
 const current=w.t.topic_read({slug:'learn'}).topics[0]
 assert.equal(current.id,'actors');assert.equal(current.topic,'Actor isolation');assert.equal(current.band,'mastered');assert.equal(current.evidence.length,2)
 assert.equal(b.revision,a.revision+1)
})
test('projection crash recovery and overlapping writers retain the newest durable topic',async()=>{
 const { fsOps }=await import('../lib/platform.mjs');const w=world();const rename=fsOps.rename;let crash=true
 fsOps.rename=(from,to)=>{if(crash && String(to).endsWith('/goals/STUDYING.md')) {crash=false;throw new Error('projection crash')}return rename(from,to)}
 try {assert.throws(()=>w.t.topic_upsert({slug:'learn',revision:0,...topic()}),/projection crash/)} finally {fsOps.rename=rename}
 w.t.study_write({goals:[]});assert.match(readFileSync(join(w.home,'goals/STUDYING.md'),'utf8'),/### Actors/)
 const a=w.t.topic_read({slug:'learn'}).topics[0];let overlap=true
 fsOps.rename=(from,to)=>{
  if(overlap && String(to).endsWith('/goals/STUDYING.md')) {overlap=false;const current=w.t.topic_read({slug:'learn'}).topics[0];w.tools().topic_upsert({slug:'learn',id:current.id,revision:current.revision,last_evidence:'Newest owner explanation [chat:newest 2026-12-05]'})}
  return rename(from,to)
 }
 try {w.t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,last_evidence:'Earlier owner explanation [chat:earlier 2026-12-05]'})} finally {fsOps.rename=rename}
 assert.match(readFileSync(join(w.home,'goals/STUDYING.md'),'utf8'),/Newest owner explanation/)
 assert.equal(w.t.topic_read({slug:'learn'}).topics[0].evidence.length,3)
})
test('topic schema failures are visible and a bounded read can page through topics',()=>{
 const w=world()
 for(let i=0;i<23;i++) w.t.topic_upsert({slug:'learn',id:`topic-${i}`,revision:0,...topic({topic:`Topic ${i}`})})
 const first=w.t.topic_read({slug:'learn',limit:20});const next=w.t.topic_read({slug:'learn',offset:first.next_offset})
 assert.equal(first.topics.length+next.topics.length,23);assert.equal(next.next_offset,null)
 assert.equal(new Set([...first.topics,...next.topics].map(t=>t.id)).size,23)
 updateState(w.home,s=>({...s,learningTopics:{...s.learningTopics,schema:2}}),w.env)
 assert.throws(()=>w.t.topic_read({slug:'learn'}),/unsupported.*schema/)
 assert.throws(()=>studyInputs(w.home,w.env,now),/unsupported.*schema/)
})

test('a compare-and-swap loser cannot commit a stale topic revision',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',revision:0,...topic()});let overlap=true
 const t=Object.fromEntries(allTools({...w,clock:()=>now,stateHooks:{beforeCommit(){if(overlap){overlap=false;w.t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,last_evidence:'Concurrent owner performance [chat:concurrent 2026-12-05]'})}}}}).map(t=>[t.name,t.handler]))
 assert.throws(()=>t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,last_evidence:'Late stale evidence [chat:stale]'}),/revision|stale/)
 assert.match(w.t.topic_read({slug:'learn'}).topics[0].lastEvidence,/concurrent/)
})
test('duplicate legacy headings each retain their cited evidence during import',()=>{
 const w=world();const md=legacy(w);const actors=md.slice(md.indexOf('### Actors'),md.indexOf('### Tasks'))
 writeFileSync(join(w.home,'goals/STUDYING.md'),md+'\n'+actors.replace('chat:fixture','chat:second')+'\n'+actors.replace('chat:fixture','chat:third'))
 w.t.study_write({goals:[]});const topics=w.t.topic_read({slug:'learn'}).topics
 assert.equal(topics.length,4);assert.equal(new Set(topics.map(t=>t.id)).size,4)
 assert.ok(topics.some(t=>t.lastEvidence.includes('chat:second')));assert.ok(topics.some(t=>t.lastEvidence.includes('chat:third')))
})

test('legacy topics at the existing 200-character name limit keep a stable bounded identity',()=>{
 const w=world();const name='Long topic '.repeat(18).trim();const args={goals:[{slug:'learn',topics:[topic({topic:name})]}]}
 w.t.study_write(args);const first=w.t.topic_read({slug:'learn'}).topics[0]
 w.t.study_write(args);const next=w.t.topic_read({slug:'learn'}).topics[0]
 assert.equal(first.topic,name);assert.equal(first.id,next.id);assert.ok(first.id.length<=120)
})
