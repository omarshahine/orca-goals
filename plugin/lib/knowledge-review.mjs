// The panel's adapter for the Knowledge review (PR-E1): the flag and Node
// checks, the read-only store open, and plain states. It keeps the panel
// apart from lib/knowledge, which never imports panel code.
//
// Trust boundary (docs/design/knowledge.md, PR-E1 result): the panel's
// worker requests are reachable by agents too (orca plugin shot renders the
// installed panel and drives its controls; orca plugin dev request calls a
// development copy), so every reply is treated as model-readable. Source text
// follows the store's own read rules for the bot's provider: local_only and
// other-provider text comes back as a locator only.
//
// Errors name only their kind: no path, ID or text.
import { LIMITS } from './knowledge/policy.mjs'
import { NODE_FLOOR, nodeSupported } from './knowledge/sqlite.mjs'
import { REVIEW_URI_FLOOR, knowledgeFlagState, openStoreReadOnly, providerOf, reviewLinks } from './knowledge/host.mjs'
import { reviewArgs, reviewBasis, reviewRecord, reviewRecords, reviewResponse, reviewSources } from './knowledge/review.mjs'
import { visible } from './knowledge/store.mjs'

const VIEWS = { records: reviewRecords, record: reviewRecord, sources: reviewSources }
const STATES = { busy: 'busy', state_unreadable: 'damaged', damaged: 'damaged', outdated: 'outdated' }
const KINDS = new Set(['bad_request', 'not_found', 'too_large', 'unavailable', 'storage_unavailable'])

function failed(err) {
  const code = err && typeof err.code === 'string' ? err.code : null
  if (code === 'review_node') return { state: 'node_too_old', floor: REVIEW_URI_FLOOR, review: true }
  if (code && STATES[code]) return { state: STATES[code] }
  return { state: 'error', kind: code && KINDS.has(code) ? code : 'unavailable' }
}

const fits = out => Buffer.byteLength(JSON.stringify(out)) <= LIMITS.responseBytes

// duringRead: a test hook that runs inside the read, after the content.
export async function knowledgeReview(home, view, input, { env = process.env, now = new Date(), nodeVersion, duringRead } = {}) {
  const flag = knowledgeFlagState(home)
  if (flag !== 'on') return { state: 'off', ...(flag === 'unknown' ? { flag: 'unknown' } : {}) }
  // Before SQLite loads, as openStore does.
  if (!nodeSupported(nodeVersion)) return { state: 'node_too_old', floor: NODE_FLOOR }
  let args
  try { args = reviewArgs(view, input) } catch (err) { return failed(err) }
  let store
  try { store = await openStoreReadOnly(home, env, { nodeVersion }) } catch (err) { return failed(err) }
  if (!store) return { state: 'empty' }
  try {
    const provider = providerOf(home)
    // One read of the bot's state for both the link checks and their stamp.
    const links = reviewLinks(home, env, now)
    const folders = store.ctx.folders()
    // The content and its basis come from one snapshot.
    const { body, basis } = store.ctx.db.snapshot(() => ({
      body: visible(store.ctx, VIEWS[view](store.ctx, { ...args, facts: { provider }, now, linkStatus: links.linkStatus })),
      basis: reviewBasis(store.ctx, { provider, links: links.stamp, folders, now }),
      _: duringRead?.(),
    }))
    // A writer that appeared while an immutable read ran: the read may be
    // stale (it could miss an exclusion), so it is discarded.
    if (!store.stillCurrent()) return { state: 'busy' }
    // The provider, the flag, the files or the bot's state changed during
    // the read: its basis is not the one it was read under.
    if (knowledgeFlagState(home) !== 'on' || providerOf(home) !== provider) return { state: 'busy' }
    if (JSON.stringify(store.ctx.folders()) !== JSON.stringify(folders) || reviewLinks(home, env, now).stamp !== links.stamp) return { state: 'busy' }
    const out = reviewResponse(body, view, basis)
    return fits(out) ? out : { state: 'error', kind: 'too_large' }
  } catch (err) {
    return store.stillCurrent() ? failed(err) : { state: 'busy' }
  } finally {
    store.close()
  }
}
