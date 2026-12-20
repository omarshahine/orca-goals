import { checkCoverage, existingWork, reviewSchema } from '../existing-work.mjs'
import { hasNewEvidence, retirementEvidence, requireOwnerVoice } from '../suggestion-state.mjs'
import { validationError } from '../validation.mjs'
// Studying tools (R9, R10, R11, R25, R30): study_write, lead_upsert and
// lead_decide. STUDYING.md and LEADS.md are projections the tools render;
// leads themselves live in the bot's versioned state (mind/state/), so two
// runs never lose each other's lead and a rejected lead stays rejected.
import { defaultOrca, gate, requireChat } from '../approval.mjs'
import { SLUG } from '../jobs.mjs'
import { localDate } from '../paths.mjs'
import { publish } from '../projection.mjs'
import { readState, updateState } from '../state.mjs'
import { CITATION } from './dream.mjs'
import { slugify } from './goals.mjs'
import { BANDS, activeLearning, learningLedger, changeTopics, publishLearning, topicIssues, topicId, findTopic } from '../topics.mjs'
export { renderStudying } from '../topics.mjs'
import { enqueueLead, leadSnapshot } from '../inbox.mjs'
export { leadSnapshot } from '../inbox.mjs'

export { BANDS } from '../topics.mjs'
export const CONFIDENCE = ['low', 'medium', 'high']
const one = (s) => String(s).trim().replace(/\s*\n+\s*/g, ' ')

function text(v, name, max = 4000) {
  if (typeof v !== 'string' || !v.trim()) throw validationError(`${name} is required`)
  if (v.length > max) throw validationError(`${name} is too long`)
  return one(v)
}

function cited(v, name) {
  const t = text(v, name, 2000)
  if (!CITATION.test(t)) throw validationError(`${name} needs its source, like [chat:<id> YYYY-MM-DD], [digest:YYYY-MM-DD] or [item:<n>]: ${t}`)
  return t
}

const normal = (s) => slugify(s).replace(/^the-owner-is-/, 'you-are-')
const STATUSES = ['open', 'confirmed', 'rejected', 'retired']
const isStr = (v) => typeof v === 'string' && v.length > 0

// A stored lead is used only if it has the full shape. Anything else (a
// damaged record, a key that is not an own property) is ignored.
export function validLead(l, key) {
  return Boolean(
    l && typeof l === 'object' && !Array.isArray(l) && l.id === key && SLUG.test(key) && isStr(l.statement) && STATUSES.includes(l.status) &&
      isStr(l.kind) && isStr(l.confidence) && Array.isArray(l.evidence) && l.evidence.every(isStr) && isStr(l.confirmIf) && isStr(l.rejectIf),
  )
}

// The valid leads in a state, own properties only.
export function leadRecords(state) {
  const src = state.leads && typeof state.leads === 'object' && !Array.isArray(state.leads) ? state.leads : {}
  const out = {}
  for (const k of Object.keys(src)) if (validLead(src[k], k)) out[k] = src[k]
  return out
}

function sortLeads(list) {
  return list.sort((a, b) => (b.updated || '').localeCompare(a.updated || '') || a.id.localeCompare(b.id))
}

// What the owner approves when they decide a lead: its content and status.

// Leads from state, newest first within each status.
export function readLeads(home, env = process.env) {
  return sortLeads(Object.values(leadRecords(readState(home, env))))
}

export function renderLeads(leads, date) {
  const by = (s) => leads.filter((l) => l.status === s)
  const lead = (l) => {
    const out = [`### ${l.statement} (\`${l.id}\`)`, '', `- Kind: ${l.kind}`, `- Confidence: ${l.confidence}`, '- Evidence:', ...l.evidence.map((e) => `  - ${e}`), `- Would confirm it: ${l.confirmIf}`, `- Would reject it: ${l.rejectIf}`, `- First inferred: ${l.created}; last updated: ${l.updated}`]
    // Read the historical personal field spelling without reintroducing it
    // into prompts or new state records. Stored decisions must survive upgrades.
    if (l.coverage) out.push(`- Coverage: ${l.coverage.reason}${l.coverage.gap ? ' Gap: ' + l.coverage.gap : ''}`)
    if (l.decided) out.push(`- The owner decided ${l.decided}: "${l.ownerSaid ?? l['\u006f\u006d\u0061\u0072\u0053\u0061\u0069\u0064']}"`)
    if (l.reinferred) out.push(`- Re-inferred after the decision ${l.reinferred} time(s); kept as decided.`)
    return [...out, '']
  }
  const section = (title, list, empty) => [`## ${title}`, '', ...(list.length ? list.flatMap(lead) : [empty, ''])]
  return [
    '<!-- Written by orca-goals (lead_upsert, lead_decide). Do not edit: tell the bot yes or no in chat. -->',
    '# Leads',
    '',
    `Goals inferred from what the owner does, updated ${date}. A lead becomes a goal only after the owner says yes in chat. A rejected lead stays here so it is not inferred again.`,
    '',
    ...section('Awaiting the owner', by('open'), '- None.'),
    ...section('Confirmed', by('confirmed'), '- None.'),
    ...section('Already covered', by('retired'), '- None.'),
    ...section('Rejected', by('rejected'), '- None.'),
  ].join('\n')
}

// LEADS.md is a projection of the newest state; see lib/projection.mjs.
export function publishLeads(home, env = process.env, date = localDate(), hooks = {}) {
  return publish(home, 'goals/LEADS.md', (st) => renderLeads(sortLeads(Object.values(leadRecords(st))), date), env, hooks)
}

export function studyTools({ home, env = process.env, clock = () => new Date(), session = {}, stateHooks = {}, orca = null }) {
  const today = () => localDate(clock())
  const publication = () => {
    try { return publishLearning(home,env,clock()) }
    catch(error) { let warning=`Learning topics committed; publication failed: ${error.message}`; try { updateState(home,s=>({...s,studyPublicationError:warning}),env) } catch(stateError) { warning+=`; health record failed: ${stateError.message}` } return {publication_warning:warning} }
  }

  const study_write = {
    name: 'study_write',
    description:
      'Merge learning topics and refresh goals/STUDYING.md. Omitted topics survive; archive explicitly with topic_archive. Learning goals only. Per topic: band (new, learning, solid, mastered), last evidence with its source, next review date (YYYY-MM-DD, today or later) and two or three retrieval prompts.',
    inputSchema: {
      type: 'object',
      properties: {
        goals: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              slug: { type: 'string' },
              topics: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    evidence_type: { type: 'string', enum: ['research','owner-report','owner-performance'] },
                    topic: { type: 'string' },
                    band: { type: 'string', enum: BANDS },
                    last_evidence: { type: 'string' },
                    next_review: { type: 'string' },
                    prompts: { type: 'array', items: { type: 'string' } },
                  },
                  required: ['topic', 'band', 'last_evidence', 'next_review', 'prompts'],
                },
              },
            },
            required: ['slug', 'topics'],
          },
        },
      },
      required: ['goals'],
    },
    handler: ({ goals }) => {
      if (!Array.isArray(goals)) throw validationError('goals must be a list')
      const seen = new Set(); const requests = []
      const active = activeLearning(home,env)
      for(const g of goals) {
        if(!g || typeof g.slug !== 'string' || !SLUG.test(g.slug)) throw validationError('each entry needs a goal slug')
        if(!active.some(x=>x.slug===g.slug)) throw validationError(`${g.slug} is not an active learning goal; Studying covers learning goals only`)
        if(seen.has(g.slug)) throw validationError(`${g.slug} is listed twice`)
        seen.add(g.slug)
        if(!Array.isArray(g.topics)) throw validationError(`${g.slug}: topics must be a list`)
        const topicIds = new Set()
        for(const t of g.topics) {
          if(!t || typeof t !== 'object') throw validationError('bad topic')
          const id=t.id ?? topicId(t.topic || '')
          if(topicIds.has(id)) throw validationError('topic is listed twice')
          topicIds.add(id); requests.push({...t,slug:g.slug,where:`${g.slug} topic ${requests.filter(r=>r.slug===g.slug).length+1}`})
        }
      }
      const changed=changeTopics(home,requests,env,clock(),{legacy:true,hooks:stateHooks})
      const published=publication(); const r=learningLedger(home,env)
      return {...published,warnings:changed.filter(t=>t.warning).map(t=>`${t.slug} topic ${t.id}: ${t.warning}`),goals:active.map(g=>({slug:g.slug,topics:Object.values(r.goals[g.slug]?.topics || {}).filter(t=>t.status==='active').length}))}
    },
  }
  const topic_read = {
    name:'topic_read', description:'Read durable learning topics, revisions, evidence history, prerequisites and misconceptions. Omitted topics are retained. Archived or inactive goal topics are history, never active review. Results are bounded; use next_offset for another page.',
    inputSchema:{type:'object',properties:{slug:{type:'string'},id:{type:'string'},include_archived:{type:'boolean'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:25}},required:['slug']},
    handler:({slug,id,include_archived=false,offset=0,limit=20})=>{
      if(typeof slug !== 'string' || !SLUG.test(slug) || typeof include_archived !== 'boolean' || !Number.isInteger(offset) || offset<0 || !Number.isInteger(limit) || limit<1 || limit>25) throw validationError('invalid topic read page')
      const bucket=learningLedger(home,env).goals[slug]?.topics || {}
      const selected=id === undefined ? Object.values(bucket) : [findTopic(bucket,id)].filter(Boolean)
      const all=selected.filter(t=>include_archived || t.status==='active').sort((a,b)=>a.id.localeCompare(b.id)); const topics=[]; let bytes=0; let cursor=offset
      for(const t of all.slice(offset,offset+limit)) {
        let value=t; let size=Buffer.byteLength(JSON.stringify(value))
        if(size>60000) { value={...t,evidencePending:undefined,evidenceArchives:undefined,evidence:t.evidence.slice(-3),misconceptions:t.misconceptions.slice(-3),evidence_total:t.evidence.length,misconceptions_total:t.misconceptions.length,limited:true}; size=Buffer.byteLength(JSON.stringify(value)) }
        if(size>64000 && !topics.length) {value={id:String(t.id).slice(0,120),topic:String(t.topic).slice(0,200),revision:t.revision,status:t.status,band:t.band,limited:true,evidence_total:t.evidence.length};size=Buffer.byteLength(JSON.stringify(value))}
        if(bytes+size>64000) break
        topics.push(value); bytes+=size;cursor++
      }
      return {slug,schema:1,active:activeLearning(home,env).some(g=>g.slug===slug),topics,issues:topicIssues(bucket),total:all.length,next_offset:cursor<all.length?cursor:null}
    },
  }
  const topic_upsert = {
    name:'topic_upsert',description:'Create or update one learning topic with its current revision (0 for new). Preserves omitted fields, evidence and misconceptions. Research cannot promote owner mastery; solid/mastered promotions require owner-performance evidence. Prerequisites refer to stable topic ids in this goal. Resolve misconceptions only with new cited owner-performance evidence.',
    inputSchema:{type:'object',properties:{slug:{type:'string'},id:{type:'string'},revision:{type:'integer',minimum:0},topic:{type:'string'},band:{type:'string',enum:BANDS},last_evidence:{type:'string'},evidence_type:{type:'string',enum:['research','owner-report','owner-performance']},next_review:{type:'string'},prompts:{type:'array',items:{type:'string'}},prerequisites:{type:'array',items:{type:'string'}},misconceptions:{type:'array',items:{type:'object',properties:{id:{type:'string'},text:{type:'string'},evidence:{type:'string'},status:{type:'string',enum:['open','resolved']},resolution_evidence:{type:'string'}},required:['id']}}},required:['slug','revision']},
    handler:args=>{ const [result]=changeTopics(home,[args],env,clock(),{hooks:stateHooks}); return {...result,...publication()} },
  }
  const topic_archive = {
    name:'topic_archive',description:'Explicitly archive a topic at its current revision, retaining all evidence, dates and misconceptions in history. Omission from study_write never archives it. Archival does not change owner goal files.',
    inputSchema:{type:'object',properties:{slug:{type:'string'},id:{type:'string'},revision:{type:'integer',minimum:1},reason:{type:'string'}},required:['slug','id','revision','reason']},
    handler:args=>{ const [result]=changeTopics(home,[{...args,archive:true}],env,clock(),{hooks:stateHooks}); return {...result,...publication()} },
  }

  const lead_upsert = {
    name: 'lead_upsert',
    description:
      'Add or update a lead in goals/LEADS.md: a goal you infer from what the owner does (R10). Needs confidence, cited evidence, what would confirm it and what would reject it. A lead never becomes a goal or an item without the owner\'s yes. A lead the owner rejected stays rejected, however often it is inferred again.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'kebab-case; default from the statement' },
        statement: { type: 'string', description: 'e.g. "You are learning concurrent programming"' },
        kind: { type: 'string', enum: ['learning', 'project', 'habit'] },
        confidence: { type: 'string', enum: CONFIDENCE },
        evidence: { type: 'array', items: { type: 'string' }, description: 'each line cites its source' },
        confirm_if: { type: 'string' },
        coverage: reviewSchema,
        reject_if: { type: 'string' },
      },
      required: ['statement', 'kind', 'confidence', 'evidence', 'confirm_if', 'reject_if'],
    },
    handler: async ({ id, statement, kind, confidence, evidence, confirm_if, reject_if, coverage }) => {
      const st = text(statement, 'statement', 300)
      requireOwnerVoice(st, 'statement')
      const leadId = id === undefined ? slugify(st) : id
      if (typeof leadId !== 'string' || !SLUG.test(leadId)) throw validationError('id must be kebab-case')
      if (!['learning', 'project', 'habit'].includes(kind)) throw validationError('kind must be learning, project or habit')
      if (!CONFIDENCE.includes(confidence)) throw validationError(`confidence must be one of ${CONFIDENCE.join(', ')}`)
      if (!Array.isArray(evidence) || evidence.length === 0) throw validationError('evidence needs at least one cited line')
      const ev = evidence.slice(0, 20).map((e, i) => cited(e, `evidence ${i + 1}`))
      const confirmIf = text(confirm_if, 'confirm_if', 1000)
      const rejectIf = text(reject_if, 'reject_if', 1000)
      const sameLead = l => l.id === leadId || normal(l.statement) === normal(st)
      const previous = Object.values(leadRecords(readState(home, env))).filter(sameLead)
      const decidedAlready = previous.some(l => ['confirmed', 'rejected'].includes(l.status))
      const priorLead = previous.find(l => normal(l.statement) === normal(st))
      const saved = priorLead?.coverage
      // A digest can repeat the original request and omit its later reply.
      // Keep that reply until a newer cited signal changes the evidence.
      if (priorLead?.status === 'retired' && saved?.source?.startsWith('evidence:') &&
          !hasNewEvidence(retirementEvidence(priorLead.evidence, clock().getTime()), ev, clock())) {
        const reply = priorLead.evidence[Number(saved.source.split(':')[1]) - 1]
        if (reply && !ev.includes(reply)) {
          if (ev.length === 20) ev.pop()
          ev.push(reply)
        }
      }
      const match = decidedAlready ? null : checkCoverage(
        await existingWork({ home, env, orca: orca || defaultOrca(env), now: clock() }), st, ev, coverage, '', saved)
      if (match?.status === 'review') return match
      const d = today()
      let result = null
      updateState(
        home,
        (s) => {
          const leads = leadRecords(s)
          // Every stored lead with this id or this statement. A decided one
          // (rejected first, then confirmed) always wins over an open one, so
          // reusing an open lead's id never reopens a rejected statement.
          const matches = Object.values(leads).filter(sameLead)
          const decided = matches.find((l) => l.status === 'rejected') || matches.find((l) => l.status === 'confirmed')
          if (decided) {
            leads[decided.id] = { ...decided, reinferred: (decided.reinferred || 0) + 1 }
            result = { id: decided.id, status: decided.status, kept: true }
          } else {
            if (decidedAlready) throw new Error('Lead decision changed. Retry the coverage check.')
            const prior = matches.find((l) => normal(l.statement) === normal(st)) || (Object.hasOwn(leads, leadId) ? leads[leadId] : null)
            const key = prior ? prior.id : leadId
            leads[key] = { ...prior, id: key, statement: st, kind, confidence, evidence: ev, confirmIf, rejectIf, coverage: match, status: match?.status === 'covered' ? 'retired' : 'open', created: prior?.created || d, updated: d }
            result = { id: key, status: leads[key].status, kept: false, ...(match ? { coverage: match } : {}) }
          }
          return { ...s, leads }
        },
        env,
      )
      publishLeads(home, env, d)
      session.lastLeadId = result.id
      enqueueLead(home, leadRecords(readState(home, env))[result.id], env, clock())
      return { ...result, file: 'goals/LEADS.md' }
    },
  }

  const lead_decide = {
    name: 'lead_decide',
    description:
      'Record the owner\'s yes or no on a lead, in a chat with them (R11). Ask the owner on an Orca item (create one if needed) and pass its number. The first call returns an item-ask command with Approve and Not now buttons. Post it, then retry after the owner answers. The exact typed phrase remains a fallback. "no" keeps the lead in LEADS.md as rejected so it is not inferred again. "yes" does not create anything: talk the goal through, then goal_search, create the item and goal_create.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        decision: { type: 'string', enum: ['yes', 'no'] },
        item: { type: 'integer', description: 'the Orca item where you asked the owner about this lead; they approve there' },
      },
      required: ['id', 'decision', 'item'],
    },
    handler: async ({ id, decision, item }) => {
      await requireChat(home, env, { orca: orca || (orca = defaultOrca(env)) })
      if (typeof id !== 'string' || !SLUG.test(id)) throw validationError('id must be a lead id from LEADS.md')
      if (decision !== 'yes' && decision !== 'no') throw validationError('decision must be yes or no')
      const recs = leadRecords(readState(home, env))
      if (!Object.hasOwn(recs, id)) throw new Error(`no lead ${id}; read goals/LEADS.md`)
      const lead = recs[id]
      // The approval covers the lead exactly as the owner saw it: a lead the Study
      // job changes afterwards needs a new line, and the commit below checks
      // the same snapshot again inside the compare-and-swap.
      const seen = leadSnapshot(lead)
      const ok = await gate({ home, env, clock, orca: orca || (orca = defaultOrca(env)), item, verb: decision === 'yes' ? 'lead-yes' : 'lead-no', target: id, params: { id, decision, item, lead: seen }, describe: `${decision === 'yes' ? 'confirm' : 'reject'} the lead "${lead.statement}"` })
      if (!ok.approved) {
        const { approved, ...request } = ok
        return { needs_approval: true, ...request }
      }
      const d = today()
      updateState(
        home,
        (s) => {
          const leads = leadRecords(s)
          if (!Object.hasOwn(leads, id)) throw new Error(`no lead ${id}; read goals/LEADS.md`)
          if (leadSnapshot(leads[id]) !== seen) throw new Error(`lead ${id} changed after the owner approved it; show them the new version and ask again`)
          leads[id] = { ...leads[id], status: decision === 'yes' ? 'confirmed' : 'rejected', decided: d, ownerSaid: ok.evidence.phrase, approval: ok.evidence, updated: d }
          return { ...s, leads }
        },
        env,
        stateHooks,
      )
      publishLeads(home, env, d)
      return decision === 'yes'
        ? { id, status: 'confirmed', next: 'Talk the goal through with the owner, call goal_search, create the Orca item, then goal_create.' }
        : { id, status: 'rejected', note: 'Kept in LEADS.md as rejected.' }
    },
  }

  return [study_write, topic_read, topic_upsert, topic_archive, lead_upsert, lead_decide]
}
