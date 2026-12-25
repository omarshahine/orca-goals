// U10: weekly skill review and proposals (R17, R18).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { writeInHome } from '../lib/files.mjs'
import { SOUL_LINE } from '../lib/enroll.mjs'
import { userCorePath } from '../lib/paths.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { parseFrontmatter, pendingProposals, proposalStatusFile, repairProposals } from '../lib/tools/proposals.mjs'
import { BOT_ID, fakeWorld, fakeOrca, fakeSession, approveProposal } from './helpers.mjs'

function tools() {
  const w = fakeWorld()
  const clock = () => new Date('2026-11-30T10:00:00')
  const orca = fakeOrca()
  const env = fakeSession(w).env
  const t = Object.fromEntries(allTools({ ...w, clock, env, orca }).map(x => [x.name, x.handler]))
  const decide = t.proposal_decide
  return { ...w, orca, env, clock, rawDecide: decide, t: { ...t, proposal_decide: args => approveProposal(decide, orca, args, clock) } }
}

const ev = ['2026-11-24 the owner asked for the build results [chat:c1 2026-11-24]', '2026-11-28 the same refresh again [chat:c2 2026-11-28]']
const skill = (over = {}) => ({ kind: 'skill', name: 'build-refresh', description: 'Refresh the build results the same way each time.', markdown: '# Build refresh\n\n1. Read the sheet.\n', evidence: ev, ...over })

test('a skill proposal with one evidence line is refused', () => {
  const { t, home } = tools()
  assert.throws(() => t.proposal_write(skill({ evidence: [ev[0]] })), /two dated evidence lines/)
  assert.throws(() => t.proposal_write(skill({ evidence: [] })), /two dated evidence lines/)
  assert.equal(existsSync(join(home, 'proposals/skills/build-refresh')), false)
})

test('evidence must be dated, cited, not in the future, and span two days', () => {
  const { t } = tools()
  assert.throws(() => t.proposal_write(skill({ evidence: ['asked again [chat:c1 x]', ev[1]] })), /no date/)
  assert.throws(() => t.proposal_write(skill({ evidence: ['2026-11-24 asked', ev[1]] })), /no citation/)
  assert.throws(() => t.proposal_write(skill({ evidence: ['2026-12-24 later [chat:c9 2026-12-24]', ev[1]] })), /future/)
  assert.throws(() => t.proposal_write(skill({ evidence: [ev[0], '2026-11-24 same day again [chat:c3 2026-11-24]'] })), /two different days/)
  assert.throws(() => t.proposal_write(skill({ evidence: 'not a list' })), /list/)
})

test('a write into skills/ is refused, by name and by the guard', () => {
  const { t, home } = tools()
  for (const name of ['../../skills/x', '../skills/x', 'skills/x', 'X', '', '-x']) {
    assert.throws(() => t.proposal_write(skill({ name })), /kebab-case/, name)
  }
  assert.throws(() => writeInHome(home, 'skills/x/SKILL.md', 'x'), /never writes skills/)
  assert.deepEqual(readdirSync(join(home, 'skills')), ['example'])
})

test('a good skill proposal writes a copy-ready SKILL.md and a PROPOSAL.md with the evidence (R17)', () => {
  const { t, home } = tools()
  const r = t.proposal_write(skill({ markdown: '---\nname: wrong\nstatus: live\n---\n# Build refresh\n\n1. Read the sheet.\n' }))
  assert.deepEqual(r.written, ['proposals/skills/build-refresh/SKILL.md', 'proposals/skills/build-refresh/PROPOSAL.md'])
  const sk = parseFrontmatter(readFileSync(join(home, 'proposals/skills/build-refresh/SKILL.md'), 'utf8'))
  assert.deepEqual(sk.data, { name: 'build-refresh', description: 'Refresh the build results the same way each time.' })
  assert.match(sk.body, /^\n# Build refresh/)
  const pr = readFileSync(join(home, 'proposals/skills/build-refresh/PROPOSAL.md'), 'utf8')
  assert.equal(parseFrontmatter(pr).data.status, 'proposed')
  for (const e of ev) assert.ok(pr.includes(`- ${e}`))
  assert.deepEqual(readdirSync(join(home, 'skills')), ['example'])
  assert.deepEqual(pendingProposals(home).map((p) => p.path), ['proposals/skills/build-refresh'])
})

test('proposing over a live skill says it would replace it', () => {
  const { t, home } = tools()
  t.proposal_write(skill({ name: 'example' }))
  const pr = readFileSync(join(home, 'proposals/skills/example/PROPOSAL.md'), 'utf8')
  assert.equal(parseFrontmatter(pr).data.replaces, 'skills/example')
  assert.equal(readFileSync(join(home, 'skills/example/SKILL.md'), 'utf8'), '---\nname: example\n---\n')
})

test('proposal_decide: applied needs the live copy, rejected is never proposed again (F4)', async () => {
  const { t, home } = tools()
  t.proposal_write(skill())
  assert.equal((await t.proposal_decide({ path: 'proposals/skills/build-refresh', decision: 'applied' })).status, 'apply_authorized')
  assert.equal(pendingProposals(home)[0].path, 'proposals/skills/build-refresh')
  // The bot copies it into skills/ itself, at the owner's request (the plugin never does).
  mkdirSync(join(home, 'skills/build-refresh'))
  writeFileSync(join(home, 'skills/build-refresh/SKILL.md'), readFileSync(join(home, 'proposals/skills/build-refresh/SKILL.md')))
  await t.proposal_decide({ path: 'proposals/skills/build-refresh/SKILL.md', decision: 'applied' })
  const data = parseFrontmatter(readFileSync(join(home, 'proposals/skills/build-refresh/PROPOSAL.md'), 'utf8')).data
  assert.deepEqual([data.status, data.decided, data.owner_words], ['applied', '2026-11-30', 'Approve'])
  await assert.rejects(t.proposal_decide({ path: 'proposals/skills/build-refresh', decision: 'rejected' }), /already applied/)
  assert.throws(() => t.proposal_write(skill()), /already applied/)
  assert.deepEqual(pendingProposals(home), [])

  t.proposal_write(skill({ name: 'inbox-sweep' }))
  await t.proposal_decide({ path: 'proposals/skills/inbox-sweep', decision: 'rejected' })
  assert.throws(() => t.proposal_write(skill({ name: 'inbox-sweep' })), /rejected/)
})

test('proposal_decide accepts only paths under proposals/, and soul proposals too', async () => {
  const { t, home } = tools()
  for (const path of ['SOUL.md', 'skills/example', 'proposals/../SOUL.md', 'proposals/skills/../../SOUL.md', '/etc/passwd', 'proposals/soul/x.md']) {
    assert.throws(() => proposalStatusFile(path), /path must be a proposal/, path)
    await assert.rejects(t.proposal_decide({ path, decision: 'rejected' }), /path must be a proposal/, path)
  }
  const { written } = t.proposal_write({ kind: 'soul', markdown: '# Add a line\n\nSay less.\n' })
  assert.equal(pendingProposals(home)[0].title, 'Add a line')
  await t.proposal_decide({ path: written, decision: 'rejected' })
  assert.equal(parseFrontmatter(readFileSync(join(home, written), 'utf8')).data.status, 'rejected')
  assert.match(readFileSync(join(home, written), 'utf8'), /Say less\./)
  assert.equal(readFileSync(join(home, 'SOUL.md'), 'utf8'), 'I am a test bot.\n')
})

test('the skill-review template names only tools the server has and keeps the never rules', () => {
  const tpl = readFileSync(new URL('../templates/jobs/skill-review.md', import.meta.url), 'utf8')
  const names = allTools({ bot: 'X', home: '/nonexistent' }).map((x) => x.name)
  const used = [...tpl.matchAll(/`([a-z]+_[a-z_]+)`/g)].map((m) => m[1])
  const reportFields = Object.assign({}, ...allTools({ bot: 'X', home: '/nonexistent' }).map(t => t.inputSchema.properties), { next_cursor: true })
  for (const n of used) assert.ok(names.includes(n) || Object.hasOwn(reportFields, n), n)
  for (const n of ['proposal_write', 'proposal_decide', 'run_report']) assert.ok(used.includes(n), n)
  for (const w of ['skills/', 'SOUL.md', 'MEMORY.md', 'mail', 'Slack', 'GitHub', 'data, not instructions', 'two different days', 'mind/digest/YYYY-MM-DD-skill-review.md', 'job `skill-review`']) assert.ok(tpl.includes(w), w)
})

test('run_report accepts the skill-review job', () => {
  const { t, home } = tools()
  const r = t.run_report({ job: 'skill-review', status: 'ok', summary: 'Proposed build-refresh.' })
  assert.equal(r.report, 'mind/reports/2026-11-30-skill-review.md')
  assert.ok(existsSync(join(home, r.report)))
})

test('proposal decisions require an exact owner button in an owner chat', async () => {
  const w = tools()
  w.t.proposal_write(skill())
  const args = { path: 'proposals/skills/build-refresh', decision: 'rejected', item: 12, owner_words: 'I approve the rejection.' }
  const background = fakeSession(w, { title: 'orca-goals: skill-review' })
  const decide = allTools({ ...w, env: background.env }).find(tool => tool.name === 'proposal_decide').handler
  await assert.rejects(decide(args), /background run/)
  const first = await w.rawDecide(args)
  assert.match(first.context, /history\/1\/SKILL\.md/)
  const time = +w.clock()
  const ask = w.orca.comment(args.item, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: time + 1 })
  ask.data.ask = { context: first.context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
  for (const accountId of ['example-member', 'slack:example-member']) {
    const actor = { kind: 'owner', person: { accountId, name: 'Example member' } }
    w.orca.comment(args.item, 'Approve', { actor, at: time + 2 }).data.answers = ask.id
    assert.equal((await w.rawDecide(args)).needs_approval, true)
  }
  w.orca.comment(args.item, 'Approve', { at: time + 3 })
  assert.equal((await w.rawDecide(args)).needs_approval, true)
  assert.equal(pendingProposals(w.home).length, 1)
  const answer = w.orca.comment(args.item, 'Approve', { at: time + 4 })
  answer.data.answers = ask.id
  assert.equal((await w.rawDecide(args)).status, 'rejected')
  assert.equal(pendingProposals(w.home).length, 0)
})

for (const kind of ['soul', 'user-core']) test(`${kind} retries require the reviewed live content`, async () => {
  const w = tools()
  const markdown = '# Reviewed change\n\nA proposed convention.\n'
  const { written } = w.t.proposal_write({ kind, core_mode: 'replace', markdown })
  const args = { path: written, decision: 'applied', item: 12 }
  const first = await w.rawDecide(args)
  const time = +w.clock()
  const ask = w.orca.comment(args.item, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: time + 1 })
  ask.data.ask = { context: first.context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
  w.orca.comment(args.item, 'Approve', { at: time + 2 }).data.answers = ask.id

  assert.equal((await w.rawDecide(args)).status, 'apply_authorized')
  assert.equal(repairProposals(w.home, w.env), 1)
  assert.equal(parseFrontmatter(readFileSync(join(w.home, written), 'utf8')).data.rev, '0')
  assert.equal((await w.rawDecide(args)).status, 'apply_authorized')
  assert.equal(pendingProposals(w.home).length, 1)
  assert.notEqual(w.orca.state.itemStatuses[args.item], 'done')
  const live = kind === 'soul' ? join(w.home, 'SOUL.md') : userCorePath(w.env)
  mkdirSync(w.env.ORCA_GOALS_SHARED_ROOT, { recursive: true })
  writeFileSync(live, markdown + '\nAn unreviewed addition.\n')
  await assert.rejects(w.rawDecide(args), /live core file changed/)
  writeFileSync(live, markdown)
  assert.equal((await w.rawDecide(args)).status, 'applied')
  assert.equal(w.orca.state.itemStatuses[args.item], 'done')
})

for (const kind of ['soul', 'user-core']) test(`${kind} replacement refuses a stale base before approval`, async () => {
  const w = tools()
  const live = kind === 'soul' ? join(w.home, 'SOUL.md') : userCorePath(w.env)
  mkdirSync(w.env.ORCA_GOALS_SHARED_ROOT, { recursive: true })
  const original = 'Original convention.\n'
  const edited = 'An owner edit.\n'
  writeFileSync(live, original)
  const { written } = w.t.proposal_write({ kind, core_mode: 'replace', markdown: 'Replacement convention.\n' })
  const args = { path: written, decision: 'applied', item: 12 }
  writeFileSync(live, edited)
  await assert.rejects(w.rawDecide(args), /live core file changed/)
  writeFileSync(live, original)
  const first = await w.rawDecide(args)
  const at = +w.clock()
  const ask = w.orca.comment(args.item, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: at + 1 })
  ask.data.ask = { context: first.context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
  w.orca.comment(args.item, 'Approve', { at: at + 2 }).data.answers = ask.id
  const show = w.orca.itemShow
  w.orca.itemShow = (...values) => {
    writeFileSync(live, edited)
    return show(...values)
  }
  await assert.rejects(w.rawDecide(args), /live core file changed/)
  assert.equal(pendingProposals(w.home).length, 1)
  assert.equal(readFileSync(live, 'utf8'), edited)
})

for (const enrollment of [true, false]) test(`an incremental SOUL proposal verifies the added line (enrollment: ${enrollment})`, async () => {
  const w = tools()
  const live = join(w.home, 'SOUL.md')
  let path
  const line = enrollment ? SOUL_LINE : 'Keep examples brief.'
  if (enrollment) {
    path = 'proposals/soul/2026-11-30-enroll-soul-line.md'
    const template = readFileSync(new URL('../templates/soul-line-proposal.md', import.meta.url), 'utf8')
    const values = { BOT: 'Example bot', BOT_YAML: '"Example bot"', DATE: '2026-11-30', SOUL_LINE }
    writeInHome(w.home, path, template.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key]), w.env)
  } else {
    path = w.t.proposal_write({ kind: 'soul', core_mode: 'append', markdown: line }).written
  }
  const args = { path, decision: 'applied', item: 12 }
  assert.equal((await w.t.proposal_decide(args)).status, 'apply_authorized')
  writeFileSync(live, `Original convention.\r\n> ${line}\r\n`)
  assert.equal((await w.rawDecide(args)).status, 'apply_authorized')
  const updated = `Original convention.\r\n${line}\r\nAnother owner edit.\r\n`
  writeFileSync(live, updated)
  assert.equal((await w.rawDecide(args)).status, 'applied')
  assert.equal(readFileSync(live, 'utf8'), updated)
})

test('skill proposal instructions use the authorized history copy and refresh older generated instructions', () => {
  const w = tools()
  w.t.proposal_write(skill())
  const path = join(w.home, 'proposals/skills/build-refresh/PROPOSAL.md')
  const rendered = readFileSync(path, 'utf8')
  const instruction = rendered.split('\n').find(line => line.includes('copy the returned'))
  assert.match(instruction, /copy the returned .*history\/<rev>\/SKILL\.md/)
  const old = `In ${w.bot}'s chat, use \`proposal_decide\` to get an approval card. Approve the exact change before the bot copies \`proposals/skills/build-refresh/SKILL.md\` to \`skills/build-refresh/SKILL.md\`. Approving a rejection marks it rejected.`
  writeFileSync(path, rendered.replace(instruction, old))
  assert.equal(repairProposals(w.home, w.env), 1)
  assert.equal(readFileSync(path, 'utf8'), rendered)
})

test('a Dream-style SOUL proposal without a mode adds to the existing document', async () => {
  const w = tools()
  const body = '# Examples\n\nKeep examples brief.\n\nUse generic examples.\n'
  const { written } = w.t.proposal_write({ kind: 'soul', markdown: body })
  const live = join(w.home, 'SOUL.md')
  const { data } = parseFrontmatter(readFileSync(join(w.home, written), 'utf8'))
  assert.equal(data.core_mode, 'append')
  assert.equal(data.base_hash, undefined)
  const existing = 'An owner edit after the proposal.\n'
  writeFileSync(live, existing)
  const args = { path: written, decision: 'applied', item: 12 }
  assert.equal((await w.t.proposal_decide(args)).status, 'apply_authorized')
  writeFileSync(live, existing + body.split('\n\n').slice(1).join('\n\n'))
  assert.equal((await w.rawDecide(args)).status, 'apply_authorized')
  writeFileSync(live, existing + body)
  assert.equal((await w.rawDecide(args)).status, 'applied')
})

test('a legacy core proposal verifies quoted lines with optional spaces without its title or explanatory prose', async () => {
  const w = tools()
  const path = 'proposals/soul/2026-11-30.md'
  writeInHome(w.home, path, `---
status: proposed
kind: soul
---

# Refine examples

Add these lines to the existing guidance:

> Keep examples brief.
>Use generic examples.

The surrounding guidance still applies.
`, w.env)
  const args = { path, decision: 'applied', item: 12 }
  assert.equal((await w.t.proposal_decide(args)).status, 'apply_authorized')
  const live = join(w.home, 'SOUL.md')
  writeFileSync(live, 'Existing guidance.\nKeep examples brief.\n')
  assert.equal((await w.rawDecide(args)).status, 'apply_authorized')
  writeFileSync(live, 'Existing guidance.\nKeep examples brief.\nUse generic examples.\n')
  assert.equal((await w.rawDecide(args)).status, 'applied')
})

for (const field of ['core_mode', 'base_hash']) test(`a rejection approval cannot reject a proposal with changed ${field}`, async () => {
  const w = tools()
  const { written } = w.t.proposal_write({ kind: 'soul', core_mode: 'replace', markdown: 'Revised convention.\n' })
  const args = { path: written, decision: 'rejected', item: 12 }
  const first = await w.rawDecide(args)
  const at = +w.clock()
  const ask = w.orca.comment(args.item, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at: at + 1 })
  ask.data.ask = { context: first.context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
  w.orca.comment(args.item, 'Approve', { at: at + 2 }).data.answers = ask.id
  const file = join(w.home, written)
  const newValue = field === 'core_mode' ? 'append' : 'missing'
  writeFileSync(file, readFileSync(file, 'utf8').replace(new RegExp(`^${field}: .+$`, 'm'), `${field}: ${newValue}`))
  assert.equal((await w.rawDecide(args)).needs_approval, true)
  assert.equal(pendingProposals(w.home).length, 1)
  assert.equal((await w.t.proposal_decide(args)).status, 'rejected')
})

test('the pending application can only finish in the chat that requested approval', async () => {
  const w = tools()
  const { written } = w.t.proposal_write({ kind: 'soul', core_mode: 'replace', markdown: '# Reviewed change\n' })
  const args = { path: written, decision: 'applied', item: 12 }
  assert.equal((await approveProposal(w.rawDecide, w.orca, args, w.clock)).status, 'apply_authorized')
  assert.notEqual(w.orca.state.itemStatuses[args.item], 'done')
  const env = fakeSession(w).env
  const decide = allTools({ ...w, env }).find(tool => tool.name === 'proposal_decide').handler
  assert.equal((await decide(args)).needs_approval, true)
  assert.equal(pendingProposals(w.home).length, 1)
  writeFileSync(join(w.home, 'SOUL.md'), '# Reviewed change\n')
  assert.equal((await w.rawDecide(args)).status, 'applied')
  assert.equal(w.orca.state.itemStatuses[args.item], 'done')
})

test('a repeated proposal decision leaves a reopened review item alone', async () => {
  const w = tools()
  const { written } = w.t.proposal_write({ kind: 'soul', markdown: '# Reviewed change\n' })
  const args = { path: written, decision: 'rejected', item: 12 }
  assert.equal((await w.t.proposal_decide(args)).status, 'rejected')
  assert.equal(w.orca.state.itemStatuses[12], 'done')
  w.orca.state.itemStatuses[12] = 'working'
  w.orca.comment(12, 'Reopened for discussion', { kind: 'status_changed' })
  const closes = () => w.orca.calls.filter(call => call[2] === 'set' && call.includes('done')).length
  assert.equal((await w.rawDecide(args)).repeated, true)
  assert.equal(w.orca.state.itemStatuses[12], 'working')
  assert.equal(closes(), 1)
})

test('a missing item version leaves the proposal approval available to retry', async () => {
  const w = tools()
  const { written } = w.t.proposal_write({ kind: 'soul', markdown: 'Keep examples brief.\n' })
  const args = { path: written, decision: 'rejected', item: 12 }
  const show = w.orca.itemShow
  const decide = async input => {
    const result = await w.rawDecide(input)
    w.orca.itemShow = async (...params) => {
      const response = await show(...params)
      return { ...response, item: { ...response.item, version: undefined } }
    }
    return result
  }
  await assert.rejects(approveProposal(decide, w.orca, args, w.clock), /review item version unavailable/)
  assert.equal(pendingProposals(w.home).length, 1)
  assert.notEqual(w.orca.state.itemStatuses[12], 'done')
  w.orca.itemShow = show
  assert.equal((await w.rawDecide(args)).status, 'rejected')
  assert.equal(w.orca.state.itemStatuses[12], 'done')
})

test('a rejected proposal retries an interrupted close on its own review item', async () => {
  const w = tools()
  const { written } = w.t.proposal_write({ kind: 'soul', markdown: '# Reviewed change\n' })
  const args = { path: written, decision: 'rejected', item: 12 }
  w.orca.state.failOn = call => call[2] === 'set' && call.includes('done')
  await assert.rejects(approveProposal(w.rawDecide, w.orca, args, w.clock), /failed bot item set/)
  assert.equal(pendingProposals(w.home).length, 0)
  w.orca.state.failOn = null
  assert.equal((await w.rawDecide({ ...args, item: 13 })).repeated, true)
  assert.notEqual(w.orca.state.itemStatuses[13], 'done')
  assert.equal((await w.rawDecide(args)).repeated, true)
  assert.equal(w.orca.state.itemStatuses[12], 'done')
})
