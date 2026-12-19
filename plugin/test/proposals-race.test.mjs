// Codex round 1 regressions on PR #2: a refresh racing a decision, and phase 1
// skill proposals. Each test fails on 250b5f5.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { allTools } from '../lib/tools/index.mjs'
import { parseFrontmatter, pendingProposals, repairProposals } from '../lib/tools/proposals.mjs'
import { fakeWorld, fakeOrca, fakeSession, approveProposal } from './helpers.mjs'

const clock = () => new Date('2026-11-30T10:00:00')
function toolsFor(w) {
  const orca = fakeOrca()
  const env = fakeSession(w).env
  const t = Object.fromEntries(allTools({ ...w, clock, env, orca }).map(x => [x.name, x.handler]))
  const decide = t.proposal_decide
  return { ...t, proposal_decide: args => approveProposal(decide, orca, args, clock) }
}
const ev = ['2026-11-24 did the repeat work [chat:c1 2026-11-24]', '2026-11-28 did it again [chat:c2 2026-11-28]']
const skill = (over = {}) => ({ kind: 'skill', name: 'repeat-work', description: 'Do the repeat work.', markdown: '# Repeat work\n\n1. Step.\n', evidence: ev, ...over })
const status = (home, name) => parseFrontmatter(readFileSync(join(home, 'proposals/skills', name, 'PROPOSAL.md'), 'utf8')).data

// Run proposal_decide in a separate Node process, as the owner's chat would.
function decideInChild(w, path, decision) {
  const mod = new URL('../lib/tools/index.mjs', import.meta.url).href
  const helpers = new URL('./helpers.mjs', import.meta.url).href
  const env = fakeSession(w).env
  const script = `const { allTools } = await import(${JSON.stringify(mod)});
const { fakeOrca, approveProposal } = await import(${JSON.stringify(helpers)});
const orca = fakeOrca();
const clock = () => new Date('2026-11-30T11:00:00');
const t = Object.fromEntries(allTools({ bot: ${JSON.stringify(w.bot)}, home: ${JSON.stringify(w.home)}, clock, orca }).map((x) => [x.name, x.handler]));
process.stdout.write(JSON.stringify(await approveProposal(t.proposal_decide, orca, { path: ${JSON.stringify(path)}, decision: ${JSON.stringify(decision)} }, clock)));`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...env }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}

// Pause the writer right before its first rename onto target and run fn there.
function onFirstRename(target, fn) {
  const orig = fs.renameSync
  let fired = false
  fs.renameSync = (from, to) => {
    if (!fired && String(to) === target) {
      fired = true
      fn()
    }
    return orig(from, to)
  }
  syncBuiltinESMExports()
  return () => {
    fs.renameSync = orig
    syncBuiltinESMExports()
    return fired
  }
}

test('a refresh racing a rejection in another process never undoes it', () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  t.proposal_write(skill())
  const target = join(realpathSync(w.home), 'proposals/skills/repeat-work/SKILL.md')
  let child
  const restore = onFirstRename(target, () => {
    child = decideInChild(w, 'proposals/skills/repeat-work', 'rejected')
  })
  try {
    t.proposal_write(skill({ description: 'Refreshed.' }))
  } catch (err) {
    // Losing to the rejection outright is also a correct outcome.
    assert.match(err.message, /rejected/)
  } finally {
    assert.equal(restore(), true, 'the race was forced')
  }
  assert.equal(child.status, 'rejected')
  const data = status(w.home, 'repeat-work')
  assert.equal(data.status, 'rejected')
  assert.equal(data.owner_words, 'Approve')
  assert.ok(!pendingProposals(w.home).some((p) => p.path === 'proposals/skills/repeat-work'))
  assert.throws(() => t.proposal_write(skill()), /rejected/)
})

test('a decision after a refresh committed still wins when files land late', () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  t.proposal_write(skill())
  const target = join(realpathSync(w.home), 'proposals/skills/repeat-work/PROPOSAL.md')
  const restore = onFirstRename(target, () => decideInChild(w, 'proposals/skills/repeat-work', 'rejected'))
  try {
    t.proposal_write(skill({ description: 'Refreshed again.' }))
  } catch (err) {
    assert.match(err.message, /rejected/)
  } finally {
    assert.equal(restore(), true)
  }
  assert.equal(status(w.home, 'repeat-work').status, 'rejected')
  assert.ok(!pendingProposals(w.home).some((p) => p.path === 'proposals/skills/repeat-work'))
})

// The phase 1 layout: status and evidence inside SKILL.md, no PROPOSAL.md.
function legacy(w, name, status, extra = '') {
  mkdirSync(join(w.home, 'proposals/skills', name), { recursive: true })
  writeFileSync(
    join(w.home, 'proposals/skills', name, 'SKILL.md'),
    `---\nstatus: ${status}\nkind: skill\ndate: 2026-11-20\nbot: ${w.bot}\n${extra}---\n\n# Old skill\n\nDo the old thing.\n\n## Evidence it repeats\n\n- 2026-11-13 first time\n- 2026-11-20 second time\n`,
  )
}

test('a pending phase 1 skill proposal can be rejected, and is migrated with its evidence', async () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  legacy(w, 'old-skill', 'proposed')
  assert.deepEqual(pendingProposals(w.home).map((p) => p.path), ['proposals/skills/old-skill'])
  assert.equal((await t.proposal_decide({ path: 'proposals/skills/old-skill', decision: 'rejected' })).status, 'rejected')
  const data = status(w.home, 'old-skill')
  assert.deepEqual([data.status, data.owner_words, data.date, data.migrated], ['rejected', 'Approve', '2026-11-20', 'phase 1'])
  const pr = readFileSync(join(w.home, 'proposals/skills/old-skill/PROPOSAL.md'), 'utf8')
  assert.match(pr, /- 2026-11-13 first time\n- 2026-11-20 second time/)
  const sk = parseFrontmatter(readFileSync(join(w.home, 'proposals/skills/old-skill/SKILL.md'), 'utf8'))
  assert.deepEqual(sk.data, { name: 'old-skill', description: 'Old skill' })
  assert.match(sk.body, /Do the old thing\./)
  assert.doesNotMatch(sk.body, /Evidence it repeats/)
  assert.deepEqual(pendingProposals(w.home), [])
  assert.throws(() => t.proposal_write(skill({ name: 'old-skill' })), /rejected/)
})

test('a phase 1 skill needs a fresh review and the exact live payload before it is applied', async () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  legacy(w, 'old-skill', 'proposed')
  mkdirSync(join(w.home, 'skills/old-skill'))
  const livePath = join(w.home, 'skills/old-skill/SKILL.md')
  writeFileSync(livePath, '---\nname: old-skill\n---\n')
  const args = { path: 'proposals/skills/old-skill', decision: 'applied' }
  const authorized = await t.proposal_decide(args)
  assert.equal(authorized.status, 'apply_authorized')
  assert.match(authorized.path, /history\/1\/SKILL\.md/)
  assert.equal(pendingProposals(w.home).length, 1)
  assert.equal((await t.proposal_decide(args)).status, 'apply_authorized')
  repairProposals(w.home, w.env)
  writeFileSync(livePath, readFileSync(join(w.home, authorized.path)))
  assert.equal((await t.proposal_decide(args)).status, 'applied')
  assert.equal(status(w.home, 'old-skill').status, 'applied')
})

test('a rejected or applied phase 1 status is honored: not pending, not decidable, not re-proposable', async () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  legacy(w, 'no-skill', 'rejected', 'decided: 2026-11-21\n')
  legacy(w, 'done-skill', 'applied')
  assert.deepEqual(pendingProposals(w.home), [])
  assert.throws(() => t.proposal_write(skill({ name: 'no-skill' })), /rejected the skill "no-skill" on 2026-11-21/)
  assert.throws(() => t.proposal_write(skill({ name: 'done-skill' })), /already applied/)
  await assert.rejects(t.proposal_decide({ path: 'proposals/skills/done-skill', decision: 'rejected' }), /already applied/)
  // The same decision again is idempotent: nothing new, the files are finished.
  assert.equal((await t.proposal_decide({ path: 'proposals/skills/no-skill', decision: 'rejected' })).repeated, true)
  assert.deepEqual([status(w.home, 'no-skill').status, status(w.home, 'no-skill').decided], ['rejected', '2026-11-21'])
  assert.deepEqual(pendingProposals(w.home), [])
})

test('a phase 1 proposed skill refreshed by the weekly job moves to the new layout', () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  legacy(w, 'old-skill', 'proposed')
  t.proposal_write(skill({ name: 'old-skill' }))
  assert.equal(status(w.home, 'old-skill').status, 'proposed')
  assert.deepEqual(parseFrontmatter(readFileSync(join(w.home, 'proposals/skills/old-skill/SKILL.md'), 'utf8')).data, { name: 'old-skill', description: 'Do the repeat work.' })
  assert.deepEqual(pendingProposals(w.home).map((p) => p.path), ['proposals/skills/old-skill'])
})

test('an authorized finish rechecks the live skill inside the state transition', async () => {
  const w = fakeWorld()
  const t = toolsFor(w)
  t.proposal_write(skill())
  const args = { path: 'proposals/skills/repeat-work', decision: 'applied' }
  const authorized = await t.proposal_decide(args)
  const live = join(w.home, 'skills/repeat-work/SKILL.md')
  mkdirSync(join(w.home, 'skills/repeat-work'))
  writeFileSync(live, readFileSync(join(w.home, authorized.path)))
  const originalRead = fs.readFileSync
  let changed = false
  fs.readFileSync = (path, ...rest) => {
    const value = originalRead(path, ...rest)
    if (path === live && !changed) {
      changed = true
      writeFileSync(live, '# A different live skill\n')
    }
    return value
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(t.proposal_decide(args), /exact reviewed base or approved payload/)
    assert.equal(changed, true)
    assert.equal(status(w.home, 'repeat-work').status, 'proposed')
  } finally {
    fs.readFileSync = originalRead
    syncBuiltinESMExports()
  }
})
