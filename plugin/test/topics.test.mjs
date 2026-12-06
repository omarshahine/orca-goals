import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { studyInputs } from '../lib/study-inputs.mjs'
import { fakeWorld } from './helpers.mjs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
// Calendar fixtures use local noon; exact event-ordering tests supply UTC clocks.
const now=new Date(2026,11,5,12)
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
test('overflow updates read each sealed evidence slice only once per transform', () => {
 const w=world();let revision=0
 for(let i=0;i<151;i++) {
  const saved=w.t.topic_upsert({slug:'learn',id:'actors',revision,...topic({last_evidence:`Observation ${i} [chat:fixture message=${i} 2026-12-04]`})})
  revision=saved.revision
 }
 const original=fs.readFileSync;let reads=0
 fs.readFileSync=(path,...args)=>{if(String(path).endsWith('.evidence.json'))reads++;return original(path,...args)}
 syncBuiltinESMExports()
 try {
  w.t.topic_upsert({slug:'learn',id:'actors',revision,last_evidence:'Observation 152 [chat:fixture message=152 2026-12-04]'})
 } finally {fs.readFileSync=original;syncBuiltinESMExports()}
 assert.equal(reads,1)
})
test('legacy topic migration preserves evidence, dates and prompts, with omitted topics retained',()=>{
 const w=world(); const original=legacy(w)
 w.t.study_write({goals:[{slug:'learn',topics:[topic()]}]})
 const topics=w.t.topic_read({slug:'learn'}).topics
 assert.equal(topics.length,2); const tasks=topics.find(t=>t.topic==='Tasks')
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
 w.t.topic_upsert({...resolve('Owner explained executor hopping [chat:answer 2026-12-05]'),evidence_type:'owner-performance'})
 const m=w.t.topic_read({slug:'learn'}).topics[0].misconceptions[0]
 assert.equal(m.status,'resolved');assert.match(m.evidence,/misconception/);assert.match(m.resolutionEvidence,/answer/)
})
test('reading a paper cannot promote mastery and unchanged evidence cannot move an overdue review',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic({next_review:'2026-12-05'})})
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,band:'mastered',last_evidence:'Bot read a paper [digest:2026-12-05]',evidence_type:'research'}),/mastery|performance/)
 const held=w.t.study_write({goals:[{slug:'learn',topics:[topic({band:'mastered',last_evidence:'Bot read a paper [digest:2026-12-05]',next_review:'2026-12-05'})]}]});assert.match(held.warnings.join(' '),/mastery|performance/);assert.equal(w.t.topic_read({slug:'learn'}).topics[0].band,'learning')
 const revision=w.t.topic_read({slug:'learn'}).topics[0].revision
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:revision,next_review:'2026-12-09'}),/new evidence/)
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:revision,last_evidence:'Same event reworded [chat:fixture 2026-12-04]',next_review:'2026-12-09'}),/new evidence/)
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
 unlinkSync(path);w.t.study_write({goals:[]});assert.throws(()=>readFileSync(path,'utf8'),/ENOENT/);w.t.study_write({goals:[]});assert.match(readFileSync(path,'utf8'),/### Actors/)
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
 try {assert.match(w.t.topic_upsert({slug:'learn',revision:0,...topic()}).publication_warning,/projection crash/)} finally {fsOps.rename=rename}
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

test('owner projection edits and deletion recover after adoption with archived owner text',async()=>{
 const {jobHealth}=await import('../lib/health.mjs');const w=world();w.t.topic_upsert({slug:'learn',revision:0,...topic()})
 const path=join(w.home,'goals/STUDYING.md');const owner='# Owner correction to retain\n';writeFileSync(path,owner)
 assert.ok(w.t.study_write({goals:[]}).proposed)
 assert.ok(readState(w.home,w.env).learningTopics.proposed)
 assert.equal(jobHealth(w.home,'study',null,w.env).status,'blocked')
 const archived=readState(w.home,w.env).learningTopics.ownerArchive;unlinkSync(join(w.home,archived))
 const {fsOps}=await import('../lib/platform.mjs');const rename=fsOps.rename
 fsOps.rename=(from,to)=>{if(String(to).endsWith('/goals/STUDYING.md'))throw new Error('owner replacement interrupted');return rename(from,to)}
 try {assert.match(w.t.study_write({goals:[]}).publication_warning,/owner replacement interrupted/)} finally {fsOps.rename=rename}
 assert.equal(readFileSync(path,'utf8'),owner);unlinkSync(join(w.home,archived))
 w.t.study_write({goals:[]});assert.match(readFileSync(path,'utf8'),/### Actors/)
 assert.equal(readState(w.home,w.env).studyPublicationError,null)
 const dir=join(w.home,'goals/hidden_files/learning');assert.ok(readdirSync(dir).some(f=>f.endsWith('.owner.md') && readFileSync(join(dir,f),'utf8')===owner))
 unlinkSync(path);assert.ok(w.t.study_write({goals:[]}).proposed);w.t.study_write({goals:[]});assert.match(readFileSync(path,'utf8'),/### Actors/)
})
test('legacy mastery promotions use the same owner-performance rule as topic deltas',()=>{
 for(const source of ['Bot summarized a language proposal [run:study 2026-12-05]','Bot read a paper [digest:2026-12-05]']) for(const kind of [undefined,'owner-report']) {
  const w=world();const held=w.t.study_write({goals:[{slug:'learn',topics:[topic({band:'mastered',last_evidence:source,evidence_type:kind})]}]});assert.match(held.warnings.join(' '),/performance|mastery/);assert.equal(w.t.topic_read({slug:'learn'}).topics[0].band,'new')
 }
 const w=world();w.t.study_write({goals:[{slug:'learn',topics:[topic({band:'mastered',evidence_type:'owner-performance'})]}]})
 const a=w.t.topic_read({slug:'learn'}).topics[0]
 assert.doesNotThrow(()=>w.t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,band:'solid'}))
})
test('legacy case and spacing changes keep identity and stale snapshots keep newer prompts',()=>{
 const w=world();w.t.study_write({goals:[{slug:'learn',topics:[topic()]}]})
 assert.doesNotThrow(()=>w.t.study_write({goals:[{slug:'learn',topics:[topic({topic:' actors  '})]}]}))
 const a=w.t.topic_read({slug:'learn'}).topics[0]
 w.t.topic_upsert({slug:'learn',id:'basics',revision:0,...topic({topic:'Basics'})})
 w.t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,prerequisites:['basics'],last_evidence:'New performance [chat:new 2026-12-05]',prompts:['New first?','New second?']})
 w.tools().study_write({goals:[{slug:'learn',topics:[topic({band:'mastered'})]}]})
 assert.equal(w.t.topic_read({slug:'learn'}).topics[0].band,'learning')
 assert.deepEqual(w.t.topic_read({slug:'learn'}).topics[0].prompts,['New first?','New second?'])
 assert.deepEqual(w.t.topic_read({slug:'learn'}).topics[0].prerequisites,['basics'])
})
test('a publication failure returns the committed topic revision and a warning',async()=>{
 const {fsOps}=await import('../lib/platform.mjs');const w=world();const rename=fsOps.rename
 fsOps.rename=(from,to)=>{if(String(to).endsWith('/goals/STUDYING.md'))throw new Error('projection unavailable');return rename(from,to)}
 let saved
 try {saved=w.t.topic_upsert({slug:'learn',revision:0,...topic()})} finally {fsOps.rename=rename}
 assert.equal(saved.revision,1);assert.match(saved.publication_warning,/projection unavailable/)
 w.t.study_write({goals:[]});assert.match(readFileSync(join(w.home,'goals/STUDYING.md'),'utf8'),/### Actors/)
})

test('empty Study preserves owner text, migrates legacy history and keeps an empty ledger projection stable',async()=>{
 const {runPrecheck}=await import('../lib/precheck.mjs');const {fakeOrca}=await import('./helpers.mjs')
 for(const mode of ['missing','legacy','owner','ledger']) {
  const w=world();const path=join(w.home,'goals/STUDYING.md')
  if(mode==='legacy') {const md=legacy(w);writeFileSync(path,'<!-- Written by orca-goals (study_write). -->\n'+md)}
  if(mode==='owner') writeFileSync(path,'# Owner text\n')
  if(mode==='ledger') w.t.topic_upsert({slug:'learn',revision:0,...topic()})
  updateState(w.home,s=>({...s,goals:{learn:{...s.goals.learn,status:'paused'}}}),w.env)
  const orca=fakeOrca();const result=await runPrecheck({...w,orca,job:'study',now})
  assert.equal(result.run,false);const before=readFileSync(path,'utf8')
  if(mode==='owner') assert.equal(before,'# Owner text\n');else assert.match(before,/No active learning goals/)
  if(mode==='legacy') assert.equal(w.t.topic_read({slug:'learn',include_archived:true}).topics.length,2)
  assert.equal((await runPrecheck({...w,orca,job:'study',now:new Date('2026-12-06T03:00:00')})).run,false)
  assert.equal(readFileSync(path,'utf8'),before)
 }
})
test('a stale generated projection after a crash is repaired without a false owner conflict',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',revision:0,...topic()});const path=join(w.home,'goals/STUDYING.md');const old=readFileSync(path,'utf8')
 w.t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,last_evidence:'Newest owner performance [chat:newest 2026-12-05]'})
 writeFileSync(path,old)
 const result=w.t.study_write({goals:[]});assert.equal(result.proposed,undefined)
 assert.match(readFileSync(path,'utf8'),/Newest owner performance/);assert.equal(readState(w.home,w.env).studyPublicationError,null)
})
test('normalized misconception restatements and publication failure after archive preserve committed results',async()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',revision:0,...topic(),misconceptions:[{id:'thread',text:'Actor owns a thread.',evidence:'Owner said this [chat:claim]',status:'open'}]})
 const b=w.t.topic_upsert({slug:'learn',id:a.id,revision:a.revision,misconceptions:[{id:'thread',text:'actor  owns a thread.  ',evidence:'Owner said this [chat:claim]  ',status:'open'}]})
 const {fsOps}=await import('../lib/platform.mjs');const rename=fsOps.rename
 fsOps.rename=(from,to)=>{if(String(to).endsWith('/goals/STUDYING.md'))throw new Error('archive projection failure');return rename(from,to)}
 let saved
 try {saved=w.t.topic_archive({slug:'learn',id:a.id,revision:b.revision,reason:'Retired topic'})} finally {fsOps.rename=rename}
 assert.equal(saved.status,'archived');assert.match(saved.publication_warning,/archive projection failure/)
 assert.equal(w.t.topic_read({slug:'learn',include_archived:true}).topics[0].revision,saved.revision)
})

test('all accepted topic names have unique reachable ids and original-name lookup',()=>{
 const names=['文法','語彙','C','C++','C#','A!','A?','Long '.repeat(18)+'first','Long '.repeat(18)+'second','abc '.repeat(20),'💡'];const w=world()
 w.t.study_write({goals:[{slug:'learn',topics:names.map(name=>topic({topic:name}))}]})
 const rows=w.t.topic_read({slug:'learn',limit:25}).topics;assert.equal(rows.length,names.length);assert.equal(new Set(rows.map(t=>t.id)).size,names.length)
 for(const name of names) {const t=rows.find(t=>t.topic===name.trim());assert.match(t.id,/^[a-z0-9]+(?:-[a-z0-9]+)*$/);assert.equal(w.t.topic_read({slug:'learn',id:name}).topics.length,1);w.t.topic_upsert({slug:'learn',id:name,revision:t.revision,prompts:['Updated first?','Updated second?']})}
 const unicode=w.t.topic_read({slug:'learn',id:'文法'}).topics[0];w.t.topic_archive({slug:'learn',id:'文法',revision:unicode.revision,reason:'Explicit archive'})
})
test('imported non-ASCII and punctuation headings stay reachable by original name',()=>{
 const w=world();const md=legacy(w).replace('### Actors','### 文法').replace('### Tasks','### C++');writeFileSync(join(w.home,'goals/STUDYING.md'),md)
 w.t.study_write({goals:[]});for(const name of ['文法','C++']) {const t=w.t.topic_read({slug:'learn',id:name}).topics[0];w.t.topic_archive({slug:'learn',id:name,revision:t.revision,reason:'Archived by name'})}
})
test('mastery requires a distinct newer primary owner event, including after demotion',()=>{
 for(const legacyCall of [false,true]) {
  const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
  const promote=(source,rev)=>legacyCall ? w.t.study_write({goals:[{slug:'learn',topics:[topic({id:'actors',band:'mastered',last_evidence:source,evidence_type:'owner-performance'})]}]}) : w.t.topic_upsert({slug:'learn',id:'actors',revision:rev,band:'mastered',last_evidence:source,evidence_type:'owner-performance'})
  const reject=source=>{const row=w.t.topic_read({slug:'learn'}).topics[0];if(legacyCall){assert.ok(promote(source,row.revision).warnings.length);assert.equal(w.t.topic_read({slug:'learn'}).topics[0].band,'learning')}else assert.throws(()=>promote(source,row.revision),/new.*event|new.*evidence|owner|performance/)}
  reject('Reworded same observation [chat:fixture 2026-12-04]')
  reject('Bot result [run:study 2026-12-05] owner context [chat:new 2026-12-05]')
  reject('Journal assessment [journal:note 2026-12-05]')
  reject('Compiled summary [digest:2026-12-05]')
  const current=w.t.topic_read({slug:'learn'}).topics[0]
  const b=w.t.topic_upsert({slug:'learn',id:'actors',revision:current.revision,band:'mastered',evidence_type:'owner-performance',last_evidence:'Owner solved exercise [chat:exam 2026-12-05]'})
  w.t.topic_upsert({slug:'learn',id:'actors',revision:b.revision,band:'learning'})
  reject('Old exercise paraphrased [chat:exam 2026-12-05]')
  const next=w.t.topic_read({slug:'learn'}).topics[0]
  const later=Object.fromEntries(allTools({...w,clock:()=>new Date('2026-12-06T12:00:00Z')}).map(t=>[t.name,t.handler]))
  later.topic_upsert({slug:'learn',id:next.id,revision:next.revision,band:'mastered',evidence_type:'owner-performance',last_evidence:'New independent performance [chat:new-exam 2026-12-06]'})
 }
})
test('misconception resolution cannot launder a bot-run citation through an owner citation',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic(),misconceptions:[{id:'thread',text:'Actor owns a thread.',evidence:'Owner said it [chat:mistake]',status:'open'}]})
 for(const source of ['Bot resolved [run:study]','Bot resolved [run:study] with context [chat:owner]','Unverified authorship [journal:note]','Compiled summary [digest:2026-12-05]']) assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,evidence_type:'owner-performance',misconceptions:[{id:'thread',status:'resolved',resolution_evidence:source}]}),/owner|performance/)
})

test('learning evidence stays bounded and older citations remain in verified archives',()=>{
 const w=world();let a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
 for(let i=0;i<60;i++) a=w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,last_evidence:`Owner observation ${i} [chat:event-${i} 2026-12-05]`})
 const row=w.t.topic_read({slug:'learn'}).topics[0];assert.equal(row.evidence.length,50);assert.equal(row.evidenceArchived,11)
 const paths=row.evidenceIndex ? JSON.parse(readFileSync(join(w.home,row.evidenceIndex),'utf8')).slices : [];const archived=paths.flatMap(path=>JSON.parse(readFileSync(join(w.home,path),'utf8')).evidence)
 assert.equal(archived.length+(row.evidencePending || []).length+row.evidence.length,61);assert.ok([...archived,...(row.evidencePending || [])].some(e=>e.source.includes('chat:fixture')))
 assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,band:'mastered',evidence_type:'owner-performance',last_evidence:'Replayed archived observation [chat:fixture 2026-12-04]'}),/newer|new.*evidence/)
})
test('quiet precheck adopts an owner edit with no active learning goals and retains the archive',async()=>{
 const {runPrecheck}=await import('../lib/precheck.mjs');const {fakeOrca}=await import('./helpers.mjs');const w=world();w.t.topic_upsert({slug:'learn',revision:0,...topic()})
 const path=join(w.home,'goals/STUDYING.md');const owner='# Owner closed-goal note\n';writeFileSync(path,owner)
 updateState(w.home,s=>({...s,goals:{learn:{...s.goals.learn,status:'paused'}}}),w.env)
 const opts={...w,orca:fakeOrca(),job:'study',now};assert.equal((await runPrecheck(opts)).run,false);assert.equal(readFileSync(path,'utf8'),owner)
 assert.equal((await runPrecheck(opts)).run,false);assert.match(readFileSync(path,'utf8'),/No active learning goals/)
 const archive=readState(w.home,w.env).learningTopics.ownerArchive;assert.equal(readFileSync(join(w.home,archive),'utf8'),owner)
})

test('later turns in a persistent owner chat remain new evidence and can reschedule overdue topics',()=>{
 const w=world();const first=Object.fromEntries(allTools({...w,clock:()=>new Date('2026-12-01T12:00:00Z')}).map(t=>[t.name,t.handler]))
 first.study_write({goals:[{slug:'learn',topics:[topic({last_evidence:'First observation [chat:S1-2026-12-01 2026-12-01T10:00:00Z]',next_review:'2026-12-02'})]}]})
 const later=Object.fromEntries(allTools({...w,clock:()=>new Date('2026-12-10T12:00:00Z')}).map(t=>[t.name,t.handler]))
 later.study_write({goals:[{slug:'learn',topics:[topic({band:'solid',evidence_type:'owner-performance',last_evidence:'Later owner exercise [chat:S1-2026-12-01 2026-12-10T09:00:00Z]',next_review:'2026-12-11'})]}]})
 const row=later.topic_read({slug:'learn'}).topics[0];assert.equal(row.band,'solid');assert.equal(row.evidence.length,2);assert.equal(row.nextReview,'2026-12-11')
})
test('a rejected legacy promotion keeps evidence and the rest of the batch with an explanation',()=>{
 const w=world();const saved=w.t.study_write({goals:[{slug:'learn',topics:[topic({band:'mastered',last_evidence:'Bot summary [run:study 2026-12-05]'}),topic({topic:'Other'})]}]})
 const rows=w.t.topic_read({slug:'learn'}).topics;assert.equal(rows.length,2);assert.equal(rows.find(t=>t.topic==='Actors').band,'new');assert.equal(rows.find(t=>t.topic==='Actors').evidence.length,1);assert.match(saved.warnings.join(' '),/performance|owner/)
})
test('date-only owner evidence uses the local calendar in both western and eastern timezones',()=>{
 const original=process.env.TZ
 try {for(const tz of ['America/Los_Angeles','Asia/Tokyo']) {process.env.TZ=tz;const w=world();const t=Object.fromEntries(allTools({...w,clock:()=>new Date('2026-12-05T00:30:00+09:00')}).map(t=>[t.name,t.handler]));const date=tz==='Asia/Tokyo'?'2026-12-05':'2026-12-04';t.topic_upsert({slug:'learn',revision:0,...topic({band:'mastered',last_evidence:`Owner performance [chat:today ${date}]`,evidence_type:'owner-performance'})});assert.equal(t.topic_read({slug:'learn'}).topics[0].band,'mastered')}}finally{if(original===undefined)delete process.env.TZ;else process.env.TZ=original}
})
test('archived event dedupe and archive references survive more than one evidence slice',()=>{
 const w=world();let a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
 for(let i=0;i<55;i++)a=w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,last_evidence:`Observation [chat:turn-${i} 2026-12-05]`})
 const before=w.t.topic_read({slug:'learn'}).topics[0]
 a=w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,last_evidence:'Same archived observation reworded [chat:fixture 2026-12-04]'})
 const after=w.t.topic_read({slug:'learn'}).topics[0];assert.equal(after.evidenceArchived,before.evidenceArchived);assert.equal(after.evidence.length,before.evidence.length);assert.ok(after.evidenceArchives.length<=1);assert.equal((after.evidencePending || []).length,after.evidenceArchived)
})
test('name lookup prefers an active replacement and legacy errors identify the topic',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'old',revision:0,...topic()});w.t.topic_archive({slug:'learn',id:'old',revision:a.revision,reason:'Replaced'})
 w.t.topic_upsert({slug:'learn',id:'replacement',revision:0,...topic()});assert.equal(w.t.topic_read({slug:'learn',id:'Actors'}).topics[0].id,'replacement')
 assert.throws(()=>w.t.study_write({goals:[{slug:'learn',topics:[topic({prompts:['only one']})]}]}),/learn topic 1:/)
})

test('a later precise turn after a same-day date-only observation is ordered correctly locally',()=>{
 const original=process.env.TZ
 try {process.env.TZ='Asia/Tokyo';const w=world();const tools=time=>Object.fromEntries(allTools({...w,clock:()=>new Date(time)}).map(t=>[t.name,t.handler]))
 tools('2026-12-05T00:30:00+09:00').study_write({goals:[{slug:'learn',topics:[topic({last_evidence:'Earlier today [chat:persistent 2026-12-05]',next_review:'2026-12-05'})]}]})
 const later=tools('2026-12-05T01:30:00+09:00');later.study_write({goals:[{slug:'learn',topics:[topic({band:'solid',evidence_type:'owner-performance',last_evidence:'Later precise performance [chat:persistent 2026-12-04T16:00:00Z]',next_review:'2026-12-06'})]}]})
 const row=later.topic_read({slug:'learn'}).topics[0];assert.equal(row.band,'solid');assert.equal(row.evidence.length,2);assert.equal(row.nextReview,'2026-12-06')
 }finally{if(original===undefined)delete process.env.TZ;else process.env.TZ=original}
})

test('over a thousand events keep bounded topic metadata and every read page progresses',()=>{
 const w=world();Object.assign(w.env,{ORCA_GOALS_STATE_PRUNE_AGE_MS:'0',ORCA_GOALS_STATE_TOMBSTONE_AGE_MS:'0'});let a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
 for(let i=0;i<1005;i++) a=w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,last_evidence:`Owner observation ${i} [chat:event-${i} 2026-12-05]`})
 const state=readState(w.home,w.env).learningTopics.goals.learn.topics.actors
 assert.ok(Buffer.byteLength(JSON.stringify(state))<60000);assert.ok((state.evidenceArchives || []).length<=1)
 const page=w.t.topic_read({slug:'learn'});assert.equal(page.topics.length,1);assert.equal(page.next_offset,null)
 const paths=state.evidenceIndex ? JSON.parse(readFileSync(join(w.home,state.evidenceIndex),'utf8')).slices : state.evidenceArchives
 const archived=paths.flatMap(path=>JSON.parse(readFileSync(join(w.home,path),'utf8')).evidence)
 assert.equal(archived.length+(state.evidencePending || []).length+state.evidence.length,1006)
})
test('an archived topic keeps later legacy evidence and reports where it went',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()});w.t.topic_archive({slug:'learn',id:a.id,revision:a.revision,reason:'Retired'})
 const saved=w.t.study_write({goals:[{slug:'learn',topics:[topic({last_evidence:'New owner observation [chat:later 2026-12-05]'})]}]})
 const row=w.t.topic_read({slug:'learn',include_archived:true}).topics[0];assert.equal(row.status,'archived');assert.ok(row.evidence.some(e=>e.source.includes('chat:later')));assert.match(saved.warnings.join(' '),/archived/)
 w.t.study_write({goals:[{slug:'learn',topics:[topic({last_evidence:'Additional owner detail [chat:later 2026-12-05]'})]}]})
 assert.ok(w.t.topic_read({slug:'learn',include_archived:true}).topics[0].evidence.some(e=>e.source.includes('Additional owner detail')))
})
test('an identical legacy snapshot leaves topic and ledger revisions stable',()=>{
 const w=world();const args={goals:[{slug:'learn',topics:[topic()]}]};w.t.study_write(args)
 const before=readState(w.home,w.env).learningTopics;w.t.study_write(args);const after=readState(w.home,w.env).learningTopics
 assert.equal(after.revision,before.revision);assert.deepEqual(after.goals,before.goals)
})
test('oversized legacy topic metadata cannot make topic pagination repeat its offset',()=>{
 const w=world();w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
 updateState(w.home,s=>{s.learningTopics.goals.learn.topics.actors.extra='x'.repeat(90000);return s},w.env)
 const page=w.t.topic_read({slug:'learn'});assert.equal(page.topics.length,1);assert.equal(page.next_offset,null);assert.ok(page.topics[0].limited)
})

test('misconception resolution needs a fresh primary event beyond both the claim and known history',()=>{
 const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic(),misconceptions:[{id:'thread',text:'Actor owns a thread.',evidence:'Owner misconception [chat:mistake 2026-12-04]',status:'open'}]})
 for(const source of ['Old answer [chat:old 2026-12-03]','Reused evidence [chat:fixture 2026-12-04]','Unknown date [chat:unknown]','Summary [digest:2026-12-05]']) assert.throws(()=>w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,evidence_type:'owner-performance',misconceptions:[{id:'thread',status:'resolved',resolution_evidence:source}]}),/new.*evidence|newer/)
 w.t.topic_upsert({slug:'learn',id:'actors',revision:a.revision,evidence_type:'owner-performance',misconceptions:[{id:'thread',status:'resolved',resolution_evidence:'Fresh performance [chat:answer 2026-12-05]'}]})
 assert.equal(w.t.topic_read({slug:'learn'}).topics[0].misconceptions[0].status,'resolved')
})

test('same-day date-only legacy observations retain statements and do not abort overdue batches',()=>{
 const w=world();w.t.study_write({goals:[{slug:'learn',topics:[topic({last_evidence:'First observation [chat:persistent 2026-12-05]',next_review:'2026-12-05'})]}]})
 const args={goals:[{slug:'learn',topics:[topic({last_evidence:'Second observation [chat:persistent 2026-12-05]'}),topic({topic:'Other'})]}]}
 const saved=w.t.study_write(args);const row=w.t.topic_read({slug:'learn',id:'Actors'}).topics[0]
 assert.equal(row.nextReview,'2026-12-05');assert.ok(row.evidence.some(e=>e.source.includes('Second observation')));assert.match(saved.warnings.join(' '),/date-only/)
 assert.equal(w.t.topic_read({slug:'learn'}).topics.length,2)
 assert.doesNotThrow(()=>w.t.study_write(args))
})
test('missing and damaged slices isolate one legacy topic, expose health and recover on retry',async()=>{
 const {jobHealth}=await import('../lib/health.mjs')
 for(const damage of ['missing','json','shape']) {
  const w=world();const a=w.t.topic_upsert({slug:'learn',id:'actors',revision:0,...topic()})
  const dir=join(w.home,'goals/hidden_files/learning');mkdirSync(dir,{recursive:true})
  const slice='goals/hidden_files/learning/fixture-slice.json';const index='goals/hidden_files/learning/fixture-index.json'
  const valid=JSON.stringify({schema:1,evidence:[{source:'Archived observation [chat:archived 2026-12-03]'}]})
  writeFileSync(join(w.home,index),JSON.stringify({schema:1,slices:[slice]}))
  if(damage!=='missing')writeFileSync(join(w.home,slice),damage==='json'?'not json':'{}')
  updateState(w.home,s=>{s.learningTopics.goals.learn.topics.actors.evidenceIndex=index;return s},w.env)
  const saved=w.t.study_write({goals:[{slug:'learn',topics:[topic({id:'actors',last_evidence:'New observation [chat:new 2026-12-05]'}),topic({topic:'Other'})]}]})
  assert.match(saved.warnings.join(' '),/actors.*archive|archive.*actors/);assert.equal(w.t.topic_read({slug:'learn',id:'actors'}).topics[0].revision,a.revision)
  assert.equal(w.t.topic_read({slug:'learn'}).topics.length,2);assert.equal(jobHealth(w.home,'study',null,w.env).status,'source_failure')
  writeFileSync(join(w.home,slice),valid)
  w.t.study_write({goals:[{slug:'learn',topics:[topic({id:'actors',last_evidence:'New observation [chat:new 2026-12-05]'})]}]})
  assert.equal(Object.keys(readState(w.home,w.env).learningArchiveErrors || {}).length,0);assert.notEqual(jobHealth(w.home,'study',null,w.env)?.status,'source_failure')
  assert.ok(w.t.topic_read({slug:'learn',id:'actors'}).topics[0].evidence.some(e=>e.source.includes('chat:new')))
 }
})


test('renaming a migrated overdue topic preserves its identity and reschedule guard', () => {
 const w = world()
 legacy(w)
 w.t.study_write({ goals: [] })
 const prior = w.t.topic_read({ slug: 'learn' }).topics.find(t => t.topic === 'Actors')
 const overdue = w.t.topic_upsert({ slug: 'learn', id: prior.id, revision: prior.revision, next_review: '2026-12-05' })
 const renamed = w.t.topic_upsert({ slug: 'learn', id: prior.id, revision: overdue.revision, topic: 'Actor isolation' })
 const current = w.t.topic_read({ slug: 'learn' }).topics.find(t => t.id === prior.id)
 assert.equal(current.topic, 'Actor isolation')
 assert.equal(current.nextReview, '2026-12-05')
 assert.deepEqual(current.evidence, prior.evidence)
 assert.throws(() => w.t.topic_upsert({ slug: 'learn', id: current.id, revision: renamed.revision, next_review: '2026-12-10' }), /new evidence/)
})
