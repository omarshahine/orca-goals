// Codex round 2 regressions on PR #2: the markdown projection of a proposal's
// state must converge after a late renderer, a crash after a decision's commit,
// and an interrupted phase 1 migration. Each test fails on abde470.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { readState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { parseFrontmatter, pendingProposals } from '../lib/tools/proposals.mjs'
import activate, { deactivate } from '../worker.mjs'
import { fakeHost, fakeOrca, fakeWorld, fakeSession, approveProposal } from './helpers.mjs'

const clock = () => new Date('2026-11-30T10:00:00')
function toolsFor(w) {
  const orca = fakeOrca()
  const env = fakeSession(w).env
  const t = Object.fromEntries(allTools({ ...w, clock, env, orca }).map(x => [x.name, x.handler]))
  const decide = t.proposal_decide
  return { ...t, proposal_decide: args => approveProposal(decide, orca, args, clock) }
}
const ev = ['2026-11-24 did the repeat work [chat:c1 2026-11-24]', '2026-11-28 did it again [chat:c2 2026-11-28]']
const skill = (over = {}) => ({ kind: 'skill', name: 'repeat-work', description: 'Do the repeat work.', markdown: '# Repeat work\n', evidence: ev, ...over })
// Paths with '/' on any host (Windows reports backslashes).
const slash = (p) => String(p).split('\\').join('/')
const fm = (home, rel) => parseFrontmatter(readFileSync(join(home, rel), 'utf8')).data

// Run proposal_decide in another Node process. With exitOn, that process
// dies (exit 9) right before its first rename onto a path ending in exitOn,
// after the state commit: a crash between the commit and the markdown.
function decideInChild(w, path, decision, exitOn = null) {
  const mod = new URL('../lib/tools/index.mjs', import.meta.url).href
  const helpers = new URL('./helpers.mjs', import.meta.url).href
  const env = fakeSession(w).env
  const script = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const exitOn = ${JSON.stringify(exitOn)};
if (exitOn) { const orig = fs.renameSync; fs.renameSync = (a, b) => { if (String(b).split(String.fromCharCode(92)).join('/').endsWith(exitOn)) process.exit(9); return orig(a, b) }; syncBuiltinESMExports() }
const { allTools } = await import(${JSON.stringify(mod)});
const { fakeOrca, approveProposal } = await import(${JSON.stringify(helpers)});
const orca = fakeOrca();
const clock = () => new Date('2026-11-30T11:00:00');
const t = Object.fromEntries(allTools({ bot: ${JSON.stringify(w.bot)}, home: ${JSON.stringify(w.home)}, clock, orca }).map((x) => [x.name, x.handler]));
process.stdout.write(JSON.stringify(await approveProposal(t.proposal_decide, orca, { path: ${JSON.stringify(path)}, decision: ${JSON.stringify(decision)} }, clock)));`
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...env }, encoding: 'utf8' })
}

test('a renderer that read the state before a decision committed does not leave the file stale', () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  t.proposal_write(skill())
  // Pause the next refresh after its raw PROPOSAL.md landed, at its first read
  // of that file: the renderer has read the state by then. Decide in another
  // process right there, then let the renderer finish with what it read.
  const origRename = fs.renameSync
  const origRead = fs.readFileSync
  let landed = false
  let child = null
  fs.renameSync = (a, b) => {
    const r = origRename(a, b)
    if (slash(b).endsWith('proposals/skills/repeat-work/PROPOSAL.md')) landed = true
    return r
  }
  fs.readFileSync = (p, ...rest) => {
    if (landed && !child && slash(p).endsWith('proposals/skills/repeat-work/PROPOSAL.md')) child = decideInChild(w, 'proposals/skills/repeat-work', 'rejected')
    return origRead(p, ...rest)
  }
  syncBuiltinESMExports()
  try {
    t.proposal_write(skill({ description: 'Refreshed.' }))
  } finally {
    fs.renameSync = origRename
    fs.readFileSync = origRead
    syncBuiltinESMExports()
  }
  assert.ok(child, 'the race was forced')
  assert.equal(child.status, 0, child.stderr)
  const data = fm(w.home, 'proposals/skills/repeat-work/PROPOSAL.md')
  assert.equal(readState(w.home).proposals['skills/repeat-work'].status, 'rejected')
  assert.deepEqual([data.status, data.owner_words], ['rejected', 'Approve'])
  assert.equal(Number(data.rev), readState(w.home).proposals['skills/repeat-work'].rev)
})

test('a crash after a decision committed is finished by repeating the same decision', async () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  t.proposal_write(skill())
  const r = decideInChild(w, 'proposals/skills/repeat-work', 'rejected', 'proposals/skills/repeat-work/PROPOSAL.md')
  assert.equal(r.status, 9, 'the child died after the commit')
  assert.equal(readState(w.home).proposals['skills/repeat-work'].status, 'rejected')
  assert.equal(fm(w.home, 'proposals/skills/repeat-work/PROPOSAL.md').status, 'proposed', 'the crash left the file behind')
  const again = await t.proposal_decide({ path: 'proposals/skills/repeat-work', decision: 'rejected' })
  assert.equal(again.status, 'rejected')
  assert.deepEqual([fm(w.home, 'proposals/skills/repeat-work/PROPOSAL.md').status, fm(w.home, 'proposals/skills/repeat-work/PROPOSAL.md').owner_words], ['rejected', 'Approve'])
  await assert.rejects(t.proposal_decide({ path: 'proposals/skills/repeat-work', decision: 'applied' }), /copy .* first|already rejected/)
})

test('a crash after a decision committed is repaired by the next refresh attempt', () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  t.proposal_write(skill())
  assert.equal(decideInChild(w, 'proposals/skills/repeat-work', 'rejected', 'proposals/skills/repeat-work/PROPOSAL.md').status, 9)
  assert.throws(() => t.proposal_write(skill()), /rejected/)
  assert.deepEqual([fm(w.home, 'proposals/skills/repeat-work/PROPOSAL.md').status, fm(w.home, 'proposals/skills/repeat-work/PROPOSAL.md').owner_words], ['rejected', 'Approve'])
})

function legacy(w, name) {
  mkdirSync(join(w.home, 'proposals/skills', name), { recursive: true })
  writeFileSync(join(w.home, 'proposals/skills', name, 'SKILL.md'), `---\nstatus: proposed\nkind: skill\ndate: 2026-11-20\nbot: ${w.bot}\n---\n\n# Old skill\n\nDo the old thing.\n\n## Evidence it repeats\n\n- 2026-11-13 first time\n- 2026-11-20 second time\n`)
}

test('an interrupted phase 1 migration is finished when the panel refreshes', async () => {
  const w = fakeWorld()
  const orca = fakeOrca()
  // An enrolled home, as the panel only touches enrolled bots.
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind/VERSION'), '0.2.0\n')
  legacy(w, 'old-skill')
  // Dies after the commit and after PROPOSAL.md, right before SKILL.md.
  assert.equal(decideInChild(w, 'proposals/skills/old-skill', 'rejected', 'proposals/skills/old-skill/SKILL.md').status, 9)
  assert.equal(readState(w.home).proposals['skills/old-skill'].status, 'rejected')
  assert.match(readFileSync(join(w.home, 'proposals/skills/old-skill/SKILL.md'), 'utf8'), /^---\nstatus: proposed/, 'SKILL.md still in the old layout')

  const { host, requests } = fakeHost({ bots: w.bot })
  activate(host, { cli: orca })
  deactivate()
  const o = await requests['mind.overview']({})
  assert.deepEqual(o.bots[0].proposals.filter((p) => p.path === 'proposals/skills/old-skill'), [])
  const pr = fm(w.home, 'proposals/skills/old-skill/PROPOSAL.md')
  assert.deepEqual([pr.status, pr.owner_words, pr.migrated], ['rejected', 'Approve', 'phase 1'])
  assert.deepEqual(fm(w.home, 'proposals/skills/old-skill/SKILL.md'), { name: 'old-skill', description: 'Old skill' })
  assert.match(readFileSync(join(w.home, 'proposals/skills/old-skill/PROPOSAL.md'), 'utf8'), /- 2026-11-13 first time/)
  assert.deepEqual(pendingProposals(w.home), [])
})

test('an interrupted phase 1 migration is finished by repeating the decision', async () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  legacy(w, 'old-skill')
  assert.equal(decideInChild(w, 'proposals/skills/old-skill', 'rejected', 'proposals/skills/old-skill/SKILL.md').status, 9)
  assert.equal((await t.proposal_decide({ path: 'proposals/skills/old-skill', decision: 'rejected' })).status, 'rejected')
  assert.equal(fm(w.home, 'proposals/skills/old-skill/PROPOSAL.md').status, 'rejected')
  assert.deepEqual(fm(w.home, 'proposals/skills/old-skill/SKILL.md'), { name: 'old-skill', description: 'Old skill' })
})
