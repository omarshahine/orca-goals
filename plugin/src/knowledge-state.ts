// The panel's Knowledge review state, one object per bot, and the one pure
// function every answer and owner action goes through (PR-E1). Nothing else
// in the panel holds Knowledge text.
//
// The rule: every ready answer carries the basis it was read under (every
// input that decides what a read may show: the vault and its committed
// contents, exclusions and closed state, files, grants, the day, the bot's
// provider and its memory and relationships; see lib/knowledge/review.mjs). Text from one basis is never shown
// next to text from another. An answer from an old epoch is dropped. An
// answer with another basis, or one that is not ready while text is on the
// screen, clears every part, starts a new epoch and reads again what is
// open. After MAX_RESTARTS such restarts in a row the review shows busy; the
// count starts again once every open part has a ready answer on one basis,
// so ordinary writes with settled reads between them never add up. While
// text is open, a check (every half minute and on each overview) reads the
// first records page again only to compare its basis.
import type { KnowledgeNotReady, KnowledgeRecord, KnowledgeRecords, KnowledgeSources } from './protocol'

export type KnowledgeFilter = { list: 'current' | 'excluded'; kind: 'all' | 'page' | 'claim' }
export type KnowledgeSection = 'record' | 'evidence' | 'history'
export type KnowledgePart = 'records' | KnowledgeSection | 'sources'
export const KNOWLEDGE_SECTIONS: KnowledgeSection[] = ['record', 'evidence', 'history']
export const KNOWLEDGE_PARTS: KnowledgePart[] = ['records', ...KNOWLEDGE_SECTIONS, 'sources']
export const MAX_RESTARTS = 3
export const DEFAULT_KNOWLEDGE_FILTER: KnowledgeFilter = { list: 'current', kind: 'all' }

type Answer<T> = T | KnowledgeNotReady
export type KnowledgeBotState = {
  basis: string | null
  epoch: number
  // Restarts since the owner last acted or the open parts last settled;
  // past MAX_RESTARTS the review is busy.
  restarts: number
  busy: boolean
  open: boolean
  filter: KnowledgeFilter
  wanted: string | null
  records: Answer<KnowledgeRecords> | null
  record: Answer<KnowledgeRecord> | null
  evidence: Answer<KnowledgeRecord> | null
  history: Answer<KnowledgeRecord> | null
  sources: Answer<KnowledgeSources> | null
  errors: Record<KnowledgePart, string | null>
}

// check: a read of the first records page only to learn whether the basis
// still holds; its answer is never merged.
export type KnowledgeRead = { epoch: number; part: KnowledgePart; id?: string; offset?: number; grants_offset?: number; check?: true }
export type KnowledgeEvent =
  | { type: 'open' }
  | { type: 'collapse' }
  | { type: 'refresh' }
  | { type: 'filter'; filter: KnowledgeFilter }
  | { type: 'openRecord'; id: string }
  | { type: 'closeRecord' }
  | { type: 'readSources' }
  | { type: 'more'; part: KnowledgePart; offset?: number; grants_offset?: number }
  | { type: 'off' }
  | { type: 'check' }
  | { type: 'answer'; request: KnowledgeRead; answer: { ok: true; value: unknown } | { ok: false; error: string } }
export type KnowledgeStep = { state: KnowledgeBotState; reads: KnowledgeRead[] }

const noErrors = (): Record<KnowledgePart, string | null> => ({ records: null, record: null, evidence: null, history: null, sources: null })

export function initialKnowledge(epoch = 0): KnowledgeBotState {
  return { basis: null, epoch, restarts: 0, busy: false, open: false, filter: DEFAULT_KNOWLEDGE_FILTER, wanted: null, records: null, record: null, evidence: null, history: null, sources: null, errors: noErrors() }
}

// Every part and error leaves; the filter, the open state and the wanted
// record stay. Answers to earlier reads no longer apply.
function cleared(s: KnowledgeBotState): KnowledgeBotState {
  return { ...s, basis: null, epoch: s.epoch + 1, busy: false, records: null, record: null, evidence: null, history: null, sources: null, errors: noErrors() }
}

// The reads that fill what is open, in the state's epoch.
function openReads(s: KnowledgeBotState, skip: KnowledgePart | null = null): KnowledgeRead[] {
  const out: KnowledgeRead[] = []
  if (s.open) {
    for (const part of ['records', 'sources'] as const) if (part !== skip) out.push({ epoch: s.epoch, part })
  }
  if (s.open && s.wanted) for (const part of KNOWLEDGE_SECTIONS) if (part !== skip) out.push({ epoch: s.epoch, part, id: s.wanted })
  return out
}

const isReady = (a: { state: string } | null): boolean => a?.state === 'ready'
const hasText = (s: KnowledgeBotState) => KNOWLEDGE_PARTS.some(p => isReady(s[p]))
const offsetOf = (r: KnowledgeRead) => (r.offset ?? 0) + (r.grants_offset ?? 0)

// A change of basis (or a not-ready answer over text): clear all and read
// again, at most MAX_RESTARTS times before showing busy. keep holds a
// not-ready answer that replaces its own part.
function restart(s: KnowledgeBotState, keep?: { part: KnowledgePart; answer: KnowledgeNotReady }): KnowledgeStep {
  const next = cleared(s)
  next.restarts = s.restarts + 1
  if (next.restarts > MAX_RESTARTS) return { state: { ...next, busy: true }, reads: [] }
  if (keep) (next as Record<KnowledgePart, unknown>)[keep.part] = keep.answer
  return { state: next, reads: openReads(next, keep?.part ?? null) }
}

function merge(s: KnowledgeBotState, request: KnowledgeRead, page: { state: 'ready'; basis: string }): KnowledgeBotState | null {
  const part = request.part
  const prev = s[part]
  const paging = offsetOf(request) > 0
  if (!paging) return { ...s, [part]: page } as KnowledgeBotState
  // A later page joins only the page it continues.
  if (!prev || prev.state !== 'ready') return null
  if (part === 'records') {
    const a = prev as KnowledgeRecords, b = page as unknown as KnowledgeRecords
    if (a.next_offset !== request.offset) return null
    return { ...s, records: { ...b, records: [...a.records, ...b.records], withheld: (a.withheld ?? 0) + (b.withheld ?? 0) } }
  }
  if (part === 'sources') {
    const a = prev as KnowledgeSources, b = page as unknown as KnowledgeSources
    if (request.offset ? a.next_offset !== request.offset : a.grants_next_offset !== request.grants_offset) return null
    return {
      ...s,
      sources: {
        ...b,
        sources: request.offset ? [...a.sources, ...b.sources] : a.sources,
        offset: a.offset,
        next_offset: request.offset ? b.next_offset : a.next_offset,
        grants: request.grants_offset ? [...a.grants, ...b.grants] : a.grants,
        grants_offset: a.grants_offset,
        grants_next_offset: request.grants_offset ? b.grants_next_offset : a.grants_next_offset,
      },
    }
  }
  const a = prev as KnowledgeRecord, b = page as unknown as KnowledgeRecord
  if (a.next_offset !== request.offset) return null
  const joined: KnowledgeRecord = {
    ...b,
    ...(part === 'record' ? { body: `${a.body ?? ''}${b.body ?? ''}` } : {}),
    ...(part === 'evidence' ? { passages: [...(a.passages ?? []), ...(b.passages ?? [])] } : {}),
    ...(part === 'history' ? { history: [...(a.history ?? []), ...(b.history ?? [])] } : {}),
  }
  return { ...s, [part]: joined }
}

function answered(s: KnowledgeBotState, request: KnowledgeRead, answer: { ok: true; value: unknown } | { ok: false; error: string }): KnowledgeStep {
  const same = { state: s, reads: [] }
  if (request.epoch !== s.epoch || s.busy) return same
  const part = request.part
  const section = part !== 'records' && part !== 'sources'
  if (section && request.id !== s.wanted) return same
  if (request.check) {
    // Text stays only while a new read confirms its basis; anything else
    // (an error, another basis, a state that is not ready) clears it.
    const v = answer.ok ? (answer.value as { state?: unknown; basis?: unknown } | null) : null
    if (v && v.state === 'ready' && typeof v.basis === 'string' && v.basis === s.basis) return same
    return hasText(s) ? restart(s) : same
  }
  if (!answer.ok) {
    // The part leaves the screen with its error; other parts keep theirs.
    return { state: { ...s, [part]: null, errors: { ...s.errors, [part]: answer.error } } as KnowledgeBotState, reads: [] }
  }
  const value = answer.value as { state: string; basis?: unknown }
  if (!value || typeof value !== 'object' || typeof value.state !== 'string') {
    return { state: { ...s, [part]: null, errors: { ...s.errors, [part]: 'The review answered in an unknown form.' } } as KnowledgeBotState, reads: [] }
  }
  if (value.state !== 'ready') {
    const notReady = value as KnowledgeNotReady
    if (hasText(s)) return restart(s, { part, answer: notReady })
    return { state: { ...s, [part]: notReady, errors: { ...s.errors, [part]: null } } as KnowledgeBotState, reads: [] }
  }
  if (typeof value.basis !== 'string' || !value.basis) {
    return restart(s)
  }
  if (s.basis !== null && s.basis !== value.basis) return restart(s)
  const merged = merge({ ...s, basis: value.basis }, request, value as { state: 'ready'; basis: string })
  if (!merged) return same
  const next = { ...merged, errors: { ...merged.errors, [part]: null } }
  // Settled: every open part is ready on this basis.
  if (openReads(next).every(r => isReady(next[r.part]))) next.restarts = 0
  return { state: next, reads: [] }
}

export function applyKnowledge(state: KnowledgeBotState | undefined, event: KnowledgeEvent): KnowledgeStep {
  const s = state ?? initialKnowledge()
  switch (event.type) {
    case 'open': {
      const next = { ...cleared(s), open: true, restarts: 0 }
      return { state: next, reads: openReads(next) }
    }
    case 'refresh': {
      const next = { ...cleared(s), open: true, restarts: 0 }
      return { state: next, reads: openReads(next) }
    }
    case 'filter': {
      const next = { ...cleared(s), open: true, restarts: 0, filter: event.filter }
      return { state: next, reads: openReads(next) }
    }
    // The text leaves; the wanted record is read again on the next open.
    case 'collapse':
      return { state: { ...cleared(s), open: false, restarts: 0 }, reads: [] }
    case 'off':
      return { state: initialKnowledge(s.epoch + 1), reads: [] }
    // Time passes and the bot's other state changes without any Knowledge
    // write (a memory claim excluded, a day that ends): text on the screen
    // is checked again from time to time.
    case 'check':
      if (!s.open || s.busy || !hasText(s) || s.basis === null) return { state: s, reads: [] }
      return { state: s, reads: [{ epoch: s.epoch, part: 'records', check: true }] }
    case 'openRecord': {
      if (s.busy) return { state: s, reads: [] }
      const next: KnowledgeBotState = { ...s, wanted: event.id, record: null, evidence: null, history: null, errors: { ...s.errors, record: null, evidence: null, history: null } }
      return { state: next, reads: KNOWLEDGE_SECTIONS.map(part => ({ epoch: s.epoch, part, id: event.id })) }
    }
    case 'closeRecord':
      return { state: { ...s, wanted: null, record: null, evidence: null, history: null, errors: { ...s.errors, record: null, evidence: null, history: null } }, reads: [] }
    case 'readSources':
      if (s.busy) return { state: s, reads: [] }
      return { state: { ...s, sources: null, errors: { ...s.errors, sources: null } }, reads: [{ epoch: s.epoch, part: 'sources' }] }
    case 'more': {
      if (s.busy) return { state: s, reads: [] }
      const section = event.part !== 'records' && event.part !== 'sources'
      if (section && !s.wanted) return { state: s, reads: [] }
      return { state: s, reads: [{ epoch: s.epoch, part: event.part, ...(section ? { id: s.wanted! } : {}), ...(event.offset ? { offset: event.offset } : {}), ...(event.grants_offset ? { grants_offset: event.grants_offset } : {}) }] }
    }
    case 'answer':
      return answered(s, event.request, event.answer)
  }
}
