import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { apply, plan } from '../lib/enroll.mjs'
import { changeTopics } from '../lib/topics.mjs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { parseDoc } from '../lib/frontmatter.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { emptyState, readState, updateState, writeState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { publishLeads, readLeads } from '../lib/tools/study.mjs'
import { fakeOrca, fakeSession, fakeWorld, withApproval } from './helpers.mjs'

const clock = () => new Date('2026-11-30T10:00:00')

function world() {
  const w = fakeWorld()
  const chat = fakeSession(w)
  const orca = fakeOrca()
  const tools = (session) => Object.fromEntries(allTools({ bot: w.bot, home: w.home, env: session.env, clock, session: {}, nodePath: '/usr/local/bin/node', orca }).map((x) => [x.name, x.handler]))
  return { ...w, orca, chat, chatTools: () => tools(chat), runTools: () => tools(fakeSession(w, { title: 'orca-goals: study run 1' })) }
}

async function makeGoal(w, { slug = 'learn-swift-concurrency', title = 'Learn Swift concurrency', kind = 'learning', item = 12 } = {}) {
  const t = w.chatTools()
  t.goal_search({ query: title })
  await withApproval(() => t.goal_create({ title, slug, kind, outcome: 'Ship one feature with actors.', item }), w.orca, item)
}

const topic = (over = {}) => ({ topic: 'Actors', band: 'learning', last_evidence: 'Asked how actor reentrancy works [chat:c1 2026-11-29]', next_review: '2026-12-03', prompts: ['What does reentrancy mean for an actor?', 'When does an await suspend?'], ...over })

const swiftLead = { statement: 'the owner is learning Swift concurrency', kind: 'learning', confidence: 'medium', evidence: ['Asked about actors twice [digest:2026-11-29]'], confirm_if: 'He says he is taking a course', reject_if: 'He says it was a one-off question' }
const runLead = { ...swiftLead, statement: 'the owner is training for a marathon', kind: 'habit', evidence: ['Logged three runs [chat:c2 2026-11-28]'] }
const leadsMd = (home) => readFileSync(join(home, 'goals/LEADS.md'), 'utf8')

async function decide(w, id, decision) {
  const t = w.chatTools()
  return withApproval(() => t.lead_decide({ id, decision, item: 40 }), w.orca, 40)
}

test('study_write validates bands, prompts, dates and sources (R9)', async () => {
  const w = world()
  await makeGoal(w)
  const run = w.runTools()
  const write = (t) => run.study_write({ goals: [{ slug: 'learn-swift-concurrency', topics: [t] }] })
  assert.throws(() => write(topic({ band: 'expert' })), /band must be one of new, learning, solid, mastered/)
  assert.throws(() => write(topic({ prompts: ['only one'] })), /two or three/)
  assert.throws(() => write(topic({ prompts: ['a', 'b', 'c', 'd'] })), /two or three/)
  assert.throws(() => write(topic({ next_review: 'next week' })), /YYYY-MM-DD/)
  assert.throws(() => write(topic({ next_review: '2026-11-01' })), /past/)
  assert.throws(() => write(topic({ last_evidence: 'He said so' })), /source/)
  write(topic())
  const md = readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8')
  for (const s of ['## Learn Swift concurrency', '### Actors', '- Mastery: learning', '- Next review: 2026-12-03', '1. What does reentrancy mean', '[chat:c1 2026-11-29]']) assert.ok(md.includes(s), s)
})

test('Studying covers learning goals only (KD4)', async () => {
  const w = world()
  await makeGoal(w)
  await makeGoal(w, { slug: 'run-a-marathon', title: 'Run a marathon', kind: 'habit', item: 13 })
  assert.throws(() => w.runTools().study_write({ goals: [{ slug: 'run-a-marathon', topics: [topic()] }] }), /learning goals only/)
  assert.throws(() => w.runTools().study_write({ goals: [{ slug: 'nope', topics: [] }] }), /not an active learning goal/)
  w.runTools().study_write({ goals: [] })
  const md = readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8')
  assert.ok(md.includes('Learn Swift concurrency'))
  assert.ok(!md.includes('marathon'))
})

test('Study has no quizzing, even for a legacy GOAL.md that still says quiz: on', async () => {
  const w = world()
  await makeGoal(w)
  const path = join(w.home, 'goals/learn-swift-concurrency/GOAL.md')
  const original = readFileSync(path, 'utf8')
  assert.ok(original.startsWith('---\n'))
  writeFileSync(path, original.replace('\n---\n', '\nquiz: on\n---\n'))
  const before = readFileSync(path, 'utf8')
  assert.equal(parseDoc(before).data.quiz, 'on')
  const r = w.runTools().study_write({ goals: [{ slug: 'learn-swift-concurrency', quiz: 'on', topics: [topic({ quiz: true })] }] })
  assert.deepEqual(r.goals.map((g) => [g.slug, g.topics, 'quiz' in g]), [['learn-swift-concurrency', 1, false]])
  const md = readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8')
  assert.match(md, /- Next review: 2026-12-03/)
  assert.match(md, /- Retrieval prompts:/)
  assert.doesNotMatch(md, /quiz/i)
  assert.equal(readFileSync(path, 'utf8'), before)
})

// A STUDYING.md the plugin published before 1.2.16, registered as its own projection.
function oldProjection(w, { owned }) {
  const path = join(w.home, 'goals/STUDYING.md')
  const old = readFileSync(path, 'utf8')
    .replace('Retrieval prompts stay in this file.', 'Retrieval prompts stay in this file. Quizzing in chat happens only for a goal whose GOAL.md says `quiz: on`, and only the owner turns it on.')
    .replace('(`goals/learn-swift-concurrency`)\n', '(`goals/learn-swift-concurrency`)\n\n- Quiz in chat: on (the owner turned it on in GOAL.md).\n')
    .replace('- Next review: 2026-12-03\n', '- Next review: 2026-12-03\n- Quiz due: 2026-12-03\n')
  assert.equal((old.match(/Quiz/g) || []).length, 3)
  writeFileSync(path, old)
  if (owned) {
    const h = createHash('sha256').update(JSON.stringify(old)).digest('hex')
    updateState(w.home, (st) => ({ ...st, learningTopics: { ...st.learningTopics, projectionHashes: [...(st.learningTopics.projectionHashes || []), h], projection: { hash: h } } }))
  }
  return old
}
const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
async function upgrade(w) {
  const p = await plan({ bot: w.bot, orca: w.orca, pluginRoot, nodePath: '/usr/local/bin/node' })
  await apply(p, { orca: w.orca, pluginRoot, now: clock() })
  return p
}

test('the 1.2.16 update refreshes a generated STUDYING.md so its old quiz lines go away', async () => {
  const w = world()
  await makeGoal(w)
  w.runTools().study_write({ goals: [{ slug: 'learn-swift-concurrency', topics: [topic()] }] })
  oldProjection(w, { owned: true })
  const p = await upgrade(w)
  assert.ok(p.steps.some((s) => s.kind === 'refresh-studying'))
  const md = readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8')
  assert.doesNotMatch(md, /quiz/i)
  for (const line of ['### Actors', '- Mastery: learning', '- Next review: 2026-12-03', '  1. What does reentrancy mean for an actor?']) assert.ok(md.includes(line), line)
  assert.equal((await plan({ bot: w.bot, orca: w.orca, pluginRoot, nodePath: '/usr/local/bin/node' })).steps.some((s) => s.kind === 'refresh-studying'), false)
})

test('the 1.2.16 update leaves an owner-edited STUDYING.md alone', async () => {
  const w = world()
  await makeGoal(w)
  w.runTools().study_write({ goals: [{ slug: 'learn-swift-concurrency', topics: [topic()] }] })
  const old = oldProjection(w, { owned: false })
  const p = await upgrade(w)
  assert.equal(p.steps.some((s) => s.kind === 'refresh-studying'), false)
  assert.equal(readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8'), old)
})

const OLD_POLICY = 'Retrieval prompts stay in this file. Quizzing in chat happens only for a goal whose GOAL.md says `quiz: on`, and only the owner turns it on.'
// The empty projection the old renderer wrote before any ledger existed.
const OLD_EMPTY = `<!-- Written by orca-goals (study_write, topic_upsert). Learning topics are durable; use topic tools to edit. -->\n# Studying\n\nThe owner's learning state. ${OLD_POLICY}\n\nNo active learning goals.\n`
const refreshes = async (w) => (await plan({ bot: w.bot, orca: w.orca, pluginRoot, nodePath: '/usr/local/bin/node' })).steps.some((s) => s.kind === 'refresh-studying')

test('the 1.2.16 update refreshes the exact old ledgerless empty projection but not one with owner notes', async () => {
  const w = world(); const path = join(w.home, 'goals/STUDYING.md')
  mkdirSync(join(w.home, 'goals'), { recursive: true }); writeFileSync(path, OLD_EMPTY)
  assert.equal(readState(w.home).learningTopics, undefined)
  assert.equal(await refreshes(w), true)
  await upgrade(w)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /quiz/i)
  const edited = world(); const editedPath = join(edited.home, 'goals/STUDYING.md')
  mkdirSync(join(edited.home, 'goals'), { recursive: true })
  writeFileSync(editedPath, `${OLD_EMPTY}\nOwner note: start with actors next month.\n`)
  await upgrade(edited)
  assert.equal(readFileSync(editedPath, 'utf8'), `${OLD_EMPTY}\nOwner note: start with actors next month.\n`)
})

test('the refresh resumes when the legacy import committed but publication did not', async () => {
  const w = world(); const path = join(w.home, 'goals/STUDYING.md')
  mkdirSync(join(w.home, 'goals'), { recursive: true }); writeFileSync(path, OLD_EMPTY)
  changeTopics(w.home, [], undefined, clock())
  const ledger = readState(w.home).learningTopics
  assert.ok(ledger.baselineHash); assert.equal(ledger.projection, undefined)
  assert.equal(readFileSync(path, 'utf8'), OLD_EMPTY)
  assert.equal(await refreshes(w), true)
  await upgrade(w)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /quiz/i)
  assert.equal(await refreshes(w), false)
})

test('a current projection that quotes the old quiz policy is not refreshed again', async () => {
  const w = world()
  await makeGoal(w)
  w.runTools().study_write({ goals: [{ slug: 'learn-swift-concurrency', topics: [topic({ prompts: [`What did "${OLD_POLICY}" mean?`, 'When does an await suspend?'] })] }] })
  const path = join(w.home, 'goals/STUDYING.md'); const md = readFileSync(path, 'utf8')
  assert.ok(md.includes(OLD_POLICY))
  assert.equal(await refreshes(w), false)
  await upgrade(w)
  assert.equal(readFileSync(path, 'utf8'), md)
})

test('AE3: a medium-confidence lead lands in LEADS.md and creates no goal and no item (R10, R11)', () => {
  const w = world()
  const r = w.runTools().lead_upsert(swiftLead)
  assert.deepEqual([r.id, r.status], ['the-owner-is-learning-swift-concurrency', 'open'])
  const md = leadsMd(w.home)
  assert.match(md, /## Awaiting the owner\n\n### the owner is learning Swift concurrency/)
  for (const s of ['Confidence: medium', 'Would confirm it: He says he is taking a course', 'Would reject it: He says it was a one-off question', '[digest:2026-11-29]']) assert.ok(md.includes(s), s)
  assert.deepEqual(readdirSync(join(w.home, 'goals')), ['LEADS.md'])
  assert.equal(readState(w.home).goals, undefined)
})

test('a lead needs confidence, cited evidence, confirm-if and reject-if', () => {
  const run = world().runTools()
  const { reject_if, ...noReject } = swiftLead
  assert.throws(() => run.lead_upsert(noReject), /reject_if/)
  assert.throws(() => run.lead_upsert({ ...swiftLead, confirm_if: ' ' }), /confirm_if/)
  assert.throws(() => run.lead_upsert({ ...swiftLead, confidence: 'certain' }), /confidence/)
  assert.throws(() => run.lead_upsert({ ...swiftLead, evidence: ['He seems keen'] }), /source/)
  assert.throws(() => run.lead_upsert({ ...swiftLead, evidence: [] }), /at least one/)
})

test('a rejected lead re-inferred by the job is kept rejected, under any id (R11)', async () => {
  const w = world()
  w.runTools().lead_upsert(swiftLead)
  const r = await decide(w, 'the-owner-is-learning-swift-concurrency', 'no')
  assert.equal(r.status, 'rejected')
  const again = w.runTools().lead_upsert({ ...swiftLead, confidence: 'high' })
  assert.deepEqual([again.status, again.kept], ['rejected', true])
  const other = w.runTools().lead_upsert({ ...swiftLead, id: 'swift-concurrency', statement: 'the owner is learning Swift concurrency.' })
  assert.deepEqual([other.id, other.status], ['the-owner-is-learning-swift-concurrency', 'rejected'])
  const leads = readLeads(w.home)
  assert.equal(leads.length, 1)
  assert.deepEqual([leads[0].status, leads[0].confidence, leads[0].reinferred], ['rejected', 'medium', 2])
  const md = leadsMd(w.home)
  assert.match(md, /## Awaiting the owner\n\n- None\./)
  assert.match(md, /## Rejected\n\n### the owner is learning Swift concurrency/)
  assert.match(md, /The owner decided 2026-11-30: "approve lead-no the-owner-is-learning-swift-concurrency [A-Z0-9]{6}"/)
})

// P2 (round 1): an open lead's id must not reopen a rejected statement.
test('P2: reusing an open lead id for a rejected statement keeps it rejected', async () => {
  const w = world()
  w.runTools().lead_upsert({ ...swiftLead, id: 'swift' })
  await decide(w, 'swift', 'no')
  w.runTools().lead_upsert({ ...runLead, id: 'other' })
  const r = w.runTools().lead_upsert({ ...swiftLead, id: 'other' })
  assert.deepEqual([r.id, r.status, r.kept], ['swift', 'rejected', true])
  const byId = Object.fromEntries(readLeads(w.home).map((l) => [l.id, l]))
  assert.deepEqual([byId.other.status, byId.other.statement], ['open', runLead.statement])
  const md = leadsMd(w.home)
  const awaiting = md.slice(md.indexOf('## Awaiting the owner'), md.indexOf('## Confirmed'))
  assert.ok(!awaiting.includes(swiftLead.statement))
  assert.ok(awaiting.includes(runLead.statement))
})

// P2 (round 1): a slow writer's old LEADS.md must not stay installed over a
// newer rejection.
test('P2: an older LEADS.md copy that lands late is replaced by the newest state', () => {
  const w = world()
  w.runTools().lead_upsert(swiftLead)
  const id = 'the-owner-is-learning-swift-concurrency'
  publishLeads(w.home, process.env, '2026-11-30', {
    beforeWrite: (version, attempt) => {
      if (attempt !== 0) return
      // Another session rejects the lead and publishes, while this writer is
      // about to install its copy rendered from the older state.
      updateState(w.home, (s) => ({ ...s, leads: { ...s.leads, [id]: { ...s.leads[id], status: 'rejected', decided: '2026-11-30', ownerSaid: 'no' } } }))
      publishLeads(w.home, process.env, '2026-11-30')
    },
  })
  const md = leadsMd(w.home)
  assert.match(md, /## Awaiting the owner\n\n- None\./)
  assert.match(md, /## Rejected\n\n### the owner is learning Swift concurrency/)
  assert.equal(Number(/state version (\d+)/.exec(md)[1]), readStateVersion(w.home))
})

function readStateVersion(home) {
  return Math.max(...readdirSync(join(home, 'mind/state')).filter((f) => /^\d{12}\.json$/.test(f)).map((f) => Number(f.slice(0, 12))))
}

// P2 (round 1): inherited properties are not leads.
test('P2: "constructor" and other inherited keys are not leads; damaged records never break LEADS.md', async () => {
  const w = world()
  for (const id of ['constructor', 'tostring', 'hasownproperty']) {
    await assert.rejects(w.chatTools().lead_decide({ id, decision: 'no', item: 40 }), /no lead/)
  }
  assert.equal(readState(w.home).leads, undefined)
  updateState(w.home, (s) => ({ ...s, leads: { broken: { id: 'broken' }, 'not-a-lead': 'x' } }))
  const r = w.runTools().lead_upsert(runLead)
  assert.equal(r.status, 'open')
  assert.deepEqual(readLeads(w.home).map((l) => l.id), ['the-owner-is-training-for-a-marathon'])
  assert.match(leadsMd(w.home), /the owner is training for a marathon/)
  await assert.rejects(w.chatTools().lead_decide({ id: 'broken', decision: 'no', item: 40 }), /no lead/)
})

test('lead_decide: needs the owner\'s comment on the item, is refused in a background run, and yes creates nothing', async () => {
  const w = world()
  const run = w.runTools()
  run.lead_upsert(swiftLead)
  const id = 'the-owner-is-learning-swift-concurrency'
  await assert.rejects(run.lead_decide({ id, decision: 'yes', item: 40 }), /background run/)
  const chat = w.chatTools()
  const first = await chat.lead_decide({ id, decision: 'yes', item: 40 })
  assert.equal(first.needs_approval, true)
  assert.equal(readLeads(w.home)[0].status, 'open')
  // The line for "no" does not approve "yes".
  const no = await chat.lead_decide({ id, decision: 'no', item: 40 })
  w.orca.comment(40, no.phrase)
  assert.equal((await chat.lead_decide({ id, decision: 'yes', item: 40 })).needs_approval, true)
  w.orca.comment(40, first.phrase)
  const r = await chat.lead_decide({ id, decision: 'yes', item: 40 })
  assert.equal(r.status, 'confirmed')
  assert.match(readLeads(w.home)[0].approval.event, /^e\d+$/)
  assert.equal(r.status, 'confirmed')
  assert.match(r.next, /goal_search/)
  assert.deepEqual(readdirSync(join(w.home, 'goals')), ['LEADS.md'])
  assert.equal(w.runTools().lead_upsert(swiftLead).status, 'confirmed')
})

test('leads from two sessions are both kept (versioned state, no lock)', () => {
  const w = world()
  w.runTools().lead_upsert(swiftLead)
  w.runTools().lead_upsert(runLead)
  assert.equal(readLeads(w.home).length, 2)
})

test('the study precheck gates on its own watermark, writes its own digest and refreshes LEADS.md', async () => {
  const { home, bot } = fakeWorld()
  mkdirSync(join(home, 'goals/context-fixture'), { recursive: true })
  writeFileSync(join(home, 'goals/context-fixture/GOAL.md'), '---\ntitle: Legacy project\nkind: project\n---\nRead relevant input.\n')
  const T0 = Date.parse('2026-11-29T12:00:00Z')
  writeState(home, { ...emptyState(), watermarks: { dream: T0 + 10, study: T0 + 10 } })
  const orca = fakeOrca({ chats: [{ id: 'c1', title: 'Home', lastActivityAt: T0 }] })
  assert.equal((await runPrecheck({ bot, job: 'study', home, orca })).run, false)
  orca.state.chats = [{ id: 'c1', title: 'Home', lastActivityAt: T0 + 100 }]
  const dir = claudeProjectDir(home)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 's.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date(T0 + 50).toISOString(), message: { content: 'hi' } }) + '\n')
  const now = new Date('2026-11-30T04:30:00')
  await runPrecheck({ bot, job: 'dream', home, orca, now })
  const r = await runPrecheck({ bot, job: 'study', home, orca, now })
  assert.equal(r.run, true)
  assert.deepEqual(readdirSync(join(home, 'mind/digest')).sort(), ['2026-11-30-study.md', '2026-11-30.md'])
  assert.equal(readState(home).pendingActivity.study, T0 + 100)

  const t = Object.fromEntries(allTools({ bot, home, clock, session: {} }).map((x) => [x.name, x.handler]))
  const before = readState(home).watermarks.dream
  t.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'done' })
  assert.equal(readState(home).watermarks.study, T0 + 100)
  assert.equal(readState(home).watermarks.dream, before)
  assert.ok(existsSync(join(home, 'mind/reports/2026-11-30-study.md')))

  // A LEADS.md left stale (say by a crashed writer) is repaired at the next precheck.
  t.lead_upsert(swiftLead)
  writeFileSync(join(home, 'goals/LEADS.md'), 'stale\n')
  await runPrecheck({ bot, job: 'study', home, orca, now })
  assert.match(leadsMd(home), /the owner is learning Swift concurrency/)
})
