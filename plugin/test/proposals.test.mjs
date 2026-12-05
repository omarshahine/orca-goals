// U10: weekly skill review and proposals (R17, R18).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { writeInHome } from '../lib/files.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { parseFrontmatter, pendingProposals, proposalStatusFile } from '../lib/tools/proposals.mjs'
import { fakeWorld } from './helpers.mjs'

function tools() {
  const w = fakeWorld()
  const t = Object.fromEntries(allTools({ bot: w.bot, home: w.home, clock: () => new Date('2026-11-30T10:00:00') }).map((x) => [x.name, x.handler]))
  return { ...w, t }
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

test('proposal_decide: applied needs the live copy, rejected is never proposed again (F4)', () => {
  const { t, home } = tools()
  t.proposal_write(skill())
  assert.throws(() => t.proposal_decide({ path: 'proposals/skills/build-refresh', decision: 'applied', owner_words: 'yes' }), /copy .* first/)
  assert.throws(() => t.proposal_decide({ path: 'proposals/skills/build-refresh', decision: 'applied', owner_words: '  ' }), /owner_words/)
  // The bot copies it into skills/ itself, at the owner's request (the plugin never does).
  mkdirSync(join(home, 'skills/build-refresh'))
  writeFileSync(join(home, 'skills/build-refresh/SKILL.md'), readFileSync(join(home, 'proposals/skills/build-refresh/SKILL.md')))
  t.proposal_decide({ path: 'proposals/skills/build-refresh/SKILL.md', decision: 'applied', owner_words: 'Yes, add it.' })
  const data = parseFrontmatter(readFileSync(join(home, 'proposals/skills/build-refresh/PROPOSAL.md'), 'utf8')).data
  assert.deepEqual([data.status, data.decided, data.owner_words], ['applied', '2026-11-30', 'Yes, add it.'])
  assert.throws(() => t.proposal_decide({ path: 'proposals/skills/build-refresh', decision: 'rejected', owner_words: 'no' }), /already applied/)
  assert.throws(() => t.proposal_write(skill()), /already applied/)
  assert.deepEqual(pendingProposals(home), [])

  t.proposal_write(skill({ name: 'inbox-sweep' }))
  t.proposal_decide({ path: 'proposals/skills/inbox-sweep', decision: 'rejected', owner_words: 'No thanks.' })
  assert.throws(() => t.proposal_write(skill({ name: 'inbox-sweep' })), /rejected/)
})

test('proposal_decide accepts only paths under proposals/, and soul proposals too', () => {
  const { t, home } = tools()
  for (const path of ['SOUL.md', 'skills/example', 'proposals/../SOUL.md', 'proposals/skills/../../SOUL.md', '/etc/passwd', 'proposals/soul/x.md']) {
    assert.throws(() => proposalStatusFile(path), /path must be a proposal/, path)
    assert.throws(() => t.proposal_decide({ path, decision: 'rejected', owner_words: 'no' }), /path must be a proposal/, path)
  }
  const { written } = t.proposal_write({ kind: 'soul', markdown: '# Add a line\n\nSay less.\n' })
  assert.equal(pendingProposals(home)[0].title, 'Add a line')
  t.proposal_decide({ path: written, decision: 'rejected', owner_words: 'Not now.' })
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
