import { isLiveRun } from '../run-status.mjs'
// Explicit, expiring per-kind grants. Defaults never enable an outward action.
// An intent is committed before dispatch. Uncertain writes are verified, never
// blindly repeated; a checkpoint is not evidence that a provider write happened.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { finishGoalReview, goalReview, requireChat, defaultOrca } from '../approval.mjs'
import { createAtomicExclusiveInHome, readJson, readText } from '../files.mjs'
import { githubActions } from '../github-actions.mjs'
import { readState, updateState } from '../state.mjs'
import { readGoal, inputState } from './goals.mjs'

const sameName = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
const KINDS = ['github.issue_comment', 'github.issue_add_labels']
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const planHash = (home, slug) => hash(readText(join(home, 'goals', slug, 'GOAL.md'), ''))
const receiptPath = id => `mind/actions/${id}.json`
function goal(home, slug, env) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) throw new Error('invalid goal slug')
  const g = readGoal(home, slug, env)
  if (!g || g.status !== 'active' || g.flags.includes('unregistered')) throw new Error('actions require an active registered goal')
  return g
}
function config(args, home, env, now) {
  const g = goal(home, args.slug, env)
  if (!KINDS.includes(args.kind)) throw new Error('unsupported action kind')
  if (typeof args.repository !== 'string' || !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(args.repository) || args.repository.split('/').some(x => ['.', '..'].includes(x))) throw new Error('repository must be an exact owner/repo on github.com')
  if (!Array.isArray(args.issues) || !args.issues.length || args.issues.length > 100 || !args.issues.every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('issues must list 1–100 exact positive issue numbers')
  if (typeof args.account !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(args.account)) throw new Error('account must be the approved GitHub login')
  const expires = Date.parse(args.expires_at)
  if (!Number.isFinite(expires) || expires <= now.getTime() || expires > now.getTime() + 30 * 86400000) throw new Error('expires_at must be a future date within 30 days')
  if (!Number.isSafeInteger(args.max_actions) || args.max_actions < 1 || args.max_actions > 100) throw new Error('max_actions must be 1–100 (1 grants one dispatch only)')
  const labels = args.labels ?? []
  if (!Array.isArray(labels) || labels.length > 20 || !labels.every(x => typeof x === 'string' && x.trim() && x.length <= 50 && !/[\r\n]/.test(x))) throw new Error('labels must be exact label names, at most 20')
  if (args.kind === KINDS[1] && !labels.length) throw new Error('a label grant requires allowed labels')
  if (args.kind === KINDS[0] && labels.length) throw new Error('comment grants do not authorize labels')
  return { slug: g.slug, kind: args.kind, repository: args.repository.toLowerCase(), issues: [...new Set(args.issues)].sort((a, b) => a - b), account: args.account, labels: [...new Set(labels)].sort(), expires_at: new Date(expires).toISOString(), max_actions: args.max_actions, goalHash: planHash(home, g.slug) }
}
function payload(args, grant) {
  if (typeof args.repository !== 'string' || args.repository.toLowerCase() !== grant.repository || !grant.issues.includes(args.issue)) throw new Error('target is outside the approved grant scope')
  if (grant.kind === KINDS[0]) {
    if (typeof args.body !== 'string' || !args.body.trim() || args.body.length > 4000 || args.labels !== undefined || args.body.includes('orca-goals-action:')) throw new Error('comment payload requires body only, maximum 4000 characters')
    return { body: args.body.trim() }
  }
  if (args.body !== undefined || !Array.isArray(args.labels) || !args.labels.length || !args.labels.every(x => grant.labels.some(label => sameName(label, x)))) throw new Error('label payload must stay within the approved labels')
  return { labels: [...new Set(args.labels)].sort() }
}
function record(home, id, env) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('invalid action id')
  return readState(home, env).actions?.[id] || readJson(join(home, receiptPath(id)), null)
}
function boundedActions(home, actions) {
  const entries = Object.entries(actions)
  while (entries.length > 128) {
    const prune = entries.findIndex(([id, a]) => ['confirmed', 'abandoned', 'failed'].includes(a.status) && readJson(join(home, receiptPath(id)), null)?.signature === a.signature)
    if (prune < 0) throw new Error('resolve pending action receipts before executing more actions')
    entries.splice(prune, 1)
  }
  return Object.fromEntries(entries)
}
function persist(home, action, env) {
  let saved
  updateState(home, s => {
    const current = s.actions?.[action.id] || readJson(join(home, receiptPath(action.id)), null)
    if (current && current.signature !== action.signature) throw new Error('action receipt signature changed')
    saved = current && ['confirmed', 'abandoned', 'failed'].includes(current.status) ? current : action
    const g = s.goals?.[saved.slug]
    // Keep the open occurrence's failed evidence with the goal, independently
    // of the bounded recent receipt index. Never permit an advanced checkpoint.
    const failed = saved.status === 'failed' && g && Object.values(g.checkinSnapshots || {}).some(snapshot => snapshot.revision === (g.checkpointRevision || 0) && snapshot.cadence?.key === saved.cadence_key)
      ? { ...s.goals, [saved.slug]: { ...g, failedActionCadences: [...new Set([...(g.failedActionCadences || []), saved.cadence_key])] } }
      : s.goals
    return { ...s, goals: failed, actions: boundedActions(home, { ...s.actions, [action.id]: saved }) }
  }, env)
  if (['confirmed', 'abandoned', 'failed'].includes(saved.status)) createAtomicExclusiveInHome(home, receiptPath(saved.id), JSON.stringify(saved) + '\n', env)
  return saved
}
function assertSnapshot(home, s, args, env, session) {
  if (!session.actionCheckins?.has(args.slug) || session.checkins?.get(args.slug)?.run_id !== args.run_id) throw new Error('non-cadence or foreign snapshot: verified goal-checkin context and this session’s begin snapshot are required')
  const g = goal(home, args.slug, env)
  const rec = s.goals[g.slug]
  const snapshot = rec.checkinSnapshots?.[args.run_id]
  if (s.paused || !snapshot?.cadence || snapshot.revision !== args.expected_revision || (rec.checkpointRevision || 0) !== args.expected_revision || snapshot.goalHash !== planHash(home, args.slug)) throw new Error('stale or non-cadence check-in; begin again before executing actions')
  return snapshot
}

export function actionTools({ bot, home, env = process.env, clock = () => new Date(), orca = null, github = null, session = {} }) {
  const cli = () => orca || (orca = defaultOrca(env))
  const api = () => github || (github = githubActions(env))
  const account = async expected => {
    const client = api().forAccount ? await api().forAccount(expected) : api()
    if (!sameName((await client.request('GET', 'user'))?.login, expected)) throw new Error('GitHub account differs from the approved account; no action was dispatched')
    return client
  }
  const base = { slug: { type: 'string' } }
  return [
    {
      name: 'goal_action_authorize',
      description: 'In an owner chat, request a bound Approve / Not now item ask for ONE GitHub action kind, exact repository/issues/account, allowed labels, expiry (at most 30 days) and dispatch budget. max_actions 1 is one-time permission; larger budgets allow recurring dispatches on the approved cadence. Existing goals remain read-only without a grant. Typed approval remains a fallback.',
      inputSchema: { type: 'object', properties: { ...base, kind: { type: 'string', enum: KINDS }, repository: { type: 'string' }, issues: { type: 'array', items: { type: 'integer' } }, account: { type: 'string' }, labels: { type: 'array', items: { type: 'string' } }, expires_at: { type: 'string' }, max_actions: { type: 'integer' } }, required: ['slug', 'kind', 'repository', 'issues', 'account', 'expires_at', 'max_actions'] },
      handler: async args => {
        await requireChat(home, env, { bot, orca: cli() })
        const c = config(args, home, env, clock()); const id = hash(c)
        const legacyItem = readGoal(home, c.slug, env).item
        const legacyParams = { ...c, item: legacyItem }
        const grants = readState(home, env).actionGrants || {}
        const old = grants[id] || grants[hash(legacyParams)]
        if (old && old.used >= old.max_actions) throw new Error('this grant is exhausted; request a new expiry for a fresh owner approval')
        if (old && !old.revoked) {
          await finishGoalReview(cli(), old.approval)
          return { grant: old }
        }
        if (old?.revoked) throw new Error('this grant was revoked; request a new expiry for a fresh approval')
        const result = await goalReview({ home, env, clock, orca: cli(), legacyItem, legacyParams, title: `Authorize action: ${c.slug}`, verb: 'authorize-action', target: `${c.slug}:${c.kind}`, params: c, describe: `allow ${c.kind} for goal ${c.slug} as ${c.account} on github.com/${c.repository}, issues ${c.issues.join(', ')}, labels ${JSON.stringify(c.labels)}, at most ${c.max_actions} dispatches until ${c.expires_at}. Each dispatch can publish outward; this does not authorize other action kinds.${c.kind === KINDS[1] ? ' Adding labels can create approved labels missing from the repository, changing repository label metadata.' : ''}`, commit: (s, evidence) => {
          goal(home, c.slug, env)
          if (planHash(home, c.slug) !== c.goalHash) throw new Error('goal changed before action approval')
          if (s.actionGrants?.[id]) throw new Error('this grant already exists or was revoked; request a new expiry for a new approval')
          return { ...s, actionGrants: { ...s.actionGrants, [id]: { ...c, id, item: evidence.item, used: 0, approval: evidence } } }
        } })
        await finishGoalReview(cli(), result.evidence)
        return result.approved ? { grant: readState(home, env).actionGrants[id] } : { needs_approval: true, ...result }
      },
    },
    {
      name: 'goal_action_revoke',
      description: 'In an owner chat, revoke a specific action grant with a bound approval ask. It blocks new dispatches; it cannot recall a provider request already sent.',
      inputSchema: { type: 'object', properties: { grant_id: { type: 'string' } }, required: ['grant_id'] },
      handler: async ({ grant_id }) => {
        await requireChat(home, env, { bot, orca: cli() })
        const grant = readState(home, env).actionGrants?.[grant_id]
        if (!grant) throw new Error('no such action grant')
        if (grant.revoked) {
          await finishGoalReview(cli(), grant.revokedBy)
          return { revoked: true, grant_id }
        }
        const result = await goalReview({ home, env, clock, orca: cli(), legacyItem: grant.approval?.reviewItem ? null : grant.item, title: `Revoke action: ${grant.slug}`, verb: 'revoke-action', target: grant_id, params: { grant_id }, describe: `revoke ${grant.kind} permission for ${grant.slug}`, commit: (s, evidence) => ({ ...s, actionGrants: { ...s.actionGrants, [grant_id]: { ...s.actionGrants[grant_id], revoked: clock().toISOString(), revokedBy: evidence } } }) })
        await finishGoalReview(cli(), result.evidence)
        return result.approved ? { revoked: true, grant_id } : { needs_approval: true, ...result }
      },
    },
    {
      name: 'goal_action_status',
      description: 'Read action grants and bounded recent intents/receipts. Uncertain means a write may have happened: recover by action_id, never retry the outward write with another id.',
      inputSchema: { type: 'object', properties: { action_id: { type: 'string' } } },
      handler: ({ action_id }) => action_id ? { action: record(home, action_id, env) } : { grants: Object.values(readState(home, env).actionGrants || {}), actions: Object.values(readState(home, env).actions || {}) },
    },
    {
      name: 'goal_action_execute',
      description: 'Execute a saved-evidence action within an owner-approved kind/scope/budget, from a cadence-bound check-in snapshot. One immutable action per target/kind/occurrence. Returns the durable confirmed, failed, uncertain or abandoned status. Definite rejections are failed; uncertainty never authorizes another write. Other outward tools remain forbidden.',
      inputSchema: { type: 'object', properties: { ...base, grant_id: { type: 'string' }, run_id: { type: 'string' }, expected_revision: { type: 'integer' }, repository: { type: 'string' }, issue: { type: 'integer' }, body: { type: 'string' }, labels: { type: 'array', items: { type: 'string' } }, inputs: { type: 'array', items: { type: 'string' } } }, required: ['slug', 'grant_id', 'run_id', 'expected_revision', 'repository', 'issue', 'inputs'] },
      handler: async args => {
        let state = readState(home, env)
        const grant = state.actionGrants?.[args.grant_id]
        if (!grant || grant.slug !== args.slug) throw new Error('no action grant for this goal')
        const body = payload(args, grant)
        const snapshot = assertSnapshot(home, state, args, env, session)
        if (!Array.isArray(args.inputs) || !args.inputs.length || args.inputs.length > 100 || !args.inputs.every(id => typeof id === 'string' && id.length <= 500 && inputState(home, args.slug, id) !== 'unsaved')) throw new Error('save 1–100 action evidence inputs before executing (source ids at most 500 characters)')
        const id = hash([args.slug, snapshot.cadence.key, grant.kind, grant.repository, args.issue])
        const signature = hash(body)
        const prior = record(home, id, env)
        if (prior) { if (prior.signature !== signature) throw new Error('this cadence action already has a different payload'); return prior }
        const context = session.actionCheckins.get(args.slug)
        const runs = await cli().automationRuns(context.automationId)
        if (!runs?.some(r => r.id === context.runId && r.chatSessionId === context.sessionId && r.automationId === context.automationId && isLiveRun(r))) throw new Error('goal-checkin run is no longer active; no action was dispatched')
        const client = await account(grant.account)
        let claimed = false; let action
        updateState(home, s => {
          claimed = false
          assertSnapshot(home, s, args, env, session)
          if (!args.inputs.every(id => inputState(home, args.slug, id) !== 'unsaved')) throw new Error('saved evidence was removed before dispatch')
          const current = s.actionGrants?.[args.grant_id]
          if (!current || current.revoked || Date.parse(current.expires_at) <= clock().getTime() || current.used >= current.max_actions || current.goalHash !== planHash(home, args.slug)) throw new Error('grant is expired, exhausted, revoked or stale')
          const existing = s.actions?.[id] || readJson(join(home, receiptPath(id)), null)
          if (existing) { if (existing.signature !== signature) throw new Error('this cadence action already has a different payload'); action = existing; return s }
          if (Object.values(s.actions || {}).some(a => a.slug === args.slug && a.kind === grant.kind && a.repository === grant.repository && a.issue === args.issue && a.status === 'uncertain')) throw new Error('recover or owner-abandon the outstanding uncertain action for this target first')
          action = { id, signature, slug: args.slug, kind: grant.kind, repository: grant.repository, issue: args.issue, account: grant.account, payload: body, inputs: [...new Set(args.inputs)], cadence_key: snapshot.cadence.key, run_id: args.run_id, grant_id: grant.id, at: clock().toISOString(), status: 'uncertain', reason: 'Dispatch intent recorded; provider result not yet verified' }
          claimed = true
          return { ...s, actions: boundedActions(home, { ...s.actions, [id]: action }), actionGrants: { ...s.actionGrants, [grant.id]: { ...current, used: current.used + 1 } } }
        }, env)
        if (!claimed) return action
        try {
          const path = `repos/${grant.repository}/issues/${args.issue}/${grant.kind === KINDS[0] ? 'comments' : 'labels'}`
          const sent = grant.kind === KINDS[0] ? { body: `${body.body}\n\n<!-- orca-goals-action:${id} -->` } : body
          const response = await client.request('POST', path, sent)
          if (grant.kind === KINDS[0] ? !Number.isSafeInteger(response?.id) || response.body !== sent.body || !sameName(response.user?.login, grant.account) : !Array.isArray(response) || !body.labels.every(label => response.some(x => sameName(x.name, label)))) throw new Error('provider outcome was not verified')
          return persist(home, { ...action, status: 'confirmed', reason: null, result: grant.kind === KINDS[0] ? { comment_id: response.id, url: response.html_url } : { labels: body.labels } }, env)
        } catch (err) {
          const outcome = err.definitive === true
            ? { ...action, status: 'failed', reason: `GitHub rejected the request (${err.status}); no write was accepted`, result: { http_status: err.status } }
            : { ...action, reason: 'Provider write or receipt recording uncertain; use goal_action_recover. Never dispatch again for this occurrence.' }
          try { return persist(home, outcome, env) }
          catch {
            // The state may already have confirmed the write before only the
            // receipt file failed. Return that durable result rather than lie.
            const saved = record(home, id, env)
            return { ...(saved || outcome), receipt_warning: 'Local receipt recording incomplete; use goal_action_recover to finish it.' }
          }
        }
      },
    },
    {
      name: 'goal_action_abandon',
      description: 'After provider inspection, ask the owner to abandon an uncertain intent with a bound Approve / Not now item ask. This never repeats or undoes the write, never refunds its budget, and retains the receipt. Future cadences can proceed only after this explicit decision.',
      inputSchema: { type: 'object', properties: { action_id: { type: 'string' }, reason: { type: 'string' } }, required: ['action_id', 'reason'] },
      handler: async ({ action_id, reason }) => {
        await requireChat(home, env, { bot, orca: cli() })
        const action = record(home, action_id, env)
        if (!action) throw new Error('no such action receipt')
        if (action.status !== 'uncertain') {
          await finishGoalReview(cli(), action.resolution)
          return action.status === 'abandoned' ? persist(home, action, env) : action
        }
        if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000) throw new Error('reason is required, maximum 2000 characters')
        const grant = readState(home, env).actionGrants?.[action.grant_id]
        if (!grant) throw new Error('original grant record unavailable')
        const result = await goalReview({ home, env, clock, orca: cli(), legacyItem: grant.approval?.reviewItem ? null : grant.item, title: `Abandon action: ${grant.slug}`, verb: 'abandon-action', target: action_id, params: { action_id, signature: action.signature, reason }, describe: `abandon uncertain ${action.kind} on ${action.repository}#${action.issue}. A write may already have happened; it will not be repeated or undone. Reason: ${reason}`, commit: (s, evidence) => {
          if (s.actions?.[action_id]?.status !== 'uncertain') throw new Error('action changed while awaiting owner decision')
          return { ...s, actions: { ...s.actions, [action_id]: { ...action, status: 'abandoned', reason, resolution: evidence } } }
        } })
        await finishGoalReview(cli(), result.evidence)
        return result.approved ? persist(home, readState(home, env).actions[action_id], env) : { needs_approval: true, ...result }
      },
    },
    {
      name: 'goal_action_recover',
      description: 'Verify an uncertain action without writing to GitHub. Exact comment marker/author/body or present labels confirms it. Missing/edited/deleted evidence stays uncertain and is never reposted. Recovery can read receipts after pause, stop, expiry or revocation.',
      inputSchema: { type: 'object', properties: { action_id: { type: 'string' } }, required: ['action_id'] },
      handler: async ({ action_id }) => {
        const action = record(home, action_id, env)
        if (!action) throw new Error('no such action receipt')
        if (['confirmed', 'abandoned', 'failed'].includes(action.status)) return persist(home, action, env)
        const client = await account(action.account)
        // Labels prove current presence, not which actor added them. Comment
        // filtering looks back ten minutes to tolerate host/server clock skew.
        const since = action.kind === KINDS[0] ? `&since=${encodeURIComponent(new Date(Date.parse(action.at) - 10 * 60000).toISOString())}` : ''
        const rows = await client.request('GET', `repos/${action.repository}/issues/${action.issue}/${action.kind === KINDS[0] ? 'comments' : 'labels'}?per_page=100${since}`, null, true)
        if (!Array.isArray(rows)) throw new Error('provider verification unavailable; no action was repeated')
        const comments = action.kind === KINDS[0] ? [...new Map(rows.map(row => [row.id, row])).values()] : []
        const comment = action.kind === KINDS[0] && comments.find(x => x.body === `${action.payload.body}\n\n<!-- orca-goals-action:${action.id} -->` && sameName(x.user?.login, action.account))
        const verified = action.kind === KINDS[0] ? Number.isSafeInteger(comment?.id) : action.payload.labels.every(label => rows.some(x => sameName(x.name, label)))
        if (!verified) return { ...action, reason: 'No exact provider evidence; remains uncertain. Inspect manually; no write was repeated.' }
        return persist(home, { ...action, status: 'confirmed', reason: null, result: action.kind === KINDS[0] ? { comment_id: comment.id, url: comment.html_url } : { labels: action.payload.labels } }, env)
      },
    },
  ]
}
