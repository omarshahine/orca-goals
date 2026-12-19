// Suggestions are discussion cards, never action grants or exempt task reports.
import { createHash } from 'node:crypto'
import { createAtomicExclusiveInHome } from './files.mjs'
import { readState, updateState } from './state.mjs'
import { maintainIdeas, lookupIdea, renderIdea, ideaDecisionId } from './idea-lifecycle.mjs'
import { hasNewEvidence, requireOwnerVoice } from './suggestion-state.mjs'
import { enqueueDecision } from './inbox.mjs'
// Shown in the job template, the idea_write schema and the error, so the
// model never has to read this file to learn the format.
export const IDEA_CITATION_HELP = '[chat:<chat id> YYYY-MM-DD], [item:<n>], [memory:<file>], [digest:YYYY-MM-DD], [journal:<date>] or [run:<report>], for example "You asked for this twice [chat:<chat id> 2026-12-06]"'
export const ideaIdentity = text => createHash('sha256').update(text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!?]+$/u, '').trim()).digest('hex').slice(0, 32)
export function writeIdeas(home, { ideas }, env = process.env, now = new Date()) {
  if (!Array.isArray(ideas) || ideas.length > 3) throw new Error('up to three ideas per write')
  const goals = readState(home, env).goals || {}
  const prepared = ideas.map(input => {
    for (const [key, max] of [['title', 160], ['why_now', 800], ['expected_value', 800]]) if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > max) throw new Error(`idea ${key} is required (maximum ${max})`)
    for (const key of ['title', 'why_now', 'expected_value']) requireOwnerVoice(input[key], key)
    if (!Array.isArray(input.evidence) || !input.evidence.length || input.evidence.length > 5 || !input.evidence.every(e => typeof e === 'string' && e.length <= 500 && /\[(chat|item|memory|digest|journal|run):[^\]]+\]/.test(e))) throw new Error(`ideas need 1 to 5 evidence lines (500 characters at most), each with a bracketed citation: ${IDEA_CITATION_HELP}`)
    const goal = input.goal
    if (typeof goal !== 'string' || !Object.hasOwn(goals, goal) || goals[goal]?.status !== 'active') throw new Error('an Idea must propose new work for an active goal')
    const family = ideaIdentity(input.title)
    return { id: family, family, title: input.title.trim(), why_now: input.why_now.trim(), expected_value: input.expected_value.trim(), evidence: input.evidence, goal, status: 'open', createdAt: now.getTime(), snapshot: family }
  })
  maintainIdeas(home, env, now)
  const results = []
  for (const input of prepared) {
    const state = readState(home, env)
    const retired = state.retiredSuggestions?.[`idea:${input.family}`]
    const id = retired ? ideaIdentity(`${input.family}:${retired.decision}`) : input.id
    const idea = { ...input, id, snapshot: id }
    let current = lookupIdea(home, state, id)
    if (!current && !hasNewEvidence(retired, input.evidence, now)) {
      results.push({ id: input.family, decision: retired.decision, status: retired.status || 'expired', repeated: true })
      continue
    }
    if (!current) {
      updateState(home, s => {
        if (s.ideas?.[idea.id]) return s
        if (s.goals?.[idea.goal]?.status !== 'active') throw new Error('idea goal is no longer active')
        if (Object.values(s.ideas || {}).filter(i => i.status === 'open' && s.goals?.[i.goal]?.status === 'active' && !s.goals[i.goal].muted).length >= 500) throw new Error('idea ledger full; resolve pending ideas before adding more')
        return { ...s, ideas: { ...s.ideas, [idea.id]: idea } }
      }, env)
      current = readState(home, env).ideas[idea.id]
    }
    // Repeated, dismissed and accepted identities stay quiet. enqueueDecision
    // also repairs an interrupted first write without making a second card.
    if (current.status === 'open' && !current.evidence) {
      const card = readState(home, env).inbox[ideaDecisionId(idea.id)]
      results.push({ id: idea.id, decision: card.id, status: card.status, repeated: true })
    } else if (current.status === 'open') {
      const full = renderIdea(current)
      const path = `mind/ideas/${idea.id}.md`
      createAtomicExclusiveInHome(home, path, `# ${current.title}\n\n${full}\n`, env)
      // Preserve whole citations in a bounded preview; the complete immutable
      // idea remains readable even when every input field is at its limit.
      const body = full.length <= 4000 ? full : `${renderIdea(current, current.evidence.slice(0, 2))}\n\nEvidence preview: 2 of ${current.evidence.length} citations. Full idea: ${path}`
      const card = enqueueDecision(home, { kind: 'idea', identity: `idea:${idea.id}`, ...(current.goal ? { goal: current.goal } : {}), subject: current.title,
        body, source: { kind: 'idea', id: idea.id, family: input.family, snapshot: current.snapshot } }, env, now)
      results.push({ id: idea.id, decision: card.id, status: card.status })
    } else results.push({ id: idea.id, status: current.status, repeated: true })
  }
  maintainIdeas(home, env, now)
  return { ideas: results }
}
