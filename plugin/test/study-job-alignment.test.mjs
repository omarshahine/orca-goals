import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca } from './helpers.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { botOverview } from '../lib/overview.mjs'
const now = new Date('2026-12-06T12:00:00Z')
test('quiet Study researches every active goal kind and separately publishes learning and lead evidence', async () => {
 const w = fakeWorld(), orca = fakeOrca(), originals = {}
 for (const kind of ['learning', 'project', 'habit']) {
  mkdirSync(join(w.home, 'goals', kind), { recursive: true })
  const doc = `---\ntitle: Example ${kind}\nkind: ${kind}\nquiz: off\n---\nKeep these owner instructions.\n`
  writeFileSync(join(w.home, 'goals', kind, 'GOAL.md'), doc); originals[kind] = doc
  writeFileSync(join(w.home, 'goals', kind, 'notes.md'), '# Owner notes\nKeep this line.\n')
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, [kind]: { status: 'active', item: kind === 'learning' ? 1 : kind === 'project' ? 2 : 3, kind, files: true, checkpoint: 'Existing checkpoint', checkpointRevision: 4 } } }), w.env)
 }
 const before = structuredClone(readState(w.home, w.env).goals)
 const precheck = await runPrecheck({ ...w, orca, job: 'study', now })
 assert.equal(precheck.run, true); assert.match(precheck.reason, /active goal.*research/)
 const t = Object.fromEntries(allTools({ ...w, orca, clock: () => now }).map(t => [t.name, t.handler]))
 const batch = t.research_begin({})
 assert.deepEqual(new Set(batch.goals.map(g => g.kind)), new Set(['learning', 'project', 'habit']))
 for (const goal of batch.goals) t.research_write({ batch: batch.batch, slug: goal.slug, status: 'brief', summary: `Reviewed ${goal.kind} evidence.`, brief: `# ${goal.kind} research\nA useful cited observation.`, note: `Progress checked for ${goal.kind}.`, next_question: 'What evidence should be checked next?', evidence: [{ citation: `[goal:${goal.slug}]`, text: 'The owner-selected outcome.' }] })
 t.topic_upsert({ slug: 'learning', topic: 'Practice concepts', revision: 0, band: 'learning', last_evidence: 'A practice explanation was discussed [chat:fixture 2026-12-05]', evidence_type: 'research', next_review: '2026-12-10', prompts: ['Explain the idea from memory.', 'Give an example.'] })
 await t.lead_upsert({ statement: 'Review useful practice examples weekly', kind: 'learning', confidence: 'high', evidence: ['Repeated practice discussion [chat:fixture 2026-12-05]'], confirm_if: 'The owner wants a recurring review.', reject_if: 'The discussion was a one-off.' })
 t.run_report({ job: 'study', status: 'ok', summary: 'Researched all active goals and updated learning evidence.' })
 assert.deepEqual(readState(w.home, w.env).goals, before)
 for (const kind of Object.keys(originals)) {
  assert.equal(readFileSync(join(w.home, 'goals', kind, 'GOAL.md'), 'utf8'), originals[kind])
  assert.match(readFileSync(join(w.home, 'goals', kind, 'research.md'), 'utf8'), /useful cited observation/)
  assert.match(readFileSync(join(w.home, 'goals', kind, 'notes.md'), 'utf8'), /Keep this line.[\s\S]*Progress checked/)
 }
 const projection = readFileSync(join(w.home, 'goals/STUDYING.md'), 'utf8')
 assert.match(projection, /Practice concepts/); assert.match(projection, /2026-12-10/); assert.match(projection, /Explain the idea/)
 const leads = readFileSync(join(w.home, 'goals/LEADS.md'), 'utf8')
 assert.match(leads, /high/); assert.match(leads, /recurring review/); assert.match(leads, /one-off/)
 assert.equal(botOverview(w.bot, { env: w.env, now }).feed.cards.filter(c => c.kind === 'research').length, 3)
 assert.ok(!orca.calls.some(args => ['send', 'connect', 'publish'].some(word => args.includes(word))))
})
