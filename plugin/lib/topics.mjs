import { validationError } from './validation.mjs'
// Durable learning evidence. A research result is not evidence of owner mastery.
import { isDeepStrictEqual } from 'node:util'
import { resolveWritable } from './guard.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readText, writeInHome } from './files.mjs'
import { readState, updateState } from './state.mjs'
import { archiveProjection } from './projection.mjs'
import { localDate } from './paths.mjs'
import { listGoals, slugify } from './tools/goals.mjs'
export const BANDS = ['new','learning','solid','mastered']
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CITE = /\[(chat|item|memory|digest|journal|run):[^\]\s][^\]]*\]/
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const normalName = name => String(name).normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase()
export const topicId = name => `${slugify(normalName(name)).replace(/-+$/,'') || 'topic'}-${hash(normalName(name)).slice(0,12)}`
export function findTopic(topics,key,nameOnly=false) {
 if(!nameOnly && Object.hasOwn(topics,key)) return topics[key]
 const all=Object.values(topics).filter(t=>normalName(t.topic)===normalName(key))
 const active=all.filter(t=>t.status==='active');const matches=active.length ? active : all
 if(matches.length>1) throw validationError('ambiguous topic name; use its stable id')
 return matches[0] || null
}
function eventOf(source) {
 const citation=CITE.exec(source)?.[0]; if(!citation) return null
 const [,kind,ref]=/^\[([^:]+):([^\s\]]+)/.exec(citation)
 const metadata=citation.slice(citation.indexOf(ref)+ref.length,-1)
 const stamp=/\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?/.exec(metadata)?.[0] || (kind==='digest' && validDate(ref) ? ref : null)
 const dateOnly=stamp?.length===10
 const day=stamp?.slice(0,10)
 const at=stamp && validDate(day) && Number.isFinite(Date.parse(stamp)) ? dateOnly ? new Date(`${day}T23:59:59.999`).getTime() : Date.parse(stamp) : null
 const message=/\b(?:message|turn)(?:_id)?[=:]([^\s\]]+)/.exec(citation)?.[1]
 const fine=message || /(?:#|:message:|:turn:)/.test(ref)
 return {id:`${kind}:${ref}${message ? `#${message}` : fine ? '' : `@${stamp || 'undated'}`}`,at,day,dateOnly,owner:['chat','item'].includes(kind)}
}
const rel = 'goals/STUDYING.md'
const one = (value, name, max = 2000) => { if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw validationError(`${name} is required and must be bounded text`); return value.trim().replace(/\s*\n+\s*/g,' ') }
const cited = (value, name) => { const text = one(value,name); if (!CITE.test(text)) throw validationError(`${name} needs its source citation`); return text }
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value
const evidenceDate = value => /\d{4}-\d{2}-\d{2}/.exec(CITE.exec(value)?.[0] || '')?.[0] || null
export function activeLearning(home, env) { return listGoals(home,env).filter(g => g.kind === 'learning' && g.status === 'active' && readText(join(home,'goals',g.slug,'GOAL.md'),null) !== null) }
export function parseLearning(text) {
 const goals = {}; let slug = null; let topic = null
 for (const line of text.split('\n')) {
  if (line.startsWith('## ')) { slug = /`goals\/([a-z0-9-]+)`/.exec(line)?.[1] || null; topic = null }
  if (slug && line.startsWith('### ')) {
   const name = line.slice(4).trim(); let id = topicId(name)
   const topics = (goals[slug] ||= {}).topics ||= {}
   const root=id; let duplicate=1
   while(Object.hasOwn(topics,id)) id=`${root}-${++duplicate}`
   topic = { id, topic:name, band:'new', lastEvidence:'', nextReview:'', prompts:[], prerequisites:[], misconceptions:[], evidence:[], revision:1, status:'active', imported:true }; topics[id] = topic
  }
  if (!topic) continue
  if (line.startsWith('- Mastery: ')) topic.band = line.slice(11).trim()
  if (line.startsWith('- Last evidence: ')) { topic.lastEvidence = line.slice(17).trim(); topic.evidence = [{ id:hash(topic.lastEvidence).slice(0,20), source:topic.lastEvidence, kind:'legacy', date:evidenceDate(topic.lastEvidence) }] }
  if (line.startsWith('- Next review: ')) topic.nextReview = line.slice(15).trim()
  const prompt = /^\s+\d+\. (.+)$/.exec(line); if (prompt) topic.prompts.push(prompt[1])
 }
 return { schema:1, revision:0, goals }
}
export function learningLedger(home, env, state = readState(home,env)) {
 if (!state.learningTopics) { const original=readText(join(home,rel),null); return {...parseLearning(original || ''),baselineHash:hash(original)} }
 if (state.learningTopics.schema !== 1) throw new Error('unsupported learning topic schema')
 return state.learningTopics
}
const archiveText = (home,text,suffix,env) => archiveProjection(home,'goals/hidden_files/learning',text,suffix,env)
function evidenceArchive(home,topic,env) {
 try {
  const read=path=>{const text=readText(resolveWritable(home,path,env),null);if(text===null)throw new Error('missing file');const doc=JSON.parse(text);if(doc.schema!==1)throw new Error('unsupported archive schema');return doc}
  const slices=topic?.evidenceIndex ? read(topic.evidenceIndex).slices : topic?.evidenceArchives || (topic?.evidenceArchive ? [topic.evidenceArchive] : [])
  if(!Array.isArray(slices) || slices.some(path=>typeof path!=='string'))throw new Error('invalid slice index')
  const evidence=[...slices.flatMap(path=>{const rows=read(path).evidence;if(!Array.isArray(rows) || rows.some(e=>typeof e?.source!=='string'))throw new Error('invalid evidence slice');return rows}),...(topic?.evidencePending || [])]
  return {slices,evidence}
 } catch(error) {const failure=new Error(`learning evidence archive is unavailable: ${error.message}`);failure.code='LEARNING_ARCHIVE';throw failure}
}
export function topicIssues(topics) {
 const issues = []
 for (const t of Object.values(topics).filter(t=>t.status==='active')) for (const id of t.prerequisites) {
  if (!Object.hasOwn(topics,id)) issues.push(`${t.id}: missing prerequisite ${id}`)
  else if (topics[id].status !== 'active') issues.push(`${t.id}: archived prerequisite ${id}`)
 }
 return issues
}
function graph(topics) {
 const visiting = new Set(); const done = new Set()
 const visit = id => { if (visiting.has(id)) throw validationError('prerequisite cycle'); if(done.has(id)) return; visiting.add(id); for(const other of topics[id]?.prerequisites || []) { if(!Object.hasOwn(topics,other)) throw validationError(`missing prerequisite ${other}`); visit(other) } visiting.delete(id); done.add(id) }
 for(const id of Object.keys(topics)) visit(id)
}
function updateTopic(prior, args, now, legacy, archivedEvidence = []) {
 const today=localDate(now)
 const name = args.topic === undefined ? prior?.topic : one(args.topic,'topic',200)
 if (!name) throw validationError('topic is required')
 const id = args.id ?? prior?.id ?? topicId(name)
 if (typeof id !== 'string' || !ID.test(id) || id.length > 120) throw validationError('topic id must be kebab-case')
 if (prior?.status === 'archived' && !legacy) throw validationError('topic is archived; create a distinct topic instead')
 if (!legacy && (!Number.isInteger(args.revision) || args.revision !== (prior?.revision || 0))) throw validationError('stale topic revision; read the topic again')
 let band = args.band ?? prior?.band
 if (!BANDS.includes(band)) throw validationError(`band must be one of ${BANDS.join(', ')}`)
 const source = args.last_evidence === undefined ? prior?.lastEvidence : cited(args.last_evidence,'last_evidence')
 if (!source) throw validationError('last_evidence needs its source citation')
 const kind = args.evidence_type || 'owner-report'
 if (!['research','owner-report','owner-performance'].includes(kind)) throw validationError('invalid evidence_type')
 if(prior?.status === 'archived') {
  const seen=[...prior.evidence,...archivedEvidence].some(e=>e.source===source)
  return seen ? prior : {...prior,lastEvidence:source,evidence:[...prior.evidence,{id:hash(source).slice(0,20),source,kind,date:evidenceDate(source)}],revision:prior.revision+1}
 }
 const event=eventOf(source);const priorEvent=eventOf(prior?.lastEvidence || '')
 const sourceTime=event?.dateOnly ? Math.min(event.at ?? 0,now.getTime()) : event?.at
 const priorTime=priorEvent?.dateOnly ? Math.min(priorEvent.at ?? 0,prior?.observedAt ?? Infinity) : priorEvent?.at
 const older=legacy && sourceTime!=null && priorTime!=null && sourceTime<priorTime
 const priorEvents=[...(prior?.evidence || []),...archivedEvidence,...(prior?.misconceptions || []).flatMap(m=>[{source:m.evidence},...(m.resolutionEvidence ? [{source:m.resolutionEvidence}] : [])])].map(e=>eventOf(e.source)).filter(Boolean)
 const promotion=!older && BANDS.indexOf(band)>BANDS.indexOf(prior?.band || 'new') && BANDS.indexOf(band)>=2
 const watermark=Math.max(prior?.eventWatermark || 0,...priorEvents.map(e=>e.at || 0))
 const boundary=prior?.masteryBoundary ?? (prior ? priorTime || 0 : 0)
 let masteryWarning=null
 if(promotion && (kind !== 'owner-performance' || !event?.owner)) masteryWarning='mastery promotion requires a primary owner-performance event, not research or a bot run'
 else if(promotion && (event.at === null || (event.dateOnly ? event.day>today : event.at>now.getTime()) || event.at<=boundary || priorEvents.some(e=>e.id===event.id))) masteryWarning='mastery promotion needs new owner-performance evidence from a newer event'
 if(masteryWarning) { if(!legacy) throw validationError(masteryWarning); band=prior?.band || 'new' }
 const coarseDuplicate=legacy && event?.dateOnly && priorEvents.some(e=>e.id===event.id)
 const coarseNote=coarseDuplicate && (source!==prior?.lastEvidence || args.next_review!==prior?.nextReview || prior?.masteryWarning?.includes('date-only'))
 if(coarseNote) masteryWarning=[masteryWarning,'date-only citation cannot distinguish same-day observations; statement retained without advancing an overdue review'].filter(Boolean).join('; ')
 const evidence = [...(prior?.evidence || [])]; const evidenceId = hash(event?.id || source).slice(0,20)
 if (!priorEvents.some(e=>e.id === event?.id) || coarseDuplicate && ![...(prior?.evidence || []),...archivedEvidence].some(e=>e.source===source)) evidence.push({id:evidenceId,source,kind,date:evidenceDate(source),eventId:event?.id,eventAt:event?.at})
 const masteryBoundary = !older && prior && band !== prior.band ? promotion && !masteryWarning ? sourceTime : Math.max(prior.masteryBoundary || 0,now.getTime()) : prior?.masteryBoundary ?? (masteryWarning ? 0 : sourceTime || 0)
 // A legacy full snapshot cannot erase a later dated observation.
 const lastEvidence = older ? prior.lastEvidence : source
 let nextReview = older ? prior.nextReview : args.next_review ?? prior?.nextReview
 if (!validDate(nextReview)) throw validationError('next_review must be YYYY-MM-DD')
 if (prior?.nextReview <= today && nextReview !== prior.nextReview && (lastEvidence === prior.lastEvidence || priorEvents.some(e=>e.id === eventOf(lastEvidence)?.id))) {
  if(legacy && masteryWarning) { nextReview=prior.nextReview;masteryWarning+='; overdue review retained without a new event' }
  else throw validationError('overdue review needs new evidence before rescheduling')
 }
 if (nextReview < today && nextReview !== prior?.nextReview) throw validationError('next_review is in the past')
 const prompts = args.prompts === undefined ? prior?.prompts : args.prompts
 if (!Array.isArray(prompts) || prompts.length < 2 || prompts.length > 3) throw validationError('give two or three retrieval prompts')
 const prerequisites = args.prerequisites ?? prior?.prerequisites ?? []
 if (!Array.isArray(prerequisites) || prerequisites.length > 20 || prerequisites.some(p=>typeof p !== 'string' || !ID.test(p))) throw validationError('prerequisites must be at most 20 topic ids in this goal')
 const misconceptions = structuredClone(prior?.misconceptions || [])
 if(args.misconceptions !== undefined) {
  if(!Array.isArray(args.misconceptions) || args.misconceptions.length > 20) throw validationError('misconceptions must be a bounded list')
  for(const m of args.misconceptions) {
   if(!m || typeof m.id !== 'string' || !ID.test(m.id)) throw validationError('misconception needs a stable id')
   const old = misconceptions.find(x=>x.id === m.id)
   if(m.status === 'resolved') {
    const resolution = cited(m.resolution_evidence,'resolution_evidence')
    if(old?.status === 'resolved') { if(old.resolutionEvidence === resolution) continue; throw validationError('misconception already resolved') }
    const resolvedEvent=eventOf(resolution);const originalEvent=eventOf(old?.evidence || '')
    const originalAt=originalEvent?.at ?? old?.createdAt ?? 0
    if(!old || kind !== 'owner-performance' || !resolvedEvent?.owner || resolvedEvent.at===null || (resolvedEvent.dateOnly ? resolvedEvent.day>today : resolvedEvent.at>now.getTime()) || resolvedEvent.at<=originalAt || priorEvents.some(e=>e.id===resolvedEvent.id)) throw validationError('resolution requires new cited owner-performance evidence from a newer event')
    Object.assign(old,{status:'resolved',resolutionEvidence:resolution,resolved:today})
   } else {
    if(m.status !== undefined && m.status !== 'open') throw validationError('invalid misconception status')
    if(old) { if(m.text !== undefined && old.text.replace(/\s+/g,' ').toLowerCase() !== one(m.text,'misconception').replace(/\s+/g,' ').toLowerCase() || m.evidence !== undefined && old.evidence.replace(/\s+/g,' ') !== one(m.evidence,'misconception evidence').replace(/\s+/g,' ')) throw validationError('misconception identity already exists; retain its history'); continue }
    misconceptions.push({id:m.id,text:one(m.text,'misconception',1000),evidence:cited(m.evidence,'misconception evidence'),status:'open',created:today,createdAt:now.getTime()})
   }
  }
 }
 const next = { ...prior,id,topic:name,band:older ? prior.band : band,lastEvidence,nextReview,prompts:older ? prior.prompts : prompts.map(p=>one(p,'prompt',500)),prerequisites:older ? prior.prerequisites : [...new Set(prerequisites)],misconceptions,evidence,masteryWarning,observedAt:older ? prior.observedAt : now.getTime(),eventWatermark:Math.max(watermark,event?.at || 0),masteryBoundary,revision:(prior?.revision || 0)+1,status:'active' }
 if(legacy && prior) { const {revision:a,observedAt:b,...before}=prior;const {revision:c,observedAt:d,...after}=next;if(isDeepStrictEqual(before,after)) return prior }
 return next
}
export function changeTopics(home, requests, env, now, { legacy = false, hooks = {} } = {}) {
 let changed = []
 updateState(home,s=>{
  const ledger = learningLedger(home,env,s); const goals = structuredClone(ledger.goals)
  const active = new Set(activeLearning(home,env).map(g=>g.slug))
  changed = [];let touched=false;const archiveErrors={...(s.learningArchiveErrors || {})}
  for(const args of requests) {
   if(!active.has(args.slug)) throw validationError(`${args.slug} is not an active learning goal; Studying covers learning goals only`)
   const bucket = (goals[args.slug] ||= {topics:{}}).topics
   const lookup = args.id ?? args.topic ?? ''
   const found = findTopic(bucket,lookup,args.id === undefined)
   const id = found?.id ?? args.id ?? topicId(args.topic || '')
   if(typeof id !== 'string' || !ID.test(id) || id.length>120) throw validationError('topic id must be kebab-case')
   const prior = Object.hasOwn(bucket,id) ? bucket[id] : null
   if(prior && !args.id && normalName(prior.topic) !== normalName(args.topic)) throw validationError('topic name collides; supply its stable id or a unique id')
   try {
   let next; let oldArchive
   if(args.archive) {
    if(!prior || args.revision !== prior.revision) throw validationError('stale topic revision; read the topic again')
    next = {...prior,status:'archived',archiveReason:one(args.reason,'archive reason'),archived:localDate(now),revision:prior.revision+1}
   } else {
    oldArchive=evidenceArchive(home,prior,env)
    const archivedEvidence=oldArchive.evidence
    try { next = updateTopic(prior,{...args,id},now,legacy,archivedEvidence) } catch(error) { if(legacy) error.message=`${args.where || args.slug}: ${error.message}`;throw error }
   }
   if(next.evidence.length>50) {
    const overflow=next.evidence.slice(0,-50);oldArchive ||= evidenceArchive(home,prior,env)
    let pending=prior?.evidenceIndex ? [...(prior.evidencePending || []),...overflow] : [...oldArchive.evidence,...overflow]
    const slices=prior?.evidenceIndex ? [...oldArchive.slices] : []
    while(pending.length>=100) {
     slices.push(archiveText(home,JSON.stringify({schema:1,slug:args.slug,id,evidence:pending.slice(0,100)})+'\n','evidence.json',env));pending=pending.slice(100)
    }
    next.evidenceIndex=slices.length ? archiveText(home,JSON.stringify({schema:1,slug:args.slug,id,slices})+'\n','evidence-index.json',env) : null
    next.evidenceArchives=next.evidenceIndex ? [next.evidenceIndex] : []
    next.evidenceArchive=next.evidenceIndex
    next.evidencePending=pending
    next.evidenceArchived=(prior?.evidenceArchived || 0)+overflow.length
    next.evidence=next.evidence.slice(-50)
   }
   if(!isDeepStrictEqual(prior,next)) touched=true
   const warning=legacy && next.status==='archived' ? 'topic is archived; cited evidence was retained on the archived record; create a distinct topic to resume active learning' : next.masteryWarning
   bucket[id] = next; changed.push({id:next.id,slug:args.slug,revision:next.revision,status:next.status,...(warning ? {warning} : {})})
   if(!args.archive)delete archiveErrors[`${args.slug}:${id}`]
   } catch(error) {
    if(!legacy || error.code!=='LEARNING_ARCHIVE')throw error
    const warning=`${args.where || args.slug} (${id}): topic update skipped; ${error.message}; repair the archive and retry this topic`
    archiveErrors[`${args.slug}:${id}`]=warning
    changed.push({id,slug:args.slug,revision:prior?.revision || 0,status:'archive_unavailable',warning})
   }
  }
  for(const group of Object.values(goals)) graph(group.topics)
  if(!s.learningTopics) {
   const original = readText(join(home,rel),null)
   if(original !== null) archiveText(home,original,'legacy.md',env)
  }
  if(s.learningTopics && !touched && isDeepStrictEqual(archiveErrors,s.learningArchiveErrors || {})) return s
  return {...s,learningArchiveErrors:archiveErrors,learningTopics:{...ledger,goals,revision:ledger.revision+(touched || !s.learningTopics ? 1 : 0)}}
 },env,hooks)
 return changed
}
export function renderStudying(goals, entries, date) {
 const out = ['<!-- Written by orca-goals (study_write, topic_upsert). Learning topics are durable; use topic tools to edit. -->','# Studying','',`The owner's learning state, updated ${date}. Retrieval prompts stay in this file.`,'']
 if(!goals.length) out.push('No active learning goals.','')
 for(const g of goals) {
  out.push(`## ${g.title} (\`goals/${g.slug}\`)`,'')
  for(const issue of g.topicIssues || []) out.push(`- Learning warning: ${issue}`)
  const topics = entries.get(g.slug) || []
  if(!topics.length) out.push('No topics yet.','')
  for(const t of topics) {
   out.push(`### ${t.topic}`,'',`- Topic id: ${t.id || slugify(t.topic)}; revision: ${t.revision || 1}`,`- Mastery: ${t.band}`,`- Last evidence: ${t.lastEvidence}`,`- Next review: ${t.nextReview}`)
   if(t.masteryWarning) out.push(`- Mastery assessment held: ${t.masteryWarning}`)
   if(t.prerequisites?.length) out.push(`- Prerequisites: ${t.prerequisites.join(', ')}`)
   for(const m of t.misconceptions || []) out.push(`- Misconception (${m.status}): ${m.text} ${m.evidence}${m.resolutionEvidence ? `; resolved: ${m.resolutionEvidence}` : ''}`)
   out.push('- Retrieval prompts:',...t.prompts.map((p,i)=>`  ${i+1}. ${p}`),'')
  }
 }
 return out.join('\n')
}
export function publishLearning(home, env, now) {
 const written = new Set()
 for(let attempt=0;attempt<25;attempt++) {
  const state=readState(home,env); const r=learningLedger(home,env,state)
  const goals=activeLearning(home,env).map(g=>({...g,topicIssues:topicIssues(r.goals[g.slug]?.topics || {})})); const entries=new Map(goals.map(g=>[g.slug,Object.values(r.goals[g.slug]?.topics || {}).filter(t=>t.status==='active')]))
  const body=renderStudying(goals,entries,goals.length ? localDate(now) : '').replace(', updated .','.'); const current=readText(join(home,rel),null); const currentHash=hash(current); const nextHash=hash(body)
  const owned = r.projection?.hash === currentHash || r.projection?.pending === currentHash || r.projectionHashes?.includes(currentHash) || written.has(currentHash) || !r.projection && r.baselineHash === currentHash
  if(!owned) {
   const proposed=archiveText(home,body,'proposed.md',env)
   const ownerArchive=current === null ? null : archiveText(home,current,'owner.md',env)
   updateState(home,s=>({...s,studyPublicationError:'STUDYING.md was owner-edited or deleted; owner text is archived and adopted as the next publication base. A separate proposal retains the updated projection.',learningTopics:{...s.learningTopics,proposed,ownerArchive,projection:{hash:currentHash,ownerBase:current !== null}}}),env)
   return {proposed}
  }
  if(r.projection?.ownerBase && current !== null && current !== body) archiveText(home,current,'owner.md',env)
  if(!r.projection && current !== null) archiveText(home,current,'legacy.md',env)
  updateState(home,s=>s.learningTopics?.revision !== r.revision ? s : {...s,learningTopics:{...s.learningTopics,projectionHashes:[...new Set([...(s.learningTopics.projectionHashes || []),nextHash])].slice(-64),projection:{hash:currentHash,pending:nextHash,ownerBase:r.projection?.ownerBase || false}}},env)
  if(readState(home,env).learningTopics?.revision !== r.revision) continue
  if(current !== body) writeInHome(home,rel,body,env)
  written.add(nextHash)
  updateState(home,s=>s.learningTopics?.revision !== r.revision ? s : {...s,studyPublicationError:null,learningTopics:{...s.learningTopics,projection:{hash:nextHash}}},env)
  if(readState(home,env).learningTopics?.revision === r.revision) return {written:rel}
 }
 throw new Error('learning topics kept changing during publication; retry')
}
// Before 1.2.16 STUDYING.md carried quiz lines. Enroll refreshes a projection
// this plugin still owns; owner-edited or owner-adopted text is left alone.
const STUDY_COMMENT = '<!-- Written by orca-goals (study_write, topic_upsert). Learning topics are durable; use topic tools to edit. -->'
const LEGACY_POLICY = 'Retrieval prompts stay in this file. Quizzing in chat happens only for a goal whose GOAL.md says `quiz: on`, and only the owner turns it on.'
const LEGACY_INTRO = new RegExp(`^The owner's learning state(?:, updated \\d{4}-\\d{2}-\\d{2})?\\. ${LEGACY_POLICY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
// The only form the old renderer wrote without a ledger: no learning goals.
const LEGACY_EMPTY = [STUDY_COMMENT,'# Studying','',`The owner's learning state. ${LEGACY_POLICY}`,'','No active learning goals.',''].join('\n')
const legacyHeader = text => { const l = text.split('\n',4); return l[0] === STUDY_COMMENT && l[1] === '# Studying' && l[2] === '' && LEGACY_INTRO.test(l[3] ?? '') }
export function staleStudyingProjection(home, env) {
 const current = readText(join(home,rel),null)
 if (current === null || !legacyHeader(current)) return false
 const r = readState(home,env).learningTopics
 if (!r) return current === LEGACY_EMPTY
 const h = hash(current)
 if (!r.projection) return r.baselineHash === h
 return !r.projection.ownerBase && (r.projection.hash === h || r.projection.pending === h || !!r.projectionHashes?.includes(h))
}
export function refreshStudyingProjection(home, env, now) {
 if (!staleStudyingProjection(home, env)) return null
 if (!readState(home,env).learningTopics) changeTopics(home,[],env,now)
 return publishLearning(home,env,now)
}
