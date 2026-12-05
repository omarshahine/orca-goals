// Studying tools (R9, R10, R11, R25, R30): study_write, lead_upsert and
// lead_decide. STUDYING.md and LEADS.md are projections the tools render;
// leads themselves live in the bot's versioned state (mind/state/), so two
// runs never lose each other's lead and a rejected lead stays rejected.
import { defaultOrca, gate, requireChat } from '../approval.mjs'
import { writeInHome } from '../files.mjs'
import { SLUG } from '../jobs.mjs'
import { localDate } from '../paths.mjs'
import { publish } from '../projection.mjs'
import { readState, updateState } from '../state.mjs'
import { CITATION } from './dream.mjs'
import { listGoals, slugify } from './goals.mjs'
import { studyInputs } from '../study-inputs.mjs'
import { enqueueLead, leadSnapshot } from '../inbox.mjs'
export { leadSnapshot } from '../inbox.mjs'

export const BANDS = ['new', 'learning', 'solid', 'mastered']
export const CONFIDENCE = ['low', 'medium', 'high']
const DATE = /^\d{4}-\d{2}-\d{2}$/
const one = (s) => String(s).trim().replace(/\s*\n+\s*/g, ' ')

function text(v, name, max = 4000) {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} is required`)
  if (v.length > max) throw new Error(`${name} is too long`)
  return one(v)
}

function cited(v, name) {
  const t = text(v, name, 2000)
  if (!CITATION.test(t)) throw new Error(`${name} needs its source, like [chat:<id> YYYY-MM-DD], [digest:YYYY-MM-DD] or [item:<n>]: ${t}`)
  return t
}

const normal = (s) => slugify(s)
const STATUSES = ['open', 'confirmed', 'rejected']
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
    ...section('Rejected', by('rejected'), '- None.'),
  ].join('\n')
}

// LEADS.md is a projection of the newest state; see lib/projection.mjs.
export function publishLeads(home, env = process.env, date = localDate(), hooks = {}) {
  return publish(home, 'goals/LEADS.md', (st) => renderLeads(sortLeads(Object.values(leadRecords(st))), date), env, hooks)
}

export function renderStudying(goals, entries, date) {
  const out = [
    '<!-- Written by orca-goals (study_write). Do not edit; the nightly Study rewrites it. -->',
    '# Studying',
    '',
    `The owner's learning state, updated ${date}. Retrieval prompts stay in this file. Quizzing in chat happens only for a goal whose GOAL.md says \`quiz: on\`, and only the owner turns it on.`,
    '',
  ]
  if (goals.length === 0) out.push('No active learning goals.', '')
  for (const g of goals) {
    out.push(`## ${g.title} (\`goals/${g.slug}\`)`, '')
    out.push(g.quiz === 'on' ? '- Quiz in chat: on (the owner turned it on in GOAL.md).' : '- Quiz in chat: off. Prompts stay in this file.')
    out.push('')
    const topics = entries.get(g.slug) || []
    if (topics.length === 0) out.push('No topics yet.', '')
    for (const t of topics) {
      out.push(`### ${t.topic}`, '', `- Mastery: ${t.band}`, `- Last evidence: ${t.lastEvidence}`, `- Next review: ${t.nextReview}`)
      if (g.quiz === 'on') out.push(`- Quiz due: ${t.nextReview}`)
      out.push('- Retrieval prompts:', ...t.prompts.map((p, i) => `  ${i + 1}. ${p}`), '')
    }
  }
  return out.join('\n')
}

export function studyTools({ home, env = process.env, clock = () => new Date(), session = {}, stateHooks = {}, orca = null }) {
  const today = () => localDate(clock())

  const study_write = {
    name: 'study_write',
    description:
      'Rewrite goals/STUDYING.md, the projection of the owner\'s learning state (R9). Learning goals only. Per topic: band (new, learning, solid, mastered), last evidence with its source, next review date (YYYY-MM-DD, today or later) and two or three retrieval prompts. Quizzing follows each goal\'s quiz flag; you cannot turn it on.',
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
      if (!Array.isArray(goals)) throw new Error('goals must be a list')
      const d = today()
      const priorTopics = studyInputs(home, env, clock()).topics
      const learning = listGoals(home).filter((g) => g.kind === 'learning' && g.status === 'active')
      const bySlug = new Map(learning.map((g) => [g.slug, g]))
      const entries = new Map()
      for (const g of goals) {
        if (!g || typeof g.slug !== 'string' || !SLUG.test(g.slug)) throw new Error('each entry needs a goal slug')
        if (!bySlug.has(g.slug)) throw new Error(`${g.slug} is not an active learning goal; Studying covers learning goals only`)
        if (entries.has(g.slug)) throw new Error(`${g.slug} is listed twice`)
        if (!Array.isArray(g.topics)) throw new Error(`${g.slug}: topics must be a list`)
        entries.set(
          g.slug,
          g.topics.map((t, i) => {
            const where = `${g.slug} topic ${i + 1}`
            if (!t || typeof t !== 'object') throw new Error(`${where}: bad topic`)
            if (!BANDS.includes(t.band)) throw new Error(`${where}: band must be one of ${BANDS.join(', ')}`)
            if (typeof t.next_review !== 'string' || !DATE.test(t.next_review) || Number.isNaN(Date.parse(t.next_review))) throw new Error(`${where}: next_review must be YYYY-MM-DD`)
            const prior = priorTopics.get(`${g.slug}:${t.topic?.trim()}`)
            const unchangedEvidence = prior?.lastEvidence === (typeof t.last_evidence === 'string' ? one(t.last_evidence) : null)
            if (prior?.nextReview <= d && t.next_review !== prior.nextReview && unchangedEvidence) throw new Error(`${where}: overdue review needs new evidence before rescheduling`)
            if (t.next_review < d && prior?.nextReview !== t.next_review) throw new Error(`${where}: next_review is in the past`)
            if (!Array.isArray(t.prompts) || t.prompts.length < 2 || t.prompts.length > 3) throw new Error(`${where}: give two or three retrieval prompts`)
            return {
              topic: text(t.topic, `${where} topic`, 200),
              band: t.band,
              lastEvidence: cited(t.last_evidence, `${where} last_evidence`),
              nextReview: t.next_review,
              prompts: t.prompts.map((p, j) => text(p, `${where} prompt ${j + 1}`, 500)),
            }
          }),
        )
      }
      writeInHome(home, 'goals/STUDYING.md', renderStudying(learning, entries, d), env)
      return { written: 'goals/STUDYING.md', goals: learning.map((g) => ({ slug: g.slug, quiz: g.quiz, topics: (entries.get(g.slug) || []).length })) }
    },
  }

  const lead_upsert = {
    name: 'lead_upsert',
    description:
      'Add or update a lead in goals/LEADS.md: a goal you infer from what the owner does (R10). Needs confidence, cited evidence, what would confirm it and what would reject it. A lead never becomes a goal or an item without the owner\'s yes. A lead the owner rejected stays rejected, however often it is inferred again.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'kebab-case; default from the statement' },
        statement: { type: 'string', description: 'e.g. "the owner is learning Swift concurrency"' },
        kind: { type: 'string', enum: ['learning', 'project', 'habit'] },
        confidence: { type: 'string', enum: CONFIDENCE },
        evidence: { type: 'array', items: { type: 'string' }, description: 'each line cites its source' },
        confirm_if: { type: 'string' },
        reject_if: { type: 'string' },
      },
      required: ['statement', 'kind', 'confidence', 'evidence', 'confirm_if', 'reject_if'],
    },
    handler: ({ id, statement, kind, confidence, evidence, confirm_if, reject_if }) => {
      const st = text(statement, 'statement', 300)
      const leadId = id === undefined ? slugify(st) : id
      if (typeof leadId !== 'string' || !SLUG.test(leadId)) throw new Error('id must be kebab-case')
      if (!['learning', 'project', 'habit'].includes(kind)) throw new Error('kind must be learning, project or habit')
      if (!CONFIDENCE.includes(confidence)) throw new Error(`confidence must be one of ${CONFIDENCE.join(', ')}`)
      if (!Array.isArray(evidence) || evidence.length === 0) throw new Error('evidence needs at least one cited line')
      const ev = evidence.slice(0, 20).map((e, i) => cited(e, `evidence ${i + 1}`))
      const confirmIf = text(confirm_if, 'confirm_if', 1000)
      const rejectIf = text(reject_if, 'reject_if', 1000)
      const d = today()
      let result = null
      updateState(
        home,
        (s) => {
          const leads = leadRecords(s)
          // Every stored lead with this id or this statement. A decided one
          // (rejected first, then confirmed) always wins over an open one, so
          // reusing an open lead's id never reopens a rejected statement.
          const matches = Object.values(leads).filter((l) => l.id === leadId || normal(l.statement) === normal(st))
          const decided = matches.find((l) => l.status === 'rejected') || matches.find((l) => l.status === 'confirmed')
          if (decided) {
            leads[decided.id] = { ...decided, reinferred: (decided.reinferred || 0) + 1 }
            result = { id: decided.id, status: decided.status, kept: true }
          } else {
            const prior = matches.find((l) => normal(l.statement) === normal(st)) || (Object.hasOwn(leads, leadId) ? leads[leadId] : null)
            const key = prior ? prior.id : leadId
            leads[key] = { ...prior, id: key, statement: st, kind, confidence, evidence: ev, confirmIf, rejectIf, status: 'open', created: prior?.created || d, updated: d }
            result = { id: key, status: 'open', kept: false }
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
      if (typeof id !== 'string' || !SLUG.test(id)) throw new Error('id must be a lead id from LEADS.md')
      if (decision !== 'yes' && decision !== 'no') throw new Error('decision must be yes or no')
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

  return [study_write, lead_upsert, lead_decide]
}
