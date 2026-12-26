// Cleaning of text retained by earlier versions, as the owner sees it. The
// coverage cache is cleaned by maintainCoverage and records olderWriterAt
// itself; this runs the Knowledge part and turns both into plain sentences for
// the job result and the panel.
import { rescrubStore } from './knowledge/host.mjs'
import { readStateFields, updateState } from './state.mjs'

const SHOW_MS = 86400000
const NOTES = {
  damaged: 'The Knowledge store is damaged, so its saved text was not cleaned and nothing in it was changed. Restore mind/knowledge from a backup.',
  unsupported: 'Saved Knowledge text is not cleaned yet, because it needs a newer Node.js (22.13 or later).',
  failed: 'Saved Knowledge text could not be cleaned; the next job tries again.',
  large: 'One saved Knowledge source with very many records that cite it could not be cleaned in the time of one job. Its hidden parts stay masked when it is read; the next jobs try again.',
  pending: 'Saved Knowledge text is not fully cleaned yet; the next job continues.',
}
export const OLDER_WRITER = 'A Goals process from before the update still wrote data; it was cleaned again. Restart the open sessions of this bot.'

export function redactionNotes(state, now = Date.now()) {
  const at = Math.max(state.coverage?.olderWriterAt || 0, state.knowledgeRedaction?.olderWriterAt || 0)
  return [...(at && now - at < SHOW_MS ? [OLDER_WRITER] : []), ...(NOTES[state.knowledgeRedaction?.status] ? [NOTES[state.knowledgeRedaction.status]] : [])]
}

// Never throws for a store problem, so one damaged store stops no job.
export async function maintainKnowledge(home, env = process.env, opts = {}) {
  const { status, older, reason } = await rescrubStore(home, env, opts)
  const before = readStateFields(home, env).knowledgeRedaction
  const olderWriterAt = older ? Date.now() : before?.olderWriterAt
  const next = NOTES[status] || olderWriterAt ? { status, ...(olderWriterAt ? { olderWriterAt } : {}) } : undefined
  if (JSON.stringify(next) !== JSON.stringify(before)) updateState(home, s => ({ ...s, knowledgeRedaction: next }), env)
  return { status, ...(reason ? { reason } : {}) }
}
