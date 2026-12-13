import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { fakeWorld, fakeOrca, fakeSession, BOT_ID } from './helpers.mjs'

function world() {
  const w = fakeWorld(); const chat = fakeSession(w); const orca = fakeOrca(); orca.addItem(7)
  mkdirSync(join(w.home, 'goals/fixture'), { recursive: true })
  writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '# Fixture\n\nRead example issues and prepare a triage summary.\n')
  updateState(w.home, s => ({ ...s, goals: { fixture: { title: 'Fixture', status: 'active', files: true, item: 7, cadenceRevision: 1, checkin: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' } } }), w.env)
  orca.state.automations.push({ id: 'fixture-checkin', name: 'orca-goals: goal-checkin fixture', bot: { botId: BOT_ID } })
  orca.automationRuns = async () => [{ id: 'fixture-run', automationId: 'fixture-checkin', trigger: 'scheduled', status: 'dispatched', chatSessionId: 'scheduled-fixture' }]
  let now = new Date('2026-12-05T10:00:00')
  const writes = []; const comments = []; let labels = []; let account = 'fixture-owner'; let afterWrite = null
  const github = { async request(method, path, body) {
    if (path === 'user') return { login: account }
    if (method === 'GET') return path.includes('/comments') ? comments : labels.map(name => ({ name }))
    writes.push({ method, path, body })
    let result
    if (path.endsWith('/comments')) { result = { id: comments.length + 1, html_url: 'https://github.com/example/project/issues/12#issuecomment-1', body: body.body, user: { login: account } }; comments.push(result) }
    else { labels = [...new Set([...labels, ...body.labels])]; result = labels.map(name => ({ name })) }
    if (afterWrite) afterWrite()
    return result
  } }
  const tools = extra => Object.fromEntries(allTools({ ...w, env: { ...chat.env, ORCA_AGENT_SESSION_ID: 'scheduled-fixture' }, orca, github, clock: () => now, ...extra }).map(t => [t.name, t.handler]))
  return { ...w, chat, orca, github, tools, writes, comments, setTime: value => { now = new Date(value) }, setAccount: value => { account = value }, afterWrite: fn => { afterWrite = fn } }
}
const config = (kind = 'github.issue_comment') => ({ slug: 'fixture', kind, repository: 'example/project', issues: [12], account: 'fixture-owner', labels: kind === 'github.issue_add_labels' ? ['triaged'] : [], expires_at: '2026-12-12T10:00:00Z', max_actions: 5 })

test('reauthorization reports an exhausted grant and explains label metadata writes', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t)
  updateState(w.home, s => ({ ...s, actionGrants: { ...s.actionGrants, [approved.grant.id]: { ...approved.grant, used: approved.grant.max_actions } } }), w.env)
  await assert.rejects(t.goal_action_authorize(config()), /exhausted.*new expiry/)
  const labelRequest = await t.goal_action_authorize(config('github.issue_add_labels'))
  assert.match(labelRequest.context, /create approved labels.*repository label metadata/)
})

test('failed evidence blocks advancement after its terminal action is pruned', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const request = w.github.request
  w.github.request = async (...call) => { if (call[0] === 'POST') throw Object.assign(new Error('rejected'), { status: 404, definitive: true }); return request(...call) }
  const failed = await t.goal_action_execute(args)
  // 128 newer unresolved entries force the old terminal receipt out of the index.
  updateState(w.home, s => ({ ...s, actions: { ...s.actions, ...Object.fromEntries(Array.from({ length: 128 }, (_, n) => [n.toString(16).padStart(64, '0'), { status: 'uncertain', slug: 'other-goal', signature: 'fixture' }])) } }), w.env)
  await t.goal_action_recover({ action_id: failed.id })
  assert.equal(readState(w.home, w.env).actions[failed.id], undefined)
  assert.throws(() => t.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Incorrect success', run_id: args.run_id, expected_revision: args.expected_revision }), /failed action/)
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, fixture: { ...s.goals.fixture, checkinSnapshots: { ...s.goals.fixture.checkinSnapshots, shadow: { ...s.goals.fixture.checkinSnapshots[args.run_id] } } } } }), w.env)
  assert.equal(t.goal_checkin_advance({ slug: 'fixture', status: 'blocked', reason: 'Provider refused', next_step: 'Correct the scope', run_id: args.run_id, expected_revision: args.expected_revision }).status, 'blocked')
  await t.goal_action_recover({ action_id: failed.id })
  assert.deepEqual(readState(w.home, w.env).goals.fixture.failedActionCadences, [])
})

test('comment recovery bounds history by the intent time and preserves uncertainty on incomplete reads', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const request = w.github.request
  w.github.request = async (...call) => { const result = await request(...call); if (call[0] === 'POST') throw new Error('lost response'); return result }
  const uncertain = await t.goal_action_execute(args)
  let recoveryPath
  w.github.request = async (...call) => { if (call[1].includes('/comments')) { recoveryPath = call[1]; throw new Error('response budget exceeded') }; return request(...call) }
  await assert.rejects(t.goal_action_recover({ action_id: uncertain.id }), /budget/)
  assert.equal(new URL(recoveryPath, 'https://api.github.com').searchParams.get('since'), new Date(Date.parse(uncertain.at) - 10 * 60000).toISOString())
  assert.equal(readState(w.home, w.env).actions[uncertain.id].status, 'uncertain')
  w.github.request = request
  assert.equal((await t.goal_action_recover({ action_id: uncertain.id })).status, 'confirmed')
  assert.equal(w.writes.length, 1)
})
test('comment recovery tolerates a fast host clock and duplicate provider rows without another write', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const request = w.github.request
  w.github.request = async (...call) => { const result = await request(...call); if (call[0] === 'POST') throw new Error('lost response'); return result }
  const uncertain = await t.goal_action_execute(args)
  const serverTime = new Date(Date.parse(uncertain.at) - 5 * 60000).toISOString()
  w.comments[0].updated_at = serverTime
  w.github.request = async (...call) => {
    if (call[1].includes('/comments')) {
      const since = new URL(call[1], 'https://api.github.com').searchParams.get('since')
      return w.comments.filter(c => c.updated_at >= since).flatMap(c => [c, c])
    }
    return request(...call)
  }
  assert.equal((await t.goal_action_recover({ action_id: uncertain.id })).status, 'confirmed')
  assert.equal((await t.goal_action_recover({ action_id: uncertain.id })).status, 'confirmed')
  assert.equal(w.writes.length, 1)
})
async function grant(w, t, kind, overrides = {}) {
  const c = { ...config(kind), ...overrides }
  const first = await t.goal_action_authorize(c)
  assert.equal(first.needs_approval, true)
  const ask = w.orca.comment(first.item, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-05T10:00:01' })
  ask.data.ask = { context: first.context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
  const answer = w.orca.comment(first.item, 'Approve', { at: '2026-12-05T10:00:02' }); answer.data.answers = ask.id
  return t.goal_action_authorize(c)
}
async function action(t, id, kind = 'github.issue_comment') {
  await t.goal_checkin_context({ slug: 'fixture' })
  const begin = t.goal_checkin_begin({ slug: 'fixture', cadence: true })
  t.goal_checkin_save_pending({ slug: 'fixture', source_id: 'issue:12', source: 'github:example/project#12', content: 'Synthetic issue evidence.' })
  return { slug: 'fixture', grant_id: id, run_id: begin.run_id, expected_revision: begin.revision, repository: 'example/project', issue: 12, inputs: ['issue:12'], ...(kind === 'github.issue_comment' ? { body: 'Next step: reproduce the fixture.' } : { labels: ['triaged'] }) }
}

test('actions are disabled until an owner approves that kind and exact scope', async () => {
  const w = world(); const t = w.tools()
  await assert.rejects(t.goal_action_execute(await action(t, 'missing')), /grant/)
  assert.equal(w.writes.length, 0)
  const approved = await grant(w, t)
  assert.ok(approved.grant.id)
  const result = await t.goal_action_execute(await action(t, approved.grant.id))
  assert.equal(result.status, 'confirmed')
  assert.equal(w.writes.length, 1)
  assert.match(w.writes[0].body.body, /orca-goals-action:/)
})

test('a comment grant cannot authorize label changes', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t)
  const args = await action(t, approved.grant.id, 'github.issue_add_labels')
  await assert.rejects(t.goal_action_execute(args), /body|kind|payload/)
  assert.equal(w.writes.length, 0)
})

test('each kind needs its own approval; allowed labels are added without replacing existing labels', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t, 'github.issue_add_labels')
  const args = await action(t, approved.grant.id, 'github.issue_add_labels')
  await assert.rejects(t.goal_action_execute({ ...args, labels: ['outside-scope'] }), /approved labels/)
  assert.equal((await t.goal_action_execute(args)).status, 'confirmed')
  assert.deepEqual(w.writes[0].body, { labels: ['triaged'] })
  assert.equal(w.writes[0].method, 'POST')
  assert.equal((await t.goal_action_execute(args)).status, 'confirmed')
  assert.equal(w.writes.length, 1)
})

test('approval fails closed for bot answers and background sessions; exact typed fallback remains', async () => {
  const w = world(); const t = w.tools()
  const first = await t.goal_action_authorize(config())
  w.orca.comment(first.item, first.phrase, { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-05T10:00:02' })
  assert.equal((await t.goal_action_authorize(config())).needs_approval, true)
  assert.equal(readState(w.home, w.env).actionGrants, undefined)
  const bg = fakeSession(w, { id: 'background-action', title: 'orca-goals: goal-checkin fixture' })
  await assert.rejects(w.tools({ env: bg.env }).goal_action_authorize(config()), /background/)
  w.orca.comment(first.item, first.phrase, { at: '2026-12-05T10:00:03' })
  assert.ok((await t.goal_action_authorize(config())).grant.approval.event)
})

test('scope, account, expiry, changed goal and missing saved evidence all prevent dispatch', async () => {
  for (const failure of ['scope', 'account', 'expiry', 'goal', 'evidence']) {
    const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
    if (failure === 'scope') args.issue = 13
    if (failure === 'account') w.setAccount('different-account')
    if (failure === 'expiry') w.setTime('2026-12-13T10:00:00')
    if (failure === 'goal') { writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '# Changed owner scope\n'); Object.assign(args, await action(t, approved.grant.id)) }
    if (failure === 'evidence') args.inputs = ['unsaved-id']
    await assert.rejects(t.goal_action_execute(args))
    assert.equal(w.writes.length, 0)
  }
})

test('pause, stop and stale revisions fence actions, including a change during account verification', async () => {
  for (const status of ['paused', 'closed', 'stale', 'bot-pause']) {
    const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
    const request = w.github.request
    w.github.request = async (...call) => {
      const result = await request(...call)
      if (call[1] === 'user') updateState(w.home, s => ({ ...s, paused: status === 'bot-pause', goals: { fixture: { ...s.goals.fixture, status: ['stale', 'bot-pause'].includes(status) ? 'active' : status, checkpointRevision: status === 'stale' ? 1 : 0 } } }), w.env)
      return result
    }
    await assert.rejects(t.goal_action_execute(args), /active|stale/)
    assert.equal(w.writes.length, 0)
  }
})

test('overlapping sessions dispatch once for a target and occurrence; changed retries are rejected', async () => {
  const w = world(); const a = w.tools(); const approved = await grant(w, a)
  const first = await action(a, approved.grant.id); const b = w.tools(); const second = await action(b, approved.grant.id)
  await Promise.all([a.goal_action_execute(first), b.goal_action_execute(second)])
  assert.equal(w.writes.length, 1)
  assert.equal(readState(w.home, w.env).actionGrants[approved.grant.id].used, 1)
  await assert.rejects(a.goal_action_execute({ ...first, body: 'Changed payload' }), /different payload/)
})

test('lost provider response recovers by exact evidence, without a second write or early checkpoint', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  w.afterWrite(() => { throw new Error('response lost after provider accepted it') })
  const result = await t.goal_action_execute(args)
  assert.equal(result.status, 'uncertain')
  assert.throws(() => t.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Too soon', inputs: ['issue:12'], run_id: args.run_id, expected_revision: args.expected_revision }), /uncertain actions/)
  assert.equal((await w.tools().goal_action_recover({ action_id: result.id })).status, 'confirmed')
  assert.equal(w.writes.length, 1)
  assert.doesNotThrow(() => t.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Verified provider result', inputs: ['issue:12'], run_id: args.run_id, expected_revision: args.expected_revision }))
})

test('deleted or edited provider evidence is never reposted; an owner can abandon the intent', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  w.afterWrite(() => { throw new Error('response lost') })
  const result = await t.goal_action_execute(args)
  w.comments[0].body = 'Owner edited this comment.'
  assert.equal((await t.goal_action_recover({ action_id: result.id })).status, 'uncertain')
  assert.equal((await t.goal_action_execute(args)).status, 'uncertain')
  assert.equal(w.writes.length, 1)
  const request = await t.goal_action_abandon({ action_id: result.id, reason: 'Owner inspected the issue; keep the edited comment.' })
  assert.equal(request.needs_approval, true)
  w.orca.comment(request.item, request.phrase, { at: '2026-12-05T10:00:04' })
  assert.equal((await t.goal_action_abandon({ action_id: result.id, reason: 'Owner inspected the issue; keep the edited comment.' })).status, 'abandoned')
  assert.equal(readState(w.home, w.env).actionGrants[approved.grant.id].used, 1)
  assert.equal(w.writes.length, 1)
})

test('one-time grants exhaust after admission; revocation blocks later cadences', async () => {
  const w = world(); const t = w.tools(); const c = { ...config(), max_actions: 1 }
  const first = await t.goal_action_authorize(c); w.orca.comment(first.item, first.phrase, { at: '2026-12-05T10:00:03' })
  const approved = await t.goal_action_authorize(c)
  await t.goal_action_execute(await action(t, approved.grant.id))
  w.setTime('2026-12-06T10:00:00')
  await assert.rejects(t.goal_action_execute(await action(t, approved.grant.id)), /exhausted/)
  const revoke = await t.goal_action_revoke({ grant_id: approved.grant.id })
  w.orca.comment(revoke.item, revoke.phrase, { at: '2026-12-06T10:00:03' })
  assert.equal((await t.goal_action_revoke({ grant_id: approved.grant.id })).revoked, true)
  await assert.rejects(t.goal_action_execute(await action(t, approved.grant.id)), /revoked|exhausted/)
  assert.equal(w.writes.length, 1)
})

test('a pre-dispatch crash stays uncertain and blocks later cadences until the owner resolves it', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const request = w.github.request
  w.github.request = async (...call) => { if (call[0] === 'POST') throw new Error('crashed before dispatch'); return request(...call) }
  const result = await t.goal_action_execute(args)
  assert.equal(result.status, 'uncertain')
  assert.equal((await t.goal_action_recover({ action_id: result.id })).status, 'uncertain')
  assert.equal(w.writes.length, 0)
  w.setTime('2026-12-06T10:00:00')
  await assert.rejects(t.goal_action_execute(await action(t, approved.grant.id)), /outstanding uncertain/)
  assert.equal(w.writes.length, 0)
})

test('post-write receipt interruption recovers after stop and expiry without another dispatch', async () => {
  const { fsOps } = await import('../lib/platform.mjs')
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const link = fsOps.link
  w.afterWrite(() => { fsOps.link = () => { throw new Error('crash before local receipt') } })
  let result
  try { result = await t.goal_action_execute(args) } finally { fsOps.link = link }
  assert.equal(result.status, 'uncertain')
  updateState(w.home, s => ({ ...s, goals: { fixture: { ...s.goals.fixture, status: 'closed' } } }), w.env)
  w.setTime('2026-12-20T10:00:00')
  const recovered = await w.tools().goal_action_recover({ action_id: result.id })
  assert.equal(recovered.status, 'confirmed')
  assert.equal(w.writes.length, 1)
})

test('read-only analysis callers cannot execute and grant validation never issues a bad approval', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t)
  const begin = t.goal_checkin_begin({ slug: 'fixture' })
  t.goal_checkin_save_pending({ slug: 'fixture', source_id: 'issue:12', source: 'github', content: 'Evidence' })
  await assert.rejects(t.goal_action_execute({ ...await action(t, approved.grant.id), run_id: begin.run_id, expected_revision: begin.revision }), /non-cadence/)
  for (const override of [{ repository: 'example/project/../other' }, { issues: [] }, { expires_at: '2100-01-01' }, { max_actions: 0 }, { kind: 'mail.send' }]) {
    await assert.rejects(t.goal_action_authorize({ ...config(), ...override }))
  }
  assert.equal(w.writes.length, 0)
})


test('revoking unused permission or reapproving changed scope never authorizes an old snapshot', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const revoke = await t.goal_action_revoke({ grant_id: approved.grant.id })
  w.orca.comment(revoke.item, revoke.phrase, { at: '2026-12-05T10:00:04' })
  await t.goal_action_revoke({ grant_id: approved.grant.id })
  await assert.rejects(t.goal_action_execute(args), /revoked/)
  writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '# Owner changed scope\n')
  const refreshed = await grant(w, t)
  await assert.rejects(t.goal_action_execute({ ...args, grant_id: refreshed.grant.id }), /stale/)
  assert.equal(w.writes.length, 0)
})


test('recent state stays bounded across many confirmed actions and old-receipt recovery', async () => {
  const w = world(); const t = w.tools(); const issues = Array.from({ length: 65 }, (_, n) => n + 1)
  const grants = [await grant(w, t, 'github.issue_comment', { issues, max_actions: 100 }), await grant(w, t, 'github.issue_add_labels', { issues, max_actions: 100 })]
  let first
  for (const [n, approved] of grants.entries()) for (const issue of issues) {
    const args = await action(t, approved.grant.id, n ? 'github.issue_add_labels' : 'github.issue_comment')
    const result = await t.goal_action_execute({ ...args, issue })
    assert.equal(result.status, 'confirmed')
    first ||= result.id
  }
  assert.equal(w.writes.length, 130)
  assert.equal(Object.keys(readState(w.home, w.env).actions).length, 128)
  assert.equal((await t.goal_action_recover({ action_id: first })).status, 'confirmed')
  assert.equal(Object.keys(readState(w.home, w.env).actions).length, 128)
  assert.equal(w.writes.length, 130)
})

test('a full pending ledger refuses admission rather than dropping unresolved intents', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const actions = Object.fromEntries(Array.from({ length: 128 }, (_, n) => [n.toString(16).padStart(64, '0'), { status: 'uncertain', slug: 'other-goal', signature: 'fixture' }]))
  updateState(w.home, s => ({ ...s, actions }), w.env)
  await assert.rejects(t.goal_action_execute(args), /resolve pending/)
  assert.equal(Object.keys(readState(w.home, w.env).actions).length, 128)
  assert.equal(w.writes.length, 0)
  assert.equal(readState(w.home, w.env).actionGrants[approved.grant.id].used, 0)
})


test('Dream, owner chats and unsupported history cannot borrow a goal’s approved action authority', async () => {
  const w = world(); const owner = w.tools(); const approved = await grant(w, owner)
  for (const sessionId of ['dream-chat', undefined]) {
    const other = w.tools({ env: { ...w.chat.env, ORCA_AGENT_SESSION_ID: sessionId } })
    await assert.rejects(other.goal_action_execute(await action(other, approved.grant.id)), /verified goal-checkin context/)
  }
  w.orca.automationRuns = async () => null
  const unsupported = w.tools()
  await assert.rejects(unsupported.goal_action_execute(await action(unsupported, approved.grant.id)), /verified goal-checkin context/)
  assert.equal(w.writes.length, 0)
})


test('a completed or canceled automation run cannot admit a new action', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const history = await w.orca.automationRuns('fixture-checkin')
  for (const status of ['completed', 'canceled']) {
    w.orca.automationRuns = async () => [{ ...history[0], status }]
    await assert.rejects(t.goal_action_execute(args), /no longer active/)
  }
  assert.equal(w.writes.length, 0)
})


test('an owner abandonment wins over a delayed recovery writer', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  w.afterWrite(() => { throw new Error('provider response lost') })
  const uncertain = await t.goal_action_execute(args)
  const request = w.github.request
  let release; let started
  const reading = new Promise(resolve => { started = resolve })
  w.github.request = async (...call) => {
    if (call[0] === 'GET' && call[1].includes('/comments')) { started(); return new Promise(resolve => { release = resolve }) }
    return request(...call)
  }
  const recovery = w.tools().goal_action_recover({ action_id: uncertain.id })
  await reading
  const abandonArgs = { action_id: uncertain.id, reason: 'Owner chooses to abandon the uncertain intent.' }
  const ask = await t.goal_action_abandon(abandonArgs)
  w.orca.comment(ask.item, ask.phrase, { at: '2026-12-05T10:00:04' })
  await t.goal_action_abandon(abandonArgs)
  release(w.comments)
  assert.equal((await recovery).status, 'abandoned')
  assert.equal(readState(w.home, w.env).actions[uncertain.id].status, 'abandoned')
  assert.equal(w.writes.length, 1)
})

test('GitHub canonical label case confirms both dispatch and recovery', async () => {
  for (const lose of [false, true]) {
    const w = world(); const t = w.tools(); const approved = await grant(w, t, 'github.issue_add_labels')
    const request = w.github.request
    w.github.request = async (...call) => {
      const response = await request(...call)
      if (call[1].includes('/labels')) {
        if (lose && call[0] === 'POST') throw new Error('response lost')
        return response.map(label => ({ ...label, name: 'Triaged' }))
      }
      return response
    }
    const result = await t.goal_action_execute(await action(t, approved.grant.id, 'github.issue_add_labels'))
    assert.equal(lose ? (await t.goal_action_recover({ action_id: result.id })).status : result.status, 'confirmed')
    assert.equal(w.writes.length, 1)
  }
})

test('mixed-case account is preserved for credential selection and compared case-insensitively', async () => {
  const w = world(); const t = w.tools(); const approved = await grant(w, t, undefined, { account: 'Fixture-Owner' })
  assert.equal(approved.grant.account, 'Fixture-Owner')
  let requested
  w.github.forAccount = async account => { requested = account; return w.github }
  assert.equal((await t.goal_action_execute(await action(t, approved.grant.id))).status, 'confirmed')
  assert.equal(requested, 'Fixture-Owner')
})


test('a confirmed state is returned truthfully when only receipt-file recording fails', async () => {
  const { fsOps } = await import('../lib/platform.mjs')
  const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
  const link = fsOps.link
  fsOps.link = (from, to) => { if (String(to).replaceAll('\\', '/').includes('/mind/actions/')) throw new Error('receipt file unavailable'); return link(from, to) }
  let result
  try { result = await t.goal_action_execute(args) } finally { fsOps.link = link }
  assert.equal(result.status, 'confirmed')
  assert.ok(result.receipt_warning)
  assert.equal(readState(w.home, w.env).actions[result.id].status, 'confirmed')
  assert.equal((await t.goal_action_recover({ action_id: result.id })).status, 'confirmed')
  assert.equal(w.writes.length, 1)
})

test('definitive provider rejections are failed receipts, not uncertainty requiring owner abandonment', async () => {
  for (const status of [404, 410, 422]) {
    const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
    const request = w.github.request
    w.github.request = async (...call) => { if (call[0] === 'POST') throw Object.assign(new Error('rejected'), { status, definitive: true }); return request(...call) }
    const result = await t.goal_action_execute(args)
    assert.equal(result.status, 'failed')
    assert.equal((await t.goal_action_recover({ action_id: result.id })).status, 'failed')
    assert.equal(readState(w.home, w.env).actionGrants[approved.grant.id].used, 1)
    assert.throws(() => t.goal_checkin_advance({ slug: 'fixture', status: 'advanced', checkpoint: 'Not done', run_id: args.run_id, expected_revision: args.expected_revision }), /failed action/)
    assert.equal(t.goal_checkin_advance({ slug: 'fixture', status: 'blocked', reason: `Provider rejected (${status})`, next_step: 'Fix provider input before the next cadence', run_id: args.run_id, expected_revision: args.expected_revision }).status, 'blocked')
    assert.equal(w.writes.length, 0)
  }
})


test('the verified Orca dispatching and dispatched states admit actions; running is not an automation state', async () => {
  for (const status of ['dispatching', 'dispatched', 'running']) {
    const w = world(); const t = w.tools(); const approved = await grant(w, t); const args = await action(t, approved.grant.id)
    const rows = await w.orca.automationRuns('fixture-checkin')
    w.orca.automationRuns = async () => [{ ...rows[0], status }]
    if (status === 'running') await assert.rejects(t.goal_action_execute(args), /no longer active/)
    else assert.equal((await t.goal_action_execute(args)).status, 'confirmed')
    assert.equal(w.writes.length, status === 'running' ? 0 : 1)
  }
})
