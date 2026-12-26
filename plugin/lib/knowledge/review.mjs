// Knowledge PR-E1: the owner's read-only review of one bot's store (records,
// one record, sources and grants). Every function takes a store context that
// host.openStoreReadOnly opened and only reads. Record and passage text come
// from the store's own read path (list, read), so the exclusion fences, the
// closed state of an unfinished exclusion and the exposure rules are the
// ones every knowledge_* tool uses. The review adds no text of its own: a
// source shows no title, URL or chat, only its metadata.
//
// Pure domain code: no imports outside lib/knowledge and Node built-ins.
import { createHash } from 'node:crypto'
import { CLAIM_KINDS, LIMITS, RECORD_KINDS, UUID } from './policy.mjs'
import { StoreError, closed, generation, grantView, list, originView, read, unfinished } from './store.mjs'
import { stateFingerprint } from './search.mjs'

export const REVIEW_PAGE = 25
export const REVIEW_SECTIONS = ['record', 'evidence', 'history']
export const REVIEW_LISTS = ['current', 'excluded']
const UNFINISHED_SHOWN = 20
const MAX_OFFSET = 1_000_000

const bad = what => new StoreError(`invalid review request (${what})`, 'bad_request')
const offsetOf = (v, what) => {
  if (v === undefined || v === null) return 0
  if (!Number.isInteger(v) || v < 0 || v > MAX_OFFSET) throw bad(what)
  return v
}

// Input checks for each view. Unknown fields are refused.
export function reviewArgs(view, input) {
  const args = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const allowed = { records: ['bot', 'list', 'kind', 'offset'], record: ['bot', 'id', 'section', 'offset'], sources: ['bot', 'offset', 'grants_offset'] }[view]
  if (!allowed) throw bad('view')
  for (const key of Object.keys(args)) if (!allowed.includes(key)) throw bad(key)
  if (view === 'records') {
    const which = args.list ?? 'current'
    if (!REVIEW_LISTS.includes(which)) throw bad('list')
    if (args.kind !== undefined && !RECORD_KINDS.includes(args.kind)) throw bad('kind')
    return { list: which, kind: args.kind, offset: offsetOf(args.offset, 'offset') }
  }
  if (view === 'record') {
    if (typeof args.id !== 'string' || !UUID.test(args.id)) throw bad('id')
    const section = args.section ?? 'record'
    if (!REVIEW_SECTIONS.includes(section)) throw bad('section')
    return { id: args.id, section, offset: offsetOf(args.offset, 'offset') }
  }
  return { offset: offsetOf(args.offset, 'offset'), grants_offset: offsetOf(args.grants_offset, 'grants_offset') }
}

// The exact response the adapter sends: every view is measured in this
// final shape, with its continuation offsets, when a page is chosen.
export const reviewResponse = (body, view, basis = BASIS_PLACEHOLDER) => ({ ...body, state: 'ready', view, basis })
const fits = (out, view) => Buffer.byteLength(JSON.stringify(reviewResponse(out, view))) <= LIMITS.responseBytes

// One opaque string for everything that decides what a review may show.
// The panel keeps text only while it stays equal, so it covers every input
// of the reads the views make (store.verified, list, read, fenceExcluded,
// closed, originView, grantView and the link check):
//   - the vault identity (state.sqlite's device and inode): a restored or
//     copied vault is another vault even at the same generation;
//   - the committed manifest, through search's stateFingerprint: the
//     generation and every records, revisions and sources row and every
//     fence, so also each exclusion, the closed state and the set of
//     unfinished exclusions, each source's exposure, provider and origin;
//   - the grants rows, and how many have passed their expiry at this moment
//     (a grant turns from active to expired by time alone);
//   - the UTC day (store's valid_until and expired);
//   - the record and source files: each folder and each file's size, times
//     and inode (host's folder stamp; a damaged or replaced file withholds
//     its record), without reading them;
//   - the bot's effective provider (hashed, never named): its own provider's
//     text is shown, any other is a locator;
//   - the link stamp (host.reviewLinks): the memory bank, relationships,
//     retained archive files and local day that every memory_ids and
//     entity_ids check reads, from the same state read as those checks, and
//     a stamp of its own when the state cannot be read.
// Read inside the same snapshot as the content.
const BASIS_LENGTH = 24
const BASIS_PLACEHOLDER = '0'.repeat(BASIS_LENGTH)
export function reviewBasis(ctx, { provider, links, folders, now }) {
  const { db } = ctx
  return db.snapshot(() => {
    const t = now.toISOString()
    const grants = db.all('SELECT * FROM grants ORDER BY id')
    const lapsed = grants.filter(g => !(g.expires_at > t)).length
    const parts = [String(ctx.vault || ''), stateFingerprint(db), grants, lapsed, t.slice(0, 10), folders ?? null, provider ?? null, links ?? null]
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, BASIS_LENGTH)
  })
}

// The store-wide facts every view carries: the generation, and whether an
// unfinished exclusion closes all source text (with the excluded record IDs
// it waits on, never their text).
function storeState(db) {
  const open = closed(db) ? unfinished(db) : []
  return { generation: generation(db), closed: open.length > 0, ...(open.length ? { unfinished: open.slice(0, UNFINISHED_SHOWN), unfinished_total: open.length } : {}) }
}

// Fill out[key] from rows until the page or the response limit is reached.
// Each step is measured with the continuation offset it would send.
function fill(out, key, nextKey, rows, offset, total, show, view) {
  out[key] = []
  let next = offset
  out[nextKey] = next < total ? next : null
  for (const row of rows) {
    out[key].push(show(row))
    out[nextKey] = next + 1 < total ? next + 1 : null
    if (!fits(out, view)) {
      out[key].pop()
      out[nextKey] = next < total ? next : null
      if (!out[key].length) throw new StoreError('one entry does not fit in one response', 'too_large')
      break
    }
    next++
  }
  return out[nextKey]
}

// Records: the current list through store.list (excluded and withheld
// records are left out there, withheld ones counted), or the excluded list,
// which names only each record's ID and exclusion date.
export function reviewRecords(ctx, { list: which = 'current', kind, offset = 0, now, linkStatus }) {
  const { db } = ctx
  return db.snapshot(() => {
    const head = storeState(db)
    const excludedTotal = Number(db.get("SELECT COUNT(*) AS n FROM records WHERE status = 'excluded'").n)
    if (which === 'excluded') {
      const out = { ...head, list: 'excluded', offset, total: excludedTotal, excluded_total: excludedTotal, next_offset: null }
      const rows = db.all("SELECT id, excluded FROM records WHERE status = 'excluded' ORDER BY updated_at DESC, id LIMIT ? OFFSET ?", REVIEW_PAGE, offset)
      fill(out, 'records', 'next_offset', rows, offset, excludedTotal, row => ({ id: row.id, state: 'excluded', excluded_at: atOf(row.excluded) }), 'records')
      return out
    }
    // list() counts its offsets in rows examined, so a page that does not
    // fit in this final shape is asked for again with one record fewer.
    for (let limit = REVIEW_PAGE; limit > 0; limit--) {
      const page = list(ctx, { args: { offset, limit, ...(kind ? { kind } : {}) }, now, linkStatus })
      const out = { ...head, list: 'current', ...(kind ? { kind } : {}), offset, total: page.total, withheld: page.withheld, excluded_total: excludedTotal, next_offset: page.next_offset, records: [] }
      for (const r of page.records) out.records.push({ id: r.id, title: r.title, kind: r.kind, ...(r.claim_kind && CLAIM_KINDS.includes(r.claim_kind) ? { claim_kind: r.claim_kind } : {}), revision: r.revision, updated_at: r.updated_at, ...(r.event_date ? { event_date: r.event_date } : {}), ...(r.expired ? { expired: true } : {}), state: r.corrected ? 'corrected' : 'current' })
      if (fits(out, 'records')) return out
      if (page.records.length < limit) limit = page.records.length
    }
    throw new StoreError('one entry does not fit in one response', 'too_large')
  })
}

function atOf(json) {
  try { const at = JSON.parse(json)?.at; return typeof at === 'string' ? at : null } catch { return null }
}

// One record section through store.read with the bot's own provider: the
// body window, the cited passages (local_only, other-provider, excluded and
// closed passages come back as locators only) or the revision history.
export function reviewRecord(ctx, { id, section = 'record', offset = 0, facts, now, linkStatus }) {
  const { db } = ctx
  return db.snapshot(() => {
    const head = storeState(db)
    let limit = section === 'history' ? REVIEW_PAGE : LIMITS.readWindowChars
    for (;;) {
      const { authority: _authority, ...got } = read(ctx, { args: { id, section, offset, limit }, facts, now, linkStatus })
      const state = got.excluded ? 'excluded' : got.withheld === true ? 'withheld' : section === 'evidence' ? null : got.corrected ? 'corrected' : 'current'
      const out = { ...head, section, ...got, ...(state ? { record_state: state } : {}) }
      if (fits(out, 'record')) return out
      if (limit <= 256 || section === 'history') throw new StoreError('the section does not fit in one response', 'too_large')
      limit = Math.floor(limit / 2)
    }
  })
}

// Sources and the owner's grants: metadata only. A source shows its kind,
// exposure, whether it was captured for this bot's provider, completeness,
// capture date and size; never its title, URL, chat or text. A grant shows
// whether this provider may use it: an agent_readable grant made for another
// provider needs the owner's approval again (never the provider's name).
export function reviewSources(ctx, { offset = 0, grants_offset = 0, facts, now }) {
  const { db } = ctx
  return db.snapshot(() => {
    const head = storeState(db)
    const total = Number(db.get('SELECT COUNT(*) AS n FROM sources').n)
    const grantsTotal = Number(db.get('SELECT COUNT(*) AS n FROM grants').n)
    const out = { ...head, offset, total, next_offset: null, sources: [], grants_offset, grants_total: grantsTotal, grants_next_offset: null, grants: [] }
    const rows = db.all('SELECT id, provider, bytes, lines, exposure, complete, captured_at, origin FROM sources ORDER BY captured_at DESC, id LIMIT ? OFFSET ?', REVIEW_PAGE, offset)
    fill(out, 'sources', 'next_offset', rows, offset, total, src => {
      const origin = originView(src)
      return {
        id: src.id,
        kind: origin ? (origin.kind || 'unknown') : 'text',
        exposure: src.exposure,
        this_provider: src.provider === facts.provider,
        complete: Boolean(src.complete),
        ...(origin?.kind === 'url' && origin.truncated ? { truncated: true } : {}),
        captured_at: src.captured_at,
        lines: src.lines,
        bytes: src.bytes,
      }
    }, 'sources')
    const t = now.toISOString()
    const grants = db.all('SELECT * FROM grants ORDER BY approved_at DESC, rowid DESC LIMIT ? OFFSET ?', REVIEW_PAGE, grants_offset)
    fill(out, 'grants', 'grants_next_offset', grants, grants_offset, grantsTotal, row => {
      const g = grantView(row)
      const state = g.revoked ? 'revoked' : g.expires_at > t ? 'active' : 'expired'
      return { id: g.id, kind: g.kind, resource: g.resource, exposure: g.exposure, this_provider: g.exposure !== 'agent_readable' || g.provider === facts.provider, upkeep: g.upkeep, approved_at: g.approved_at, expires_at: g.expires_at, state, ...(g.revoked ? { revoked_at: atOf(row.revoked) } : {}) }
    }, 'sources')
    return out
  })
}
