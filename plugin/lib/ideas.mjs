// Suggestions are discussion cards, never action grants or exempt task reports.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readJson, createAtomicExclusiveInHome } from './files.mjs'
import { readState, updateState } from './state.mjs'
import { enqueueDecision } from './inbox.mjs'
export const ideaIdentity = text => createHash('sha256').update(text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!?]+$/u, '').trim()).digest('hex').slice(0, 32)
export function writeIdeas(home, { ideas }, env = process.env, now = new Date()) {
  if (!Array.isArray(ideas) || ideas.length > 3) throw new Error('up to three ideas per write')
  const prepared = ideas.map(input => {
    for (const [key, max] of [['title', 160], ['why_now', 800], ['expected_value', 800]]) if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > max) throw new Error(`idea ${key} is required (maximum ${max})`)
    if (!Array.isArray(input.evidence) || !input.evidence.length || input.evidence.length > 5 || !input.evidence.every(e => typeof e === 'string' && e.length <= 500 && /\[(chat|item|memory|digest|journal|run):[^\]]+\]/.test(e))) throw new Error('ideas need 1 to 5 source citations')
    const goal = input.goal || null
    if (goal && readState(home, env).goals?.[goal]?.status !== 'active') throw new Error('idea goal must be active')
    const id = ideaIdentity(input.title)
    return { id, title: input.title.trim(), why_now: input.why_now.trim(), expected_value: input.expected_value.trim(), evidence: input.evidence, goal, status: 'open', createdAt: now.getTime(), snapshot: id }
  })
  compactIdeas(home, env)
  const results = []
  for (const idea of prepared) {
    const archived = readJson(join(home, 'mind/ideas/archive', `${idea.id}.json`), null)
    let current = readState(home, env).ideas?.[idea.id] || archived
    if (!current) {
      updateState(home, s => {
        if (s.ideas?.[idea.id]) return s
        if (Object.keys(s.ideas || {}).length >= 500) throw new Error('idea ledger full; resolve pending ideas before adding more')
        return { ...s, ideas: { ...s.ideas, [idea.id]: idea } }
      }, env)
      current = readState(home, env).ideas[idea.id]
    }
    // Repeated, dismissed and accepted identities stay quiet. enqueueDecision
    // also repairs an interrupted first write without making a second card.
    if (current.status === 'open') {
      const card = enqueueDecision(home, { kind: 'idea', identity: `idea:${idea.id}`, ...(current.goal ? { goal: current.goal } : {}), subject: current.title,
        body: `Why now: ${current.why_now}\n\nExpected value: ${current.expected_value}\n\nEvidence:\n${current.evidence.map(e => `- ${e}`).join('\n')}\n\nAccept opens a discussion. It does not create a goal, run tools or grant permission.`, source: { kind: 'idea', id: idea.id, snapshot: current.snapshot } }, env, now)
      results.push({ id: idea.id, decision: card.id, status: card.status })
    } else results.push({ id: idea.id, status: current.status, repeated: true })
  }
  compactIdeas(home, env)
  return { ideas: results }
}

function compactIdeas(home, env) {
  // Archive resolved descriptions, keeping durable identities independent of
  // the bounded Feed interaction log. Pending asks are never pruned.
  for (const idea of Object.values(readState(home, env).ideas || {})) if (idea.status !== 'open') {
    const path = `mind/ideas/archive/${idea.id}.json`
    createAtomicExclusiveInHome(home, path, JSON.stringify(idea) + '\n', env)
    if (JSON.stringify(readJson(join(home, path), null)) !== JSON.stringify(idea)) throw new Error('idea archive unavailable or changed; keeping the live record')
    updateState(home, s => {
      if (s.ideas?.[idea.id]?.status !== idea.status) return s
      const records = { ...s.ideas }; delete records[idea.id]
      return { ...s, ideas: records }
    }, env)
  }
}
