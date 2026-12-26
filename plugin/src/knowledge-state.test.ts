// Unit tests for applyKnowledge: the one rule for Knowledge text in the panel.
// All data is synthetic.
import { assert, test } from 'orca/testing'
import { applyKnowledge, initialKnowledge, KNOWLEDGE_PARTS, MAX_RESTARTS, type KnowledgeBotState, type KnowledgeEvent, type KnowledgePart, type KnowledgeRead } from './knowledge-state'

const ID = '11111111-1111-4111-8111-111111111111'
const head = (basis: string) => ({ state: 'ready', generation: 4, closed: false, basis })
const pages = {
  records: (basis: string, over: Record<string, unknown> = {}) => ({ ...head(basis), view: 'records', list: 'current', offset: 0, total: 3, withheld: 0, excluded_total: 0, next_offset: null, records: [{ id: ID, title: 'Synthetic title', state: 'current' }], ...over }),
  record: (basis: string, over: Record<string, unknown> = {}) => ({ ...head(basis), view: 'record', section: 'record', id: ID, body: 'Synthetic body', next_offset: null, ...over }),
  evidence: (basis: string, over: Record<string, unknown> = {}) => ({ ...head(basis), view: 'record', section: 'evidence', id: ID, next_offset: null, passages: [{ index: 0, text: 'Synthetic passage' }], ...over }),
  history: (basis: string, over: Record<string, unknown> = {}) => ({ ...head(basis), view: 'record', section: 'history', id: ID, next_offset: null, history: [{ revision: 1, author: 'bot' }], ...over }),
  sources: (basis: string, over: Record<string, unknown> = {}) => ({ ...head(basis), view: 'sources', offset: 0, total: 1, next_offset: null, sources: [{ id: 's1' }], grants_offset: 0, grants_total: 0, grants_next_offset: null, grants: [], ...over }),
}

type Run = { state: KnowledgeBotState; reads: KnowledgeRead[] }
function step(run: Run, event: KnowledgeEvent): Run {
  const out = applyKnowledge(run.state, event)
  return { state: out.state, reads: out.reads }
}
const ok = (request: KnowledgeRead, value: unknown): KnowledgeEvent => ({ type: 'answer', request, answer: { ok: true, value } })
const fail = (request: KnowledgeRead, error: string): KnowledgeEvent => ({ type: 'answer', request, answer: { ok: false, error } })
const readOf = (run: Run, part: KnowledgePart) => run.reads.find(r => r.part === part)!

// Open, open the record, and answer every read at one basis.
function loaded(basis = 'A'): Run {
  let run = step({ state: initialKnowledge(), reads: [] }, { type: 'open' })
  const first = run.reads
  run = step(run, { type: 'openRecord', id: ID })
  for (const r of [...first, ...run.reads]) run = step(run, ok(r, pages[r.part](basis)))
  return run
}
const texts = (s: KnowledgeBotState) => KNOWLEDGE_PARTS.filter(p => s[p]?.state === 'ready')

test('applyKnowledge: one basis loads every part, and an answer from an old epoch is dropped', () => {
  const run = loaded()
  assert.deepEqual(texts(run.state), KNOWLEDGE_PARTS)
  assert.equal(run.state.basis, 'A')
  const stale = { epoch: run.state.epoch - 1, part: 'evidence' as const, id: ID }
  const after = step(run, ok(stale, pages.evidence('B')))
  assert.equal(after.state, run.state)
  assert.deepEqual(after.reads, [])
})

test('applyKnowledge: a new basis seen by any part clears every other part and reads again what is open', () => {
  for (const a of KNOWLEDGE_PARTS) {
    for (const b of KNOWLEDGE_PARTS) {
      if (a === b) continue
      const run = loaded()
      assert.equal(run.state[b]?.state, 'ready')
      // Part a reads its next page (or again) and sees another basis.
      const request: KnowledgeRead = { epoch: run.state.epoch, part: a, ...(a === 'records' || a === 'sources' ? {} : { id: ID }) }
      const out = step(run, ok(request, pages[a]('B')))
      assert.equal(out.state[b], null, `${a} -> ${b}`)
      assert.equal(out.state[a], null, `${a} itself`)
      assert.equal(out.state.basis, null)
      assert.equal(out.state.epoch, run.state.epoch + 1)
      assert.deepEqual(out.reads.map(r => r.part).sort(), [...KNOWLEDGE_PARTS].sort(), `${a}: everything open is read again`)
      assert.ok(out.reads.every(r => r.epoch === out.state.epoch))
      // A not-ready answer in part a while b has text: b leaves too.
      const busy = step(run, ok(request, { state: 'busy' }))
      assert.equal(busy.state[b], null, `${a} busy -> ${b}`)
      assert.deepEqual(busy.state[a], { state: 'busy' })
      assert.ok(!busy.reads.some(r => r.part === a))
    }
  }
})

test('applyKnowledge: generation, closed state and provider changes are all one basis change', () => {
  // The server hashes the generation, the closed state with its unfinished
  // set and the provider into one basis; any of them changes it.
  for (const changed of ['generation-5', 'closed-with-unfinished', 'provider-other', 'provider-unknown']) {
    let run = loaded('base')
    run = step(run, { type: 'more', part: 'evidence', offset: 1 })
    // Between evidence pages, the provider (or anything else) changed.
    const out = step(run, ok(run.reads[0], pages.evidence(changed, { offset: 1, passages: [{ index: 1, text: null, withheld: 'other provider' }] })))
    assert.equal(out.state.evidence, null, changed)
    assert.equal(out.state.record, null, changed)
    assert.ok(!JSON.stringify(out.state).includes('Synthetic passage'), changed)
  }
})

test('applyKnowledge: a records error stays while sources succeed, and a part with an error has no data', () => {
  let run = step({ state: initialKnowledge(), reads: [] }, { type: 'open' })
  const [records, sources] = [readOf(run, 'records'), readOf(run, 'sources')]
  run = step(run, fail(records, 'synthetic failure'))
  run = step(run, ok(sources, pages.sources('A')))
  assert.equal(run.state.errors.records, 'synthetic failure')
  assert.equal(run.state.records, null)
  assert.equal(run.state.sources?.state, 'ready')
  // The reverse order too.
  let other = step({ state: initialKnowledge(), reads: [] }, { type: 'open' })
  const reads = other.reads
  other = step(other, ok(reads.find(r => r.part === 'sources')!, pages.sources('A')))
  other = step(other, fail(reads.find(r => r.part === 'records')!, 'synthetic failure'))
  assert.equal(other.state.errors.records, 'synthetic failure')
  assert.equal(other.state.errors.sources, null)
})

test('applyKnowledge: withheld counts add up over the pages of one basis', () => {
  let run = step({ state: initialKnowledge(), reads: [] }, { type: 'open' })
  run = step(run, ok(readOf(run, 'records'), pages.records('A', { withheld: 2, next_offset: 25 })))
  run = step(run, { type: 'more', part: 'records', offset: 25 })
  run = step(run, ok(run.reads[0], pages.records('A', { withheld: 0, offset: 25, next_offset: 50, records: [{ id: 'r2', state: 'current' }] })))
  run = step(run, { type: 'more', part: 'records', offset: 50 })
  run = step(run, ok(run.reads[0], pages.records('A', { withheld: 1, offset: 50, records: [] })))
  const list = run.state.records as { withheld: number; records: unknown[] }
  assert.equal(list.withheld, 3)
  assert.equal(list.records.length, 2)
})

test('applyKnowledge: a page that does not continue what is shown is dropped', () => {
  let run = loaded()
  const late = { epoch: run.state.epoch, part: 'records' as const, offset: 25 }
  const out = step(run, ok(late, pages.records('A', { offset: 25 })))
  assert.equal(out.state, run.state)
  run = step(run, { type: 'closeRecord' })
  const section = step(run, ok({ epoch: run.state.epoch, part: 'record', id: ID }, pages.record('A')))
  assert.equal(section.state.record, null, 'a record that was closed is not shown again')
})

test('applyKnowledge: a basis that never settles shows busy after a bounded number of reads', () => {
  let run = loaded()
  let n = 0
  for (; n < 10 && !run.state.busy; n++) {
    const r: KnowledgeRead = run.reads[0] ?? { epoch: run.state.epoch, part: 'records' }
    run = step(run, ok(r, pages[r.part](`moving-${n}`)))
    if (!run.state.busy) {
      // Every other read of this round answers at the first basis.
      for (const other of run.reads.slice(1)) run = step(run, ok(other, pages[other.part](`moving-${n}`)))
    }
  }
  assert.equal(run.state.busy, true)
  assert.equal(n, MAX_RESTARTS + 1)
  assert.deepEqual(run.reads, [])
  assert.deepEqual(texts(run.state), [])
  // Nothing is read until the owner asks again.
  assert.deepEqual(step(run, { type: 'more', part: 'records', offset: 25 }).reads, [])
  const again = step(run, { type: 'refresh' })
  assert.equal(again.state.busy, false)
  assert.equal(again.state.restarts, 0)
  assert.ok(again.reads.length > 0)
})

test('applyKnowledge: collapse, close, filter change, refresh and a bot turned off clear the text', () => {
  const run = loaded()
  for (const event of [{ type: 'collapse' }, { type: 'refresh' }, { type: 'filter', filter: { list: 'excluded', kind: 'all' } }, { type: 'off' }] as KnowledgeEvent[]) {
    const out = step(run, event)
    assert.deepEqual(texts(out.state), [], event.type)
    assert.ok(out.state.epoch > run.state.epoch, event.type)
  }
  const closed = step(run, { type: 'closeRecord' })
  assert.deepEqual(texts(closed.state), ['records', 'sources'])
  assert.equal(closed.state.wanted, null)
  // Off forgets the record too; collapse keeps it for the next open.
  assert.equal(step(run, { type: 'off' }).state.wanted, null)
  const reopened = step(step(run, { type: 'collapse' }), { type: 'open' })
  assert.deepEqual(reopened.reads.map(r => r.part).sort(), [...KNOWLEDGE_PARTS].sort())
})
