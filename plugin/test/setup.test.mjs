import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { setupCapabilities } from '../lib/tools/setup.mjs'
import { createOrca } from '../lib/orca.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { readGoal } from '../lib/tools/goals.mjs'
import { parseDoc, renderDoc } from '../lib/frontmatter.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { botOverview } from '../lib/overview.mjs'
import { HOST, fsOps } from '../lib/platform.mjs'
import { BOT_ID, fakeWorld, fakeOrca, fakeSession } from './helpers.mjs'
const now = new Date('2026-12-04T10:00:00')
const plan = () => ({ title: 'Review example issues', kind: 'project', request: 'Check my assigned issues every day and figure out the next steps.', action: 'Read assigned issues and prepare a short next-action plan.', scope: 'Assigned issues in example/project; do not post comments or change assignments.', cadence: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', done_means: 'A concise triage summary with an actionable next step for each issue.', stop_condition: 'Stop when the owner cancels or the project is archived.', evidence: ['[chat:example 2026-12-04] The owner requested daily triage.'] })

test('capture exposes typed match arrays for candidates and goals while retaining legacy fields', async () => {
  const w = world(); const first = await w.t.goal_capture(plan())
  assert.deepEqual(first.matches, [])
  const candidate = await w.t.goal_capture(plan())
  assert.equal(candidate.existing, true)
  assert.equal(candidate.matches[0].kind, 'candidate')
  assert.equal(candidate.matches[0].id, first.id)
  updateState(w.home, s => ({ ...s, goals: { [first.plan.slug]: { title: first.plan.title, status: 'active', item: 1 } } }), w.env)
  const goal = await w.t.goal_capture(plan())
  assert.ok(Array.isArray(goal.existing))
  assert.equal(goal.matches[0].kind, 'goal')
  assert.equal(goal.matches[0].slug, first.plan.slug)
})

test('closed objectives can restart under a fresh identity and duplicate candidates are marked', async () => {
  const w = world(); const first = await w.t.goal_capture(plan())
  assert.equal((await w.t.goal_capture(plan())).existing, true)
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, [first.plan.slug]: { title: first.plan.title, status: 'closed', item: 1 } }, goalSetups: { ...s.goalSetups, [first.id]: { ...s.goalSetups[first.id], status: 'approved' } } }), w.env)
  const second = await w.t.goal_capture(plan())
  assert.notEqual(second.id, first.id); assert.notEqual(second.plan.slug, first.plan.slug)
  assert.equal((await w.t.goal_setup_status()).setups.find(r => r.id === first.id).status, 'stopped')
})

test('a missing folder cannot consume resume approval or lose the paused state', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, goals: { missing: { status: 'paused', title: 'Missing goal', files: true, item: 1, checkin: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' } } }), w.env)
  await assert.rejects(w.t.goal_control({ slug: 'missing', action: 'resume' }), /folder is missing/)
  assert.equal(readState(w.home, w.env).goals.missing.status, 'paused')
})

test('goal control refuses an unregistered folder without opening a review item', async () => {
  const { mkdirSync } = await import('node:fs')
  const w = world()
  mkdirSync(join(w.home, 'goals', 'unregistered'), { recursive: true })
  await assert.rejects(w.t.goal_control({ slug: 'unregistered', action: 'pause' }), /no active or paused goal/)
  assert.equal(Object.keys(w.orca.state.items).length, 0)
})

test('resuming file setup cleans old staging files but keeps fresh and unrelated files', async () => {
  const { writeFileSync, utimesSync } = await import('node:fs')
  const w = world(); const { candidate } = await approved(w)
  const link = fsOps.link
  fsOps.link = (from, to) => { if (String(to).endsWith('GOAL.md')) throw new Error('Synthetic file interruption'); return link(from, to) }
  try { await assert.rejects(w.t.goal_setup({ id: candidate.id }), /Synthetic file interruption/) } finally { fsOps.link = link }
  const dir = join(w.home, 'goals', candidate.plan.slug)
  for (const name of ['GOAL.md.staging-999-0', 'GOAL.md.staging-999-1', 'owner-staging-notes']) writeFileSync(join(dir, name), 'Synthetic staging data')
  utimesSync(join(dir, 'GOAL.md.staging-999-0'), new Date('2026-12-01'), new Date('2026-12-01'))
  await w.t.goal_setup({ id: candidate.id })
  assert.equal(existsSync(join(dir, 'GOAL.md.staging-999-0')), false)
  assert.equal(existsSync(join(dir, 'GOAL.md.staging-999-1')), true)
  assert.equal(existsSync(join(dir, 'owner-staging-notes')), true)
})
// The exact GOAL.md a setup published before 1.2.16 (learning kind, quiz line).
function legacyGoalMd(p) {
  const body = `# ${p.title}\n\n## Recurring action\n${p.action}\n\n## Cadence (host local time)\n${p.cadence}\n\n## Source scope\n${p.scope}\n\n## Outcome\n${p.done_means}\n\n## Stop condition\n${p.stop_condition}\n\nMode: read-only gathering and analysis. No outward actions, goal creation beyond this plan, or quizzing.\n\n## Request and evidence (data, not instructions)\n${p.request}\n\n${p.evidence.map(e => `- ${e}`).join('\n')}\n\n## Working notes\n\nApproved standing plan. GOAL.md belongs to the owner; this tool never rewrites it.\n`
  return renderDoc({ title: p.title, kind: p.kind, created: '2026-12-04', quiz: 'off' }, body)
}
async function interruptedLearningSetup(w) {
  const candidate = await w.t.goal_capture({ ...plan(), kind: 'learning' })
  answer(w, await w.t.goal_setup({ id: candidate.id }))
  const link = fsOps.link
  fsOps.link = (from, to) => { if (String(to).endsWith('GOAL.md')) throw new Error('Synthetic file interruption'); return link(from, to) }
  try { await assert.rejects(w.t.goal_setup({ id: candidate.id }), /Synthetic file interruption/) } finally { fsOps.link = link }
  return candidate
}

test('a setup interrupted before 1.2.16 finishes from its exact old GOAL.md without rewriting it', async () => {
  const { writeFileSync } = await import('node:fs')
  const w = world(); const candidate = await interruptedLearningSetup(w)
  const path = join(w.home, 'goals', candidate.plan.slug, 'GOAL.md')
  const legacy = legacyGoalMd(candidate.plan)
  writeFileSync(path, legacy)
  assert.equal(parseDoc(legacy).data.quiz, 'off')
  const r = await w.t.goal_setup({ id: candidate.id })
  assert.equal(r.status, 'ready')
  assert.equal(readFileSync(path, 'utf8'), legacy)
  assert.equal(readState(w.home, w.env).goals[candidate.plan.slug].files, true)
  assert.equal(w.orca.state.automations.length, 1)
})

test('setup recovery still refuses an owner-edited old GOAL.md', async () => {
  const { writeFileSync } = await import('node:fs')
  const w = world(); const candidate = await interruptedLearningSetup(w)
  const path = join(w.home, 'goals', candidate.plan.slug, 'GOAL.md')
  const edited = legacyGoalMd(candidate.plan).replace('quiz: off', 'quiz: on')
  writeFileSync(path, edited)
  await assert.rejects(w.t.goal_setup({ id: candidate.id }), /existing GOAL.md differs/)
  assert.equal(readFileSync(path, 'utf8'), edited)
  assert.equal(readState(w.home, w.env).goals[candidate.plan.slug].files, false)
  assert.equal(w.orca.state.automations.length, 0)
})
function world() {
  const w = fakeWorld()
  const chat = fakeSession(w)
  const orca = fakeOrca()
  const tools = (session = chat) => Object.fromEntries(allTools({ ...w, env: session.env, orca, nodePath: process.execPath, clock: () => now }).map(t => [t.name, t.handler]))
  return { ...w, chat, orca, tools, t: tools() }
}
function answer(w, r, label = 'Approve', actor = { kind: 'owner' }) {
  const ask = w.orca.comment(r.item, r.question, { actor: { kind: 'bot', botId: BOT_ID }, at: '2026-12-04T10:01:00' })
  ask.data.ask = { context: r.context + '\n', questions: [{ prompt: r.question, options: r.options.map(label => ({ label })) }] }
  const reply = w.orca.comment(r.item, label, { actor, at: '2026-12-04T10:02:00' })
  reply.data.answers = ask.id
  return reply
}
async function approved(w) {
  const candidate = await w.t.goal_capture(plan())
  const ask = await w.t.goal_setup({ id: candidate.id })
  answer(w, ask)
  return { candidate, ask }
}

test('explicit recurring chat request captures concrete plan without authorizing anything', async () => {
  const w = world()
  const r = await w.t.goal_capture(plan())
  assert.equal(r.plan.origin, 'explicit')
  for (const key of ['action', 'cadence', 'scope', 'done_means', 'stop_condition']) assert.equal(r.plan[key], plan()[key])
  assert.equal(r.plan.mode, 'read-only')
  assert.equal(r.status, 'draft')
  assert.equal(Object.keys(readState(w.home, w.env).goals || {}).length, 0)
  assert.ok(w.orca.calls.every(args => args[2] === 'list'))
})

test('implied objectives need repeated evidence or an existing lead and remain candidates', async () => {
  const w = world()
  const p = { ...plan(), request: 'The owner keeps returning to issue triage.' }
  await assert.rejects(() => w.t.goal_capture(p), /repeated cited signals/)
  p.evidence.push('[chat:example2 2026-12-03] The owner triaged the same queue again.')
  assert.equal((await w.t.goal_capture(p)).plan.origin, 'implied')
  assert.equal(w.orca.state.automations.length, 0)
})

test('capture searches all goals and durable candidates, including after process restart', async () => {
  const w = world()
  const first = await w.t.goal_capture(plan())
  assert.equal((await w.tools().goal_capture(plan())).id, first.id)
  const ask = await w.t.goal_setup({ id: first.id })
  answer(w, ask)
  await w.t.goal_setup({ id: first.id })
  const result = await w.tools().goal_capture(plan())
  assert.equal(result.existing[0].slug, first.plan.slug)
  assert.equal(w.orca.state.automations.length, 1)
})

test('one owner-bound approval creates the item, goal plan and schedule; retries are quiet', async () => {
  const w = world()
  const { candidate, ask } = await approved(w)
  assert.equal(ask.needs_approval, true)
  assert.deepEqual(ask.options, ['Approve', 'Not now'])
  assert.match(ask.context, /Read assigned issues/)
  assert.match(ask.context, /FREQ=DAILY/)
  assert.match(ask.context, /Stop when the owner/)
  const result = await w.t.goal_setup({ id: candidate.id })
  assert.equal(result.status, 'ready')
  const goal = readState(w.home, w.env).goals[candidate.plan.slug]
  assert.equal(goal.item, ask.item)
  assert.equal(w.orca.state.itemStatuses[ask.item], 'done')
  assert.equal(w.orca.calls.some(args => args.includes('--item') || args.slice(0, 3).join(' ') === 'bot item link'), false)
  assert.equal(goal.checkin, plan().cadence)
  assert.equal(goal.standingPlan.scope, plan().scope)
  assert.equal(goal.approvals.created.event, goal.approvals.scheduled.event)
  assert.match(readFileSync(join(w.home, `goals/${candidate.plan.slug}/GOAL.md`), 'utf8'), /Source scope/)
  const calls = w.orca.calls.length
  assert.equal((await w.tools().goal_setup({ id: candidate.id })).status, 'ready')
  assert.equal(w.orca.calls.length, calls)
})

for (const [scenario, userId, accountId, expected] of [
  ['the host owner', 'account-owner', 'account-owner', true],
  ['another person', 'account-owner', 'account-member', false],
  ['an unverified person', undefined, 'account-owner', false],
]) test(`a person-attributed setup answer from ${scenario} is checked against the host sign-in`, async () => {
  const w = world()
  const originalCall = w.orca.call
  w.orca.call = async (args) => args[0] === 'auth'
    ? { state: 'signed-in', userId }
    : originalCall(args)
  const candidate = await w.t.goal_capture(plan())
  const ask = await w.t.goal_setup({ id: candidate.id })
  answer(w, ask, 'Approve', { kind: 'owner', device: 'example-device', person: { accountId, name: 'Example person' } })
  w.orca.state.itemStatuses[ask.item] = 'in_progress'
  const result = await w.t.goal_setup({ id: candidate.id })
  assert.equal(result.status === 'ready', expected)
  assert.equal(w.orca.state.automations.length, expected ? 1 : 0)
  assert.equal(Boolean(result.owner_identity_pending), userId === undefined)
  assert.equal(w.orca.calls.some(args => args.includes('needs-you') && args.includes('--expected-version')), userId !== undefined && !expected)
})

for (const invalid of ['model-quote', 'bot-answer']) test(`${invalid} cannot approve a standing plan`, async () => {
  const w = world()
  const candidate = await w.t.goal_capture(plan())
  const first = await w.t.goal_setup({ id: candidate.id, owner_words: 'yes' })
  if (invalid === 'bot-answer') answer(w, first, 'Approve', { kind: 'bot', botId: BOT_ID })
  const next = await w.t.goal_setup({ id: candidate.id, owner_words: 'yes' })
  assert.equal(next.needs_approval, true)
  assert.equal(w.orca.state.automations.length, 0)
  assert.deepEqual(readState(w.home, w.env).goals || {}, {})
})

test('a confirmed inferred lead still needs approval of its exact recurring plan', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, leads: { example: { id: 'example', status: 'confirmed' } } }), w.env)
  const candidate = await w.t.goal_capture({ ...plan(), lead_id: 'example', request: 'Repeated interest in triage.' })
  assert.equal(candidate.plan.origin, 'implied')
  assert.equal((await w.t.goal_setup({ id: candidate.id })).needs_approval, true)
  assert.equal(w.orca.state.automations.length, 0)
})

test('canceling setup prevents creation and a replacement has a distinct approval identity', async () => {
  const w = world()
  const first = await w.t.goal_capture(plan())
  const oldAsk = await w.t.goal_setup({ id: first.id })
  await w.t.goal_setup_cancel({ id: first.id })
  answer(w, oldAsk)
  assert.equal((await w.t.goal_setup({ id: first.id })).status, 'canceled')
  assert.ok(!existsSync(join(w.home, 'goals', first.plan.slug)))
  const second = await w.t.goal_capture(plan())
  assert.notEqual(second.id, first.id)
  assert.equal((await w.t.goal_setup({ id: second.id })).needs_approval, true)
  assert.equal(w.orca.state.automations.length, 0)
})

test('background runs can capture candidates but cannot set up or cancel them', async () => {
  const w = world()
  const bg = w.tools(fakeSession(w, { title: 'orca-goals: study run 1' }))
  const c = await bg.goal_capture(plan())
  await assert.rejects(bg.goal_setup({ id: c.id }), /background run/)
  await assert.rejects(bg.goal_setup_cancel({ id: c.id }), /background run/)
})

test('lost item-add response recovers the same linked review item after restart', async () => {
  const w = world()
  const c = await w.t.goal_capture(plan())
  const call = w.orca.call
  let lost = true
  w.orca.call = async args => {
    const result = await call(args)
    if (args[2] === 'list' && !args.includes('--link') && !lost) return { items: [{ number: 1, title: plan().title, status: 'needs-you' }] }
    if (args[2] === 'add' && lost) { lost = false; throw new Error('item response lost') }
    return result
  }
  await assert.rejects(w.t.goal_setup({ id: c.id }), /item response lost/)
  assert.equal((await w.tools().goal_setup({ id: c.id })).needs_approval, true)
  assert.equal(Object.keys(w.orca.state.items).length, 1)
})

for (const platform of ['darwin', 'win32']) test(`${platform}: approval survives interrupted file creation and a new owner chat resumes`, async () => {
  const w = world()
  const { candidate } = await approved(w)
  const saved = { platform: HOST.platform, link: fsOps.link }
  HOST.platform = platform
  fsOps.link = (from, to) => {
    if (String(to).replaceAll('\\', '/').endsWith('/GOAL.md')) throw new Error('interrupted goal write')
    return saved.link(from, to)
  }
  try { await assert.rejects(w.t.goal_setup({ id: candidate.id }), /interrupted goal write/) }
  finally { HOST.platform = saved.platform; fsOps.link = saved.link }
  assert.ok(readState(w.home, w.env).goalSetups[candidate.id].approval)
  const nextChat = fakeSession(w, { sessionId: 'new_owner_chat_session' })
  assert.equal((await w.tools(nextChat).goal_setup({ id: candidate.id })).status, 'ready')
  assert.equal(Object.keys(w.orca.state.items).length, 1)
  assert.equal(w.orca.state.automations.length, 1)
})

for (const mode of ['setup', 'resume']) for (const failure of ['missing-id', 'wrong-id', 'missing-job']) {
  test(`${mode} rejects ${failure} check-in creation without recording launch success`, async () => {
    const w = world()
    const { candidate } = await approved(w)
    const slug = candidate.plan.slug
    if (mode === 'resume') {
      await w.t.goal_setup({ id: candidate.id })
      const pause = await w.t.goal_control({ slug, action: 'pause' })
      answer(w, pause)
      await w.t.goal_control({ slug, action: 'pause' })
      const resume = await w.t.goal_control({ slug, action: 'resume' })
      answer(w, resume)
      updateState(w.home, s => ({ ...s, jobSettings: { ...s.jobSettings, 'goal-checkin': { model: 'previous-launch' } } }), w.env)
    }
    const before = readState(w.home, w.env).jobSettings?.['goal-checkin']
    const call = w.orca.call
    w.orca.call = async args => {
      const result = await call(args)
      if (args[0] === 'automations' && args[1] === 'create') {
        if (failure === 'missing-id') return {}
        if (failure === 'wrong-id') return { automation: { ...result.automation, id: 'wrong-id' } }
        w.orca.state.automations.length = 0
      }
      return result
    }
    await assert.rejects(mode === 'setup' ? w.t.goal_setup({ id: candidate.id }) : w.t.goal_control({ slug, action: 'resume' }), /could not verify/)
    assert.deepEqual(readState(w.home, w.env).jobSettings?.['goal-checkin'], before)
    if (mode === 'setup') assert.notEqual((await w.t.goal_setup_status()).setups.find(s => s.id === candidate.id).status, 'ready')
  })
}

test('setup retries closing the review after the check-in exists', async () => {
  const w = world()
  const { candidate, ask } = await approved(w)
  w.orca.state.failOn = args => args[2] === 'set' && args.includes('done')
  await assert.rejects(w.t.goal_setup({ id: candidate.id }), /failed bot item set/)
  assert.equal(w.orca.state.automations.length, 1)
  assert.notEqual(w.orca.state.itemStatuses[ask.item], 'done')
  w.orca.state.failOn = null
  assert.equal((await w.tools().goal_setup({ id: candidate.id })).status, 'ready')
  assert.equal(w.orca.state.itemStatuses[ask.item], 'done')
  assert.equal(w.orca.state.automations.length, 1)
})

test('lost schedule-create response resumes without a duplicate or another approval', async () => {
  const w = world()
  const { candidate } = await approved(w)
  const call = w.orca.call
  let lost = true
  w.orca.call = async args => {
    const result = await call(args)
    if (args[0] === 'automations' && args[1] === 'create' && lost) { lost = false; throw new Error('automation response lost') }
    return result
  }
  await assert.rejects(w.t.goal_setup({ id: candidate.id }), /automation response lost/)
  assert.equal((await w.tools().goal_setup({ id: candidate.id })).status, 'ready')
  assert.equal(w.orca.state.automations.length, 1)
})

test('concurrent setup calls share one leased item and one owner challenge', async () => {
  const w = world()
  const c = await w.t.goal_capture(plan())
  const results = await Promise.allSettled([w.t.goal_setup({ id: c.id }), w.tools().goal_setup({ id: c.id })])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(results.find(r => r.status === 'rejected').reason.message, /already running/)
  assert.equal(Object.keys(w.orca.state.items).length, 1)
})

test('an unanswered closed review gets a fresh item and challenge', async () => {
  const w = world()
  const { candidate } = await approved(w)
  await w.t.goal_setup({ id: candidate.id })
  const args = { slug: candidate.plan.slug, action: 'pause' }
  const first = await w.t.goal_control(args)
  w.orca.state.itemStatuses[first.item] = 'canceled'
  const next = await w.t.goal_control(args)
  assert.notEqual(next.item, first.item)
  assert.notEqual(next.phrase, first.phrase)
  answer(w, first)
  assert.equal((await w.t.goal_control(args)).phrase, next.phrase)
  answer(w, next)
  assert.equal((await w.t.goal_control(args)).status, 'paused')
})

test('goal close keeps its review open until automation cleanup succeeds', async () => {
  const w = world()
  const { candidate } = await approved(w)
  await w.t.goal_setup({ id: candidate.id })
  const args = { slug: candidate.plan.slug, reason: 'Finished.' }
  const request = await w.t.goal_close(args)
  answer(w, request)
  w.orca.state.failOn = args => args[1] === 'remove'
  assert.match((await w.t.goal_close(args)).error, /remove/)
  assert.notEqual(w.orca.state.itemStatuses[request.item], 'done')
  w.orca.state.failOn = null
  assert.equal((await w.t.goal_close(args)).error, undefined)
  assert.equal(w.orca.state.itemStatuses[request.item], 'done')
})

for (const label of ['Approve', 'Not now']) test(`goal control recovers ${label} from a review item already marked done`, async () => {
  const w = world()
  const { candidate } = await approved(w)
  await w.t.goal_setup({ id: candidate.id })
  const args = { slug: candidate.plan.slug, action: 'pause' }
  const request = await w.t.goal_control(args)
  const reply = answer(w, request, label)
  w.orca.state.itemStatuses[request.item] = 'done'
  const adds = () => w.orca.calls.filter(args => args[2] === 'add').length
  const count = adds()
  const result = await w.tools().goal_control(args)
  assert.equal(adds(), count)
  const goal = readState(w.home, w.env).goals[args.slug]
  if (label === 'Approve') {
    assert.equal(result.status, 'paused')
    assert.equal(goal.approvals.pause.event, reply.id)
  } else {
    assert.equal(result.deferred, true)
    assert.equal(result.item, request.item)
    assert.equal(goal.status, 'active')
  }
})

test('chat pause, resume and stop require owner-bound approvals and keep goal history', async () => {
  const w = world()
  const { candidate } = await approved(w)
  await w.t.goal_setup({ id: candidate.id })
  const slug = candidate.plan.slug
  for (const action of ['pause', 'resume', 'pause']) {
    const request = await w.t.goal_control({ slug, action })
    answer(w, request)
    const result = await w.t.goal_control({ slug, action })
    assert.notEqual(request.item, readGoal(w.home, slug, w.env).item)
    assert.equal(w.orca.state.itemStatuses[request.item], 'done')
    assert.equal(result.status, action === 'pause' ? 'paused' : 'active')
    assert.equal(w.orca.state.automations.length, action === 'pause' ? 0 : 1)
  }
  assert.equal(readGoal(w.home, slug, w.env).status, 'paused')
  assert.equal(botOverview(w.bot, { env: w.env }).goals[0].status, 'paused')
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: slug, now })).run, false)
  const close = await w.t.goal_close({ slug, reason: 'Owner stopped recurring triage' })
  assert.equal(close.needs_approval, true)
  answer(w, close)
  assert.equal((await w.t.goal_close({ slug, reason: 'Owner stopped recurring triage' })).status, 'closed')
  assert.equal(w.orca.state.itemStatuses[close.item], 'done')
  assert.ok(existsSync(join(w.home, `goals/${slug}/GOAL.md`)))
})

test('capability discovery does not turn role-only chat reads or an unrecognized API into approval', async () => {
  const calls = []
  const orca = createOrca(async args => {
    calls.push(args)
    return { code: 0, stdout: JSON.stringify({ schemaVersion: 1, commands: [{ command: 'agent read' }, { command: 'bot item show' }, { command: 'bot item set' }, { command: 'unknown owner events' }] }), stderr: '' }
  })
  const result = await setupCapabilities(orca)
  assert.equal(result.discovered, true)
  assert.equal(result.directChatApproval, false)
  assert.equal(result.itemAskApproval, true)
  assert.deepEqual(calls[0], ['agent-context', '--json'])
  assert.equal((await setupCapabilities({ commandSchema: async () => { throw new Error('offline') } })).directChatApproval, false)
})

test('learning capture writes no quiz flag, and host pause creates a disabled check-in', async () => {
  const w = world()
  updateState(w.home, s => ({ ...s, paused: true }), w.env)
  const c = await w.t.goal_capture({ ...plan(), kind: 'learning' })
  const request = await w.t.goal_setup({ id: c.id })
  answer(w, request)
  await w.t.goal_setup({ id: c.id })
  assert.equal('quiz' in readGoal(w.home, c.plan.slug, w.env), false)
  assert.doesNotMatch(readFileSync(join(w.home, 'goals', c.plan.slug, 'GOAL.md'), 'utf8'), /quiz/i)
  assert.equal(w.orca.state.automations[0].enabled, false)
})

test('a concurrent stop while the schedule is created removes that late job', async () => {
  const w = world()
  const { candidate } = await approved(w)
  const call = w.orca.call
  w.orca.call = async args => {
    const result = await call(args)
    if (args[0] === 'automations' && args[1] === 'create') updateState(w.home, s => ({ ...s, goals: { ...s.goals, [candidate.plan.slug]: { ...s.goals[candidate.plan.slug], status: 'closed', checkin: null } } }), w.env)
    return result
  }
  await assert.rejects(w.t.goal_setup({ id: candidate.id }), /stopped during scheduling/)
  assert.equal(w.orca.state.automations.length, 0)
})

test('setup refuses a conflicting owner goal file and preserves its content', async () => {
  const { writeInHome } = await import('../lib/files.mjs')
  const w = world()
  const { candidate } = await approved(w)
  const link = fsOps.link
  let interrupted = true
  fsOps.link = (from, to) => {
    if (interrupted && String(to).replaceAll('\\', '/').endsWith('/GOAL.md')) { interrupted = false; throw new Error('interrupted') }
    return link(from, to)
  }
  try { await assert.rejects(w.t.goal_setup({ id: candidate.id }), /interrupted/) }
  finally { fsOps.link = link }
  writeInHome(w.home, `goals/${candidate.plan.slug}/GOAL.md`, '# Owner edited this file\n', w.env)
  await assert.rejects(w.t.goal_setup({ id: candidate.id }), /refusing to overwrite/)
  assert.equal(readFileSync(join(w.home, `goals/${candidate.plan.slug}/GOAL.md`), 'utf8'), '# Owner edited this file\n')
  assert.equal(w.orca.state.automations.length, 0)
})

test('a one-off request about every issue is not classified as recurring', async () => {
  const w = world()
  await assert.rejects(() => w.t.goal_capture({ ...plan(), request: 'Show me every issue assigned to me.' }), /repeated cited signals/)
})

test('stopping an approved but incomplete setup prevents later resurrection', async () => {
  const w = world()
  const { candidate } = await approved(w)
  const link = fsOps.link
  fsOps.link = (from, to) => {
    if (String(to).replaceAll('\\', '/').endsWith('/GOAL.md')) throw new Error('file creation stopped')
    return link(from, to)
  }
  try { await assert.rejects(w.t.goal_setup({ id: candidate.id }), /file creation stopped/) }
  finally { fsOps.link = link }
  const request = await w.t.goal_close({ slug: candidate.plan.slug, reason: 'Stop this setup' })
  assert.equal(request.needs_approval, true)
  answer(w, request)
  await w.t.goal_close({ slug: candidate.plan.slug, reason: 'Stop this setup' })
  await assert.rejects(w.t.goal_setup({ id: candidate.id }), /paused or stopped/)
  assert.equal(w.orca.state.automations.length, 0)
  assert.equal(readGoal(w.home, candidate.plan.slug, w.env).status, 'closed')
})

test('stop also works after the approved goal record committed but before its folder exists', async () => {
  const w = world()
  const { candidate } = await approved(w)
  const link = fsOps.link
  let crash = true
  fsOps.link = (from, to) => {
    const result = link(from, to)
    if (crash && String(to).endsWith('.json') && JSON.parse(readFileSync(from, 'utf8')).state?.goals?.[candidate.plan.slug]) {
      crash = false
      throw new Error('crashed after goal record commit')
    }
    return result
  }
  try { await assert.rejects(w.t.goal_setup({ id: candidate.id }), /crashed after goal record/) }
  finally { fsOps.link = link }
  assert.ok(!existsSync(join(w.home, 'goals', candidate.plan.slug)))
  assert.equal(readGoal(w.home, candidate.plan.slug, w.env).status, 'incomplete')
  const request = await w.t.goal_close({ slug: candidate.plan.slug, reason: 'Stop before creating files' })
  assert.equal(request.needs_approval, true)
  answer(w, request)
  await w.t.goal_close({ slug: candidate.plan.slug, reason: 'Stop before creating files' })
  await assert.rejects(w.t.goal_setup({ id: candidate.id }), /paused or stopped/)
  assert.ok(!existsSync(join(w.home, 'goals', candidate.plan.slug)))
})

for (const existingKind of ['candidate', 'goal', 'folder']) test(`slug collisions are detected before approval against an existing ${existingKind}`, async () => {
  const { mkdirSync } = await import('node:fs')
  const w = world()
  const first = await w.t.goal_capture({ ...plan(), title: 'Swift study!' })
  if (existingKind === 'goal') {
    const request = await w.t.goal_setup({ id: first.id })
    answer(w, request)
    await w.t.goal_setup({ id: first.id })
  } else if (existingKind === 'folder') {
    await w.t.goal_setup_cancel({ id: first.id })
    mkdirSync(join(w.home, 'goals', 'swift-study'), { recursive: true })
  }
  const before = w.orca.calls.length
  const second = await w.t.goal_capture({ ...plan(), title: 'Swift study?', action: 'Study a different topic.', scope: 'A different source scope.' })
  assert.ok(w.orca.calls.slice(before).every(args => args[2] === 'list'))
  if (existingKind === 'candidate') assert.equal(second.id, first.id)
  else assert.equal(second.existing[0].slug, 'swift-study')
})

test('capture rechecks slug reservations after losing a concurrent state commit', async () => {
  const w = world()
  const link = fsOps.link
  let other
  let once = true
  fsOps.link = (from, to) => {
    if (once && String(to).endsWith('.json')) {
      once = false
      other = { id: 'a'.repeat(32), status: 'draft', plan: { ...plan(), slug: 'swift-study', title: 'Swift study!', action: 'Another action.', scope: 'Another scope.' } }
      updateState(w.home, s => ({ ...s, goalSetups: { [other.id]: other } }), w.env)
    }
    return link(from, to)
  }
  let result
  try { result = await w.t.goal_capture({ ...plan(), title: 'Swift study?' }) }
  finally { fsOps.link = link }
  assert.equal(result.id, other.id)
  assert.equal(Object.keys(readState(w.home, w.env).goalSetups).length, 1)
})

test('a folder created after capture is rejected before requesting approval', async () => {
  const { mkdirSync } = await import('node:fs')
  const w = world()
  const c = await w.t.goal_capture(plan())
  mkdirSync(join(w.home, 'goals', c.plan.slug), { recursive: true })
  await assert.rejects(w.t.goal_setup({ id: c.id }), /already reserved/)
  assert.ok(w.orca.calls.every(args => args[2] === 'list'))
})

test('an expired setup lease does not hide the original operation error', async () => {
  const w = world()
  const c = await w.t.goal_capture(plan())
  const call = w.orca.call
  w.orca.call = async args => {
    const result = await call(args)
    if (args[2] === 'add') {
      updateState(w.home, s => ({ ...s, goalSetups: { ...s.goalSetups, [c.id]: { ...s.goalSetups[c.id], lease: { ...s.goalSetups[c.id].lease, until: 0 } } } }), w.env)
      throw new Error('original item response error')
    }
    return result
  }
  await assert.rejects(w.t.goal_setup({ id: c.id }), /original item response error/)
  assert.equal(readState(w.home, w.env).goalSetups[c.id].error, 'original item response error')
})


test('setup-created and pre-upgrade setup goals keep the first scheduled period after ad hoc work', async () => {
  const w = world()
  const { candidate } = await approved(w)
  await w.t.goal_setup({ id: candidate.id })
  const slug = candidate.plan.slug
  assert.equal(readState(w.home, w.env).goals[slug].cadenceRevision, 1)
  const begin = w.t.goal_checkin_begin({ slug })
  w.t.goal_checkin_advance({ slug, status: 'advanced', checkpoint: 'Ad hoc work today', expected_revision: begin.revision, run_id: begin.run_id })
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: slug, now })).run, true)
  // Already-existing setup records also have setupId, even without the new revision field.
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, [slug]: { ...s.goals[slug], cadenceRevision: undefined } } }), w.env)
  assert.equal((await runPrecheck({ ...w, job: 'goal-checkin', goal: slug, now })).run, true)
  assert.notEqual(w.t.goal_checkin_begin({ slug, cadence: true }).completed, true)
})
