import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { allTools } from '../lib/tools/index.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { fakeWorld, fakeOrca } from './helpers.mjs'
const now = new Date('2026-12-05T03:00:00')
function world(count = 3) {
 const w = fakeWorld(); const orca = fakeOrca()
 for (let i = 0; i < count; i++) {
  const slug = `goal-${i}`; mkdirSync(join(w.home, 'goals', slug), { recursive: true })
  writeFileSync(join(w.home, 'goals', slug, 'GOAL.md'), `---\ntitle: Example ${i}\nkind: ${['learning','project','habit'][i % 3]}\nquiz: off\n---\n# Owner instructions\n\nRead-only research.\n`)
  writeFileSync(join(w.home, 'goals', slug, 'notes.md'), '# Owner notes\n\nKeep this line.\n')
  updateState(w.home, s => ({ ...s, goals: { ...s.goals, [slug]: { status: 'active', files: true, kind: ['learning','project','habit'][i % 3], item: i + 1, checkpointRevision: 7, checkpoint: 'Action checkpoint', currentState: 'Owner state' } } }), w.env)
 }
 const tools = (clock = () => now) => Object.fromEntries(allTools({ ...w, orca, clock }).map(t => [t.name, t.handler]))
 return { ...w, orca, tools, t: tools() }
}
const result = (batch, slug, extra = {}) => ({ batch, slug, status: 'brief', summary: 'Reviewed current evidence.', brief: '# Research brief\n\nA useful result.', next_question: 'What evidence should we check next?', valid_until: '2026-12-07', evidence: [{ citation: `[goal:${slug}]`, text: 'The agreed goal outcome.' }], ...extra })
test('research validity includes the seventh local day in an eastern timezone', () => {
 const before = process.env.TZ; process.env.TZ = 'Pacific/Kiritimati'
 try {
  const w = world(1); const time = new Date('2026-12-05T00:01:00+14:00'); const t = w.tools(() => time)
  const b = t.research_begin({})
  t.research_write(result(b.batch, 'goal-0', { valid_until: '2026-12-12' }))
  assert.equal(readState(w.home,w.env).research.records['goal-0'].valid_until,'2026-12-12')
 } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before }
})

test('persistent publication failure isolates one goal and remains visible in research health', async () => {
 const { fsOps } = await import('../lib/platform.mjs'); const { researchProgress } = await import('../lib/research.mjs')
 const w = world(2); const b = w.t.research_begin({}); const link = fsOps.link
 fsOps.link = (from,to) => { if (String(to).replaceAll('\\','/').includes('/goals/goal-0/hidden_files/research/')) throw new Error('synthetic archive failure'); return link(from,to) }
 try {
  assert.throws(() => w.t.research_write(result(b.batch,'goal-0')), /synthetic archive failure/)
  w.t.research_write(result(b.batch,'goal-1'))
  const { default:fs } = await import('node:fs'); const { syncBuiltinESMExports } = await import('node:module')
  const readdir = fs.readdirSync
  fs.readdirSync = (path,...args) => { if (String(path).replaceAll('\\','/').endsWith('/goals/goal-0/hidden_files/research')) throw new Error('failed goal archive cannot be listed'); return readdir(path,...args) }
  syncBuiltinESMExports()
  try { assert.equal(w.t.research_begin({}).goals.length,0) } finally { fs.readdirSync=readdir;syncBuiltinESMExports() }
  const health = researchProgress(w.home,w.env,now)
  assert.equal(health.reviewed,1); assert.equal(health.blocked,1)
  assert.match(health.outcomes.find(g=>g.slug==='goal-0').reason,/synthetic archive failure/)
 } finally { fsOps.link = link }
 w.t.research_begin({})
 assert.equal(readState(w.home,w.env).research.records['goal-0'].pending,false)
 assert.equal(researchProgress(w.home,w.env,now).blocked,0)
})

test('bounded source probes rotate past the prior budget boundary', async () => {
 const { reuseResearch } = await import('../lib/research.mjs'); const w = world(25)
 for (let round=0;round<5;round++) {
  const t=w.tools();const selected=t.research_begin({})
  for(const g of selected.goals)t.research_write({batch:selected.batch,slug:g.slug,status:'no_change',summary:'Reviewed synthetic input.'})
 }
 for(let i=0;i<25;i++) {
  const path=join(w.home,`goals/goal-${i}/GOAL.md`)
  writeFileSync(path,readFileSync(path,'utf8').replace('quiz: off',`quiz: off\nresearch_sources: ${JSON.stringify(JSON.stringify([{service:"gmail",resource:`gmail:thread:fixture-${i}`,account:"fixture@example.com"}]))}`))
 }
 // Bind the changed goal inputs as previously reviewed, so probes are eligible.
 const { researchGoals } = await import('../lib/research.mjs')
 const goals=researchGoals(w.home,w.env)
 updateState(w.home,s=>({...s,research:{...s.research,records:Object.fromEntries(goals.map(g=>[g.slug,{...s.research.records[g.slug],inputHash:g.inputHash,status:'blocked'}]))}}),w.env)
 w.orca.call=async()=>({})
 await reuseResearch(w.home,w.env,new Date('2026-12-06T03:00:00'),{bot:w.bot,orca:w.orca})
 const first=readState(w.home,w.env).research.probeCursor
 assert.equal(first,20)
 assert.equal(Object.values(readState(w.home,w.env).research.records).filter(r=>r.day==='2026-12-06').length,20)
 await reuseResearch(w.home,w.env,new Date('2026-12-07T03:00:00'),{bot:w.bot,orca:w.orca})
 assert.equal(readState(w.home,w.env).research.probeCursor,15)
 assert.ok(Object.values(readState(w.home,w.env).research.records).every(r=>r.day>='2026-12-06'),'every goal receives a probe within two visits')
})
test('all active goal kinds receive research outcomes without touching action checkpoints', () => {
 const w = world(); updateState(w.home, s => ({ ...s, actions: { receipt: { status: 'confirmed', slug: 'goal-0', used: 1 } }, actionGrants: { exact: { slug: 'goal-0', used: 1 } } }), w.env)
 const before = structuredClone(readState(w.home, w.env).goals); const actionState = structuredClone(readState(w.home, w.env))
 const batch = w.t.research_begin({})
 assert.deepEqual(new Set(batch.goals.map(g => g.kind)), new Set(['learning','project','habit']))
 for (const g of batch.goals) w.t.research_write(result(batch.batch, g.slug))
 assert.equal(w.t.research_begin({}).remaining, 0)
 assert.deepEqual(readState(w.home, w.env).goals, before)
 assert.deepEqual(readState(w.home, w.env).actions, actionState.actions)
 assert.deepEqual(readState(w.home, w.env).actionGrants, actionState.actionGrants)
})
test('bounded batches are fair and deferred goals remain due without looping in one session', () => {
 const w = world(12); const seen = new Set()
 for (let i = 0; i < 3; i++) {
  const batch = w.t.research_begin({ limit: 5 })
  for (const g of batch.goals) { assert.ok(!seen.has(g.slug)); seen.add(g.slug); w.t.research_write({ batch: batch.batch, slug: g.slug, status: g.slug === 'goal-0' ? 'deferred' : 'no_change', summary: 'Reviewed; no new evidence.' }) }
 }
 assert.equal(seen.size, 12)
 assert.equal(w.t.research_begin({}).goals.length, 0)
 assert.ok(w.tools().research_begin({}).goals.some(g => g.slug === 'goal-0'))
})
test('paused, closed and deleted goals are excluded, and changed snapshots cannot write', () => {
 const w = world(4)
 updateState(w.home, s => { s.goals['goal-1'].status = 'paused'; s.goals['goal-2'].status = 'closed'; return s }, w.env)
 unlinkSync(join(w.home, 'goals/goal-3/GOAL.md'))
 const batch = w.t.research_begin({})
 assert.deepEqual(batch.goals.map(g => g.slug), ['goal-0'])
 writeFileSync(join(w.home, 'goals/goal-0/GOAL.md'), '# Changed owner scope\n')
 assert.throws(() => w.t.research_write(result(batch.batch, 'goal-0')), /changed|stale/)
})
test('unchanged evidence keeps the dated brief and notes writes are unique across retries', () => {
 const w = world(1); const batch = w.t.research_begin({})
 const args = result(batch.batch, 'goal-0', { note: 'A cited progress observation.' })
 const saved = w.t.research_write(args); const text = readFileSync(join(w.home, saved.brief), 'utf8')
 w.t.research_write(args)
 assert.equal(readFileSync(join(w.home, 'goals/goal-0/notes.md'), 'utf8').split('A cited progress observation.').length - 1, 1)
 assert.match(readFileSync(join(w.home, 'goals/goal-0/notes.md'), 'utf8'), /^# Owner notes\n\nKeep this line\./)
 const later = w.tools(() => new Date('2026-12-06T03:00:00')); const next = later.research_begin({})
 later.research_write({ batch: next.batch, slug: 'goal-0', status: 'no_change', summary: 'New unrelated mail did not change the research.' })
 assert.equal(readFileSync(join(w.home, saved.brief), 'utf8'), text)
 assert.match(text, /2026-12-05/)
 const third = w.tools(() => new Date('2026-12-07T03:00:00')); const again = third.research_begin({})
 third.research_write(result(again.batch, 'goal-0', { status: 'progress', brief: undefined, note: 'A cited progress observation.' }))
 assert.equal(readFileSync(join(w.home, 'goals/goal-0/notes.md'), 'utf8').split('A cited progress observation.').length - 1, 1)
})
test('owner edits and deleted notes/briefs are preserved with a separate proposed brief', () => {
 const w = world(1); const batch = w.t.research_begin({}); const saved = w.t.research_write(result(batch.batch, 'goal-0'))
 mkdirSync(join(w.home, 'goals/goal-0/files'), { recursive: true })
 writeFileSync(join(w.home, 'goals/goal-0/files/owner-deliverable.md'), '# Owner deliverable\n')
 const goalDoc = readFileSync(join(w.home, 'goals/goal-0/GOAL.md'), 'utf8')
 writeFileSync(join(w.home, saved.brief), 'Owner-edited brief.\n')
 unlinkSync(join(w.home, 'goals/goal-0/notes.md'))
 const later = w.tools(() => new Date('2026-12-06T03:00:00')); const next = later.research_begin({})
 const changed = later.research_write(result(next.batch, 'goal-0', { note: 'Do not recreate deleted notes.' }))
 assert.equal(readFileSync(join(w.home, saved.brief), 'utf8'), 'Owner-edited brief.\n')
 assert.ok(changed.warnings.length); assert.equal(existsSync(join(w.home, 'goals/goal-0/notes.md')), false)
 assert.ok(changed.proposed)
 assert.equal(readFileSync(join(w.home, 'goals/goal-0/GOAL.md'), 'utf8'), goalDoc)
 assert.equal(readFileSync(join(w.home, 'goals/goal-0/files/owner-deliverable.md'), 'utf8'), '# Owner deliverable\n')
})
test('research validates schema and citations without accepting action receipts as evidence', () => {
 const w = world(1); const batch = w.t.research_begin({})
 for (const extra of [{ summary: 'Bad\nsummary' }, { next_question: 'Bad\nquestion' }, { evidence: [{ citation: '[action:receipt]', text: 'Executed action.' }] }, { evidence: [] }]) assert.throws(() => w.t.research_write(result(batch.batch, 'goal-0', extra)))
 assert.equal(readState(w.home, w.env).goals['goal-0'].checkpointRevision, 7)
})

test('quiet project research runs once, and a valid unchanged local brief is reused without a model', async () => {
 const { runPrecheck } = await import('../lib/precheck.mjs'); const w = world(1)
 const path = join(w.home, 'goals/goal-0/GOAL.md'); writeFileSync(path, readFileSync(path, 'utf8').replace('kind: learning','kind: project'))
 updateState(w.home, s => ({ ...s, watermarks: { ...s.watermarks, study: now.getTime() } }), w.env)
 assert.equal((await runPrecheck({ ...w, orca: w.orca, job: 'study', now })).run, true)
 const batch = w.t.research_begin({}); const saved = w.t.research_write(result(batch.batch, 'goal-0'))
 const before = readFileSync(join(w.home, saved.brief), 'utf8')
 const later = new Date('2026-12-06T03:00:00')
 assert.equal((await runPrecheck({ ...w, orca: w.orca, job: 'study', now: later })).run, false)
 assert.equal(readState(w.home, w.env).research.records['goal-0'].day, '2026-12-06')
 assert.equal(readFileSync(join(w.home, saved.brief), 'utf8'), before)
 writeFileSync(join(w.home, 'goals/goal-0/notes.md'), '# Owner adds new relevant context.\n')
 assert.equal((await runPrecheck({ ...w, orca: w.orca, job: 'study', now: later })).run, true)
})
test('Study cannot report healthy success while active research goals remain unreviewed', async () => {
 const { runPrecheck } = await import('../lib/precheck.mjs'); const w = world(1)
 const path = join(w.home, 'goals/goal-0/GOAL.md'); writeFileSync(path, readFileSync(path, 'utf8').replace('kind: learning','kind: project'))
 await runPrecheck({ ...w, orca: w.orca, job: 'study', now })
 w.t.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Claimed everything reviewed.' })
 assert.equal(readState(w.home, w.env).health.study.status, 'unverified')
 assert.match(readState(w.home, w.env).health.study.reason, /1 still due/)
 const batch = w.t.research_begin({}); w.t.research_write(result(batch.batch, 'goal-0'))
 w.t.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'One goal reviewed.' })
 assert.equal(readState(w.home, w.env).health.study.metrics.researchRemaining, 0)
 assert.equal(readState(w.home, w.env).health.study.status, 'no_change')
 await runPrecheck({ ...w, orca: w.orca, job: 'study', now, force: true })
 w.t.study_write({ goals: [] })
 assert.doesNotThrow(() => w.t.run_report({ job: 'study', status: 'ok', summary: 'Manual learning update; research was already reviewed today.' }))
 assert.equal(readState(w.home, w.env).health.study.status, 'ok')
})
function scope(w, service, resource, account) {
 const path = join(w.home, 'goals/goal-0/GOAL.md'); const json = JSON.stringify([{ service, resource, ...(account ? { account } : {}) }])
 writeFileSync(path, readFileSync(path, 'utf8').replace('quiz: off', `quiz: off\nresearch_sources: ${JSON.stringify(json)}`))
}
test('disconnected sources are blocked, never interpreted as no change or newly connected', async () => {
 const w = world(1); scope(w, 'linear', 'workspace:FIX-1')
 const call = w.orca.call.bind(w.orca); const calls = []
 w.orca.call = async args => { calls.push(args); return args.join(' ') === 'bot connectors' ? { bot: w.bot, services: [] } : call(args) }
 const batch = w.t.research_begin({})
 const source = await w.t.research_source_read({ batch: batch.batch, slug: 'goal-0', source: 0 })
 assert.equal(source.status, 'unavailable')
 assert.throws(() => w.t.research_write(result(batch.batch, 'goal-0')), /source unavailable/)
 assert.equal(w.t.research_write({ batch: batch.batch, slug: 'goal-0', status: 'blocked', summary: 'Linear is not connected for this bot.' }).status, 'blocked')
 w.t.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Source checked but disconnected.' })
 assert.equal(readState(w.home, w.env).health.study.status, 'blocked')
 assert.ok(calls.every(args => !args.includes('connect') && !args.includes('--offer')))
})
test('new scoped authoritative evidence updates once and unrelated mail cannot rewrite the brief', async () => {
 const w = world(1); const account = 'fixture@example.com'; scope(w, 'gmail', 'gmail:thread:fixture', account)
 const calls = []; let body = 'An authoritative project update.'
 w.orca.call = async args => {
  calls.push(args)
  if (args.join(' ') === 'bot connectors') return { bot: w.bot, services: [{ source: 'google', signedIn: true, actsAs: 'owner' }] }
  return { account, messages: [{ ref: 'gmail:msg:one', at: '2026-12-05T02:00:00Z', body }] }
 }
 const batch = w.t.research_begin({}); const source = await w.t.research_source_read({ batch: batch.batch, slug: 'goal-0', source: 0 })
 const args = result(batch.batch, 'goal-0', { evidence: [{ citation: source.records[0].citation, text: body }] })
 const saved = w.t.research_write(args); w.t.research_write(args)
 const before = readFileSync(join(w.home, saved.brief), 'utf8')
 const later = w.tools(() => new Date('2026-12-06T03:00:00')); const next = later.research_begin({})
 await later.research_source_read({ batch: next.batch, slug: 'goal-0', source: 0 })
 later.research_write({ batch: next.batch, slug: 'goal-0', status: 'no_change', summary: 'Unrelated mail is outside this approved thread.' })
 assert.equal(readFileSync(join(w.home, saved.brief), 'utf8'), before)
 assert.ok(calls.every(args => args.join(' ') === 'bot connectors' || args.join(' ') === `gmail read gmail:thread:fixture --account ${account}`))
 body = 'A changed authoritative update.'
 const newest = w.tools(() => new Date('2026-12-07T03:00:00')); const final = newest.research_begin({}); const fresh = await newest.research_source_read({ batch: final.batch, slug: 'goal-0', source: 0 })
 const changed = result(final.batch, 'goal-0', { brief: '# Changed brief\n\nA new authoritative result.', evidence: [{ citation: fresh.records[0].citation, text: body }], valid_until: '2026-12-08' })
 newest.research_write(changed); newest.research_write(changed)
 assert.match(readFileSync(join(w.home, saved.brief), 'utf8'), /Changed brief/)
})
test('a crash after the research commit repairs once without replaying a deleted note', async () => {
 const { fsOps } = await import('../lib/platform.mjs'); const w = world(1)
 const goal = join(w.home, 'goals/goal-0/GOAL.md'); writeFileSync(goal, readFileSync(goal, 'utf8').replace('kind: learning','kind: project'))
 const batch = w.t.research_begin({})
 const args = result(batch.batch, 'goal-0', { note: 'One progress note.' }); const link = fsOps.link; let interrupted = false
 fsOps.link = (from, to) => { if (!interrupted && String(to).includes('/hidden_files/research/')) { interrupted = true; throw new Error('synthetic crash') } return link(from, to) }
 try { assert.throws(() => w.t.research_write(args), /synthetic crash/) } finally { fsOps.link = link }
 assert.equal(readState(w.home, w.env).research.records['goal-0'].pending, true)
 const { runPrecheck } = await import('../lib/precheck.mjs')
 assert.equal((await runPrecheck({ ...w, orca: w.orca, job: 'study', now })).run, true)
 w.t.research_write(args)
 const path = join(w.home, 'goals/goal-0/notes.md'); const note = readFileSync(path, 'utf8')
 assert.equal(note.split('One progress note.').length - 1, 1)
 writeFileSync(path, '# Owner deleted the generated line.\n')
 w.t.research_write(args)
 assert.equal(readFileSync(path, 'utf8'), '# Owner deleted the generated line.\n')
})

test('a large queue records explicit deferrals and a new session starts with unselected goals', () => {
 const w = world(25); const seen = new Set()
 for (let i = 0; i < 4; i++) {
  const b = w.t.research_begin({})
  for (const g of b.goals) { seen.add(g.slug); w.t.research_write({ batch: b.batch, slug: g.slug, status: 'no_change', summary: 'Reviewed current local goal.' }) }
 }
 assert.equal(seen.size, 20); assert.equal(w.t.research_begin({}).goals.length, 0)
 const report = w.t.run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Bounded review finished; later goals deferred.' })
 assert.equal(readState(w.home, w.env).health.study.status, 'unread_backlog')
 assert.equal(readState(w.home, w.env).health.study.metrics.researchRemaining, 5)
 assert.equal(readState(w.home, w.env).health.study.metrics.researchBudgetDeferred, 5)
 assert.equal((readFileSync(join(w.home, report.report), 'utf8').match(/: deferred:/g) || []).length, 5)
 assert.ok(w.tools().research_begin({}).goals.every(g => !seen.has(g.slug)))
})
test('earlier sessions and quiet reuse cannot spend this session research budget', async () => {
 const { reuseResearch } = await import('../lib/research.mjs')
 for (const reused of [false,true]) {
  const w=world(25)
  for(let round=0;round<4;round++) {
   const b=w.t.research_begin({})
   for(const g of b.goals)w.t.research_write({batch:b.batch,slug:g.slug,status:'no_change',summary:'Reviewed local evidence.'})
  }
  const time=reused ? new Date('2026-12-06T03:00:00') : now
  if(reused)await reuseResearch(w.home,w.env,time)
  const t=w.tools(()=>time)
  t.run_report({job:'study',status:'ok',no_change:true,summary:'Skipped the remaining due goals.'})
  const health=readState(w.home,w.env).health.study
  assert.equal(health.metrics.researchReviewed,20)
  assert.equal(health.metrics.researchRemaining,5)
  assert.equal(health.metrics.researchBudgetDeferred,0)
  assert.equal(health.status,'unverified')
 }
})
test('overlapping research writers and expired sessions cannot replace a later outcome', () => {
 const w = world(1); const first = w.t.research_begin({})
 assert.throws(() => w.tools().research_begin({}), /already running/)
 const later = w.tools(() => new Date(now.getTime() + 31 * 60000)); const second = later.research_begin({})
 assert.throws(() => w.t.research_write(result(first.batch, 'goal-0')), /stale research batch/)
 later.research_write(result(second.batch, 'goal-0'))
 assert.equal(readState(w.home, w.env).research.records['goal-0'].status, 'brief')
})
test('source-free manual refresh deduplicates an unchanged brief and can inspect new evidence again', () => {
 const w = world(1); const b = w.t.research_begin({}); const saved = w.t.research_write(result(b.batch, 'goal-0'))
 const text = readFileSync(join(w.home, saved.brief), 'utf8')
 const later = w.tools(() => new Date('2026-12-06T03:00:00')); const next = later.research_begin({ refresh: true })
 later.research_write(result(next.batch, 'goal-0'))
 assert.equal(readFileSync(join(w.home, saved.brief), 'utf8'), text)
})

test('research defaults on and its owner-bound switch fences old writes without changing jobs or learning', async () => {
 const { fakeSession, withApproval } = await import('./helpers.mjs'); const w = world(1); const first = w.t.research_begin({})
 assert.equal(first.goals.length, 1)
 const chat = fakeSession(w); const control = allTools({ ...w, env: chat.env, orca: w.orca, clock: () => now }).find(t => t.name === 'research_control').handler
 const before = structuredClone(readState(w.home, w.env).goals)
 const request = await control({ enabled: false, item: 7 }); assert.equal(request.needs_approval, true); assert.deepEqual(request.options, ['Approve','Not now'])
 await withApproval(() => control({ enabled: false, item: 7 }), w.orca, 7, '2026-12-05T03:01:00')
 assert.equal(w.t.research_begin({}).goals.length, 0)
 assert.throws(() => w.t.research_write(result(first.batch, 'goal-0')), /inactive|changed/)
 assert.deepEqual(readState(w.home, w.env).goals, before)
 assert.equal(w.orca.state.automations.length, 0)
 const background = fakeSession(w, { title: 'orca-goals: study run 1' })
 const denied = allTools({ ...w, env: background.env, orca: w.orca, clock: () => now }).find(t => t.name === 'research_control').handler
 await assert.rejects(denied({ enabled: true, item: 7 }), /background run/)
 await withApproval(() => control({ enabled: true, item: 7 }), w.orca, 7, '2026-12-05T03:02:00')
 assert.equal(w.t.research_begin({}).goals.length, 1)
})

test('notes deleted between the append claim and open are never recreated', async () => {
 const { fsOps } = await import('../lib/platform.mjs'); const w = world(1); const b = w.t.research_begin({})
 const args = result(b.batch, 'goal-0', { note: 'Keep only in the receipt if notes disappear.' }); const link = fsOps.link
 const path = join(w.home, 'goals/goal-0/notes.md'); let deleted = false
 fsOps.link = (from, to) => { const value = link(from, to); if (!deleted && String(to).endsWith('.note')) { deleted = true; unlinkSync(path) }; return value }
 try { assert.throws(() => w.t.research_write(args), /ENOENT/) } finally { fsOps.link = link }
 assert.equal(deleted, true); assert.equal(existsSync(path), false)
 const recovered = w.t.research_write(args)
 assert.equal(existsSync(path), false); assert.ok(recovered.warnings.some(w => /Notes were edited or deleted/.test(w)))
})

test('source account configuration cannot introduce a CLI flag or request connection', async () => {
 const w = world(1); scope(w, 'gmail', 'gmail:thread:fixture', '--offer')
 const b = w.t.research_begin({}); assert.match(b.goals[0].source_error, /research_sources/)
 await assert.rejects(w.t.research_source_read({ batch: b.batch, slug: 'goal-0', source: 0 }), /not selected/)
 assert.throws(() => w.t.research_write(result(b.batch, 'goal-0')), /source unavailable/)
 assert.ok(!w.orca.calls.some(args => args.includes('--offer')))
})

test('owner brief edits and deletion become a recoverable publication baseline', () => {
 for (const deleted of [false, true]) {
  const w = world(1); const first = w.t.research_begin({}); w.t.research_write(result(first.batch, 'goal-0'))
  const path = join(w.home, 'goals/goal-0/research.md')
  if (deleted) unlinkSync(path); else writeFileSync(path, '# Owner correction\n')
  const next = w.tools(() => new Date('2026-12-06T03:00:00')); const b = next.research_begin({})
  assert.ok(next.research_write(result(b.batch, 'goal-0')).proposed)
  assert.equal(deleted ? existsSync(path) : readFileSync(path, 'utf8'), deleted ? false : '# Owner correction\n')
  const last = w.tools(() => new Date('2026-12-07T03:00:00')); const c = last.research_begin({})
  const saved = last.research_write(result(c.batch, 'goal-0', { valid_until: '2026-12-08' }))
  assert.equal(saved.proposed, null); assert.deepEqual(saved.warnings, [])
  assert.match(readFileSync(path, 'utf8'), /A useful result/)
 }
})
test('an append committed before a crash recovers its notes hash without self-triggering', async () => {
 const { fsOps } = await import('../lib/platform.mjs'); const { recoverResearch, researchHash } = await import('../lib/research.mjs'); const w = world(1)
 const first = w.t.research_begin({}); const link = fsOps.link; let crashed = false
 fsOps.link = (from, to) => {
  if (!crashed && String(to).includes('/mind/state/') && readFileSync(join(w.home, 'goals/goal-0/notes.md'), 'utf8').includes('After append crash')) { crashed = true; throw new Error('append committed crash') }
  return link(from,to)
 }
 try { assert.throws(() => w.t.research_write(result(first.batch, 'goal-0', { note: 'After append crash' })), /append committed crash/) } finally { fsOps.link = link }
 recoverResearch(w.home, w.env)
 assert.equal(readState(w.home,w.env).research.records['goal-0'].notesHash, researchHash(readFileSync(join(w.home, 'goals/goal-0/notes.md'), 'utf8')))
 const { reuseResearch, researchDue } = await import('../lib/research.mjs')
 await reuseResearch(w.home,w.env,new Date('2026-12-06T03:00:00'))
 assert.equal(researchDue(w.home,w.env,new Date('2026-12-06T03:00:00')).length,0)
})
test('quiet no-change and blocked goals skip the model until local evidence changes', async () => {
 const { runPrecheck } = await import('../lib/precheck.mjs')
 for (const status of ['no_change','blocked']) {
  const w = world(1); const path = join(w.home,'goals/goal-0/GOAL.md'); writeFileSync(path,readFileSync(path,'utf8').replace('kind: learning','kind: project'))
  const b = w.t.research_begin({}); w.t.research_write({ batch:b.batch,slug:'goal-0',status,summary:'No actionable evidence.' })
  for (let day=6;day<=9;day++) {
   const skipped = await runPrecheck({...w,job:'study',now:new Date(`2026-12-0${day}T03:00:00`)})
   assert.equal(skipped.run,false)
   assert.equal(skipped.precheck.status, status === 'blocked' ? 'blocked' : 'quiet_skip')
  }
  writeFileSync(path,readFileSync(path,'utf8')+'\nNew owner evidence.\n')
  assert.equal((await runPrecheck({...w,job:'study',now:new Date('2026-12-10T03:00:00')})).run,true)
 }
})
test('unchanged connected evidence and disconnection quiet-skip, changed evidence retries', async () => {
 const { reuseResearch, researchDue } = await import('../lib/research.mjs'); const w = world(1); const goal = join(w.home,'goals/goal-0/GOAL.md'); writeFileSync(goal,readFileSync(goal,'utf8').replace('kind: learning','kind: project')); scope(w,'gmail','gmail:thread:fixture','fixture@example.com')
 let connected = true; let body = 'Stable scoped evidence'
 w.orca.call = async args => args.join(' ') === 'bot connectors' ? {bot:w.bot,services:connected ? [{source:'google',signedIn:true,actsAs:'owner'}] : []} : {account:'fixture@example.com',messages:[{ref:'gmail:msg:one',body}]}
 for (const status of ['no_change','blocked']) {
  connected = status === 'no_change'
  const tools = w.tools(); const b = tools.research_begin({refresh:true}); if (status !== 'blocked') await tools.research_source_read({batch:b.batch,slug:'goal-0',source:0})
  tools.research_write({batch:b.batch,slug:'goal-0',status,summary:'Scoped evidence checked.'})
  const day = new Date('2026-12-06T03:00:00'); await reuseResearch(w.home,w.env,day,{bot:w.bot,orca:w.orca})
  assert.equal(researchDue(w.home,w.env,day).length,0)
  const { runPrecheck } = await import('../lib/precheck.mjs')
  assert.equal((await runPrecheck({...w,job:'study',now:day})).run,false)
  if (connected) body += ' changed'; else connected = true
  await reuseResearch(w.home,w.env,new Date('2026-12-07T03:00:00'),{bot:w.bot,orca:w.orca})
  assert.equal(researchDue(w.home,w.env,new Date('2026-12-07T03:00:00')).length,1)
 }
})

test('source reads renew their batch lease and a live batch survives midnight', async () => {
 const w = world(1); scope(w,'gmail','gmail:thread:fixture','fixture@example.com')
 let time = new Date('2026-12-05T23:59:00'); const t = w.tools(() => time)
 w.orca.call = async args => args.join(' ') === 'bot connectors' ? {bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]} : {account:'fixture@example.com',messages:[]}
 const b = t.research_begin({}); const before = readState(w.home,w.env).research.batch.until
 time = new Date('2026-12-06T00:01:00'); assert.equal(t.research_begin({}).batch,b.batch); assert.throws(() => w.tools(() => time).research_begin({}), /already running/); await t.research_source_read({batch:b.batch,slug:'goal-0',source:0})
 assert.ok(readState(w.home,w.env).research.batch.until > before)
 t.research_write({batch:b.batch,slug:'goal-0',status:'no_change',summary:'Cross-midnight review.'})
 const { researchProgress } = await import('../lib/research.mjs')
 assert.equal(researchProgress(w.home,w.env,time).reviewed,1)
 assert.equal(researchProgress(w.home,w.env,time).expected,true)
})
test('generated research journal pruning stays bounded and preserves owner files', () => {
 const w = world(1)
 for (let i=0;i<40;i++) {
  const t=w.tools(() => new Date(now.getTime()+i*6*60000)); const b=t.research_begin({refresh:true})
  t.research_write({batch:b.batch,slug:'goal-0',status:'no_change',summary:`Review ${i}`})
 }
 w.tools(() => new Date(now.getTime()+41*6*60000)).research_begin({refresh:true})
 const files = readdirSync(join(w.home,'goals/goal-0/hidden_files/research'))
 assert.ok(files.filter(x=>x.endsWith('.json')).length<=32)
 const current=readState(w.home,w.env).research.records['goal-0'].id
 assert.ok(files.includes(`${current}.json`))
 assert.equal(readFileSync(join(w.home,'goals/goal-0/notes.md'),'utf8'),'# Owner notes\n\nKeep this line.\n')
})

test('a no-change review adopts the owner brief without replacing it or retrying forever', async () => {
 const { reuseResearch, researchDue } = await import('../lib/research.mjs'); const w=world(1)
 const b=w.t.research_begin({}); w.t.research_write(result(b.batch,'goal-0'))
 const path=join(w.home,'goals/goal-0/research.md'); writeFileSync(path,'# Owner research correction\n')
 const t=w.tools(()=>new Date('2026-12-06T03:00:00')); const next=t.research_begin({})
 t.research_write({batch:next.batch,slug:'goal-0',status:'no_change',summary:'Owner correction retained.',valid_until:'2026-12-08'})
 await reuseResearch(w.home,w.env,new Date('2026-12-07T03:00:00'))
 assert.equal(researchDue(w.home,w.env,new Date('2026-12-07T03:00:00')).length,0)
 assert.equal(readFileSync(path,'utf8'),'# Owner research correction\n')
})

test('unprobed blocked sources remain due beyond the quiet probe count and time budgets', async () => {
 const { reuseResearch, researchDue } = await import('../lib/research.mjs')
 for (const timed of [false,true]) {
  const w=world(timed ? 2 : 21)
  for (let i=0;i<(timed?2:21);i++) {
   const path=join(w.home,`goals/goal-${i}/GOAL.md`)
   writeFileSync(path,readFileSync(path,'utf8').replace('quiz: off', 'quiz: off\nresearch_sources: [{"service":"gmail","resource":"gmail:thread:fixture","account":"fixture@example.com"}]'))
  }
  for (let i=0;i<(timed?1:5);i++) {
   const t=w.tools(); const b=t.research_begin({})
   for (const g of b.goals) t.research_write({batch:b.batch,slug:g.slug,status:'blocked',summary:'Waiting for evidence.'})
  }
  let ticks=Date.now(); const realNow=Date.now; let reads=0
  w.orca.call=async args=> { reads++; if(timed) ticks+=16000; return args.join(' ')==='bot connectors' ? {bot:w.bot,services:[]} : {} }
  try {
   if(timed) Date.now=()=>ticks
   await reuseResearch(w.home,w.env,new Date('2026-12-06T03:00:00'),{bot:w.bot,orca:w.orca})
  } finally { Date.now=realNow }
  assert.ok(reads<=20)
  assert.ok(researchDue(w.home,w.env,new Date('2026-12-06T03:00:00')).length>0)
 }
})
test('owner research text is archived before an adopted brief is replaced', async () => {
 const w=world(1); const b=w.t.research_begin({}); w.t.research_write(result(b.batch,'goal-0'))
 const path=join(w.home,'goals/goal-0/research.md'); const owner='# Owner correction to retain\n'; writeFileSync(path,owner)
 const second=w.tools(()=>new Date('2026-12-06T03:00:00')); const c=second.research_begin({})
 second.research_write({batch:c.batch,slug:'goal-0',status:'no_change',summary:'Adopt owner correction.'})
 const third=w.tools(()=>new Date('2026-12-07T03:00:00')); const d=third.research_begin({})
 const args=result(d.batch,'goal-0',{brief:'# New research\n',valid_until:'2026-12-08'})
 const { fsOps }=await import('../lib/platform.mjs'); const link=fsOps.link
 fsOps.link=(from,to)=> { if(String(to).endsWith('.owner.md')) throw new Error('archive unavailable'); return link(from,to) }
 try { assert.throws(()=>third.research_write(args),/archive unavailable/) } finally { fsOps.link=link }
 assert.equal(readFileSync(path,'utf8'),owner)
 third.research_write(args)
 const dir=join(w.home,'goals/goal-0/hidden_files/research')
 assert.ok(readdirSync(dir).some(f=>f.endsWith('.owner.md') && readFileSync(join(dir,f),'utf8')===owner))
})
test('research-only activity does not satisfy learning writes and no-change renews an expired date', async () => {
 const { runPrecheck }=await import('../lib/precheck.mjs'); const { completionCheck }=await import('../lib/health.mjs'); const w=world(1)
 const b=w.t.research_begin({}); w.t.research_write(result(b.batch,'goal-0',{valid_until:'2026-12-05'}))
 const day=new Date('2026-12-06T03:00:00'); await runPrecheck({...w,job:'study',now:day,force:true})
 const t=w.tools(()=>day); const c=t.research_begin({})
 t.research_write({batch:c.batch,slug:'goal-0',status:'no_change',summary:'Reviewed unchanged evidence.'})
 assert.equal(readState(w.home,w.env).research.records['goal-0'].valid_until,'2026-12-06')
 assert.equal(completionCheck(w.home,'study',null,true,w.env),'no_change')
})
test('receipt pruning retains proposed briefs and missing-file hashes cannot equal text null', async () => {
 const { researchHash }=await import('../lib/research.mjs'); assert.notEqual(researchHash(null),researchHash('null'))
 const w=world(1); const b=w.t.research_begin({}); w.t.research_write(result(b.batch,'goal-0'))
 const dir=join(w.home,'goals/goal-0/hidden_files/research'); const id=readState(w.home,w.env).research.records['goal-0'].id
 const proposed=join(dir,`${id}.proposed.md`); writeFileSync(proposed,'# Retain this proposal\n')
 for(let i=1;i<36;i++) { const t=w.tools(()=>new Date(now.getTime()+i*6*60000)); const c=t.research_begin({refresh:true}); t.research_write({batch:c.batch,slug:'goal-0',status:'no_change',summary:`Review ${i}`}) }
 assert.equal(readFileSync(proposed,'utf8'),'# Retain this proposal\n')
})

// A chain longer than one precheck resumes without acknowledging its unread tail.
test('quiet probes resume across nights, detect tail changes and eventually complete', async () => {
 const { reuseResearch, normalizeResearchSource } = await import('../lib/research.mjs')
 const { createSourceReader } = await import('../lib/sources.mjs')
 for (const changed of [false, true]) {
  const w=world(1); scope(w,'gmail','gmail:thread:fixture','fixture@example.com')
  let tail='Stable tail'; const offsets=[]
  w.orca.call=async args=> {
   if(args.join(' ')==='bot connectors')return {bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]}
   const offset=(args.includes('--offset') ? Number(args[args.indexOf('--offset')+1]) : 0); offsets.push(offset)
   return {account:'fixture@example.com',messages:[{ref:`gmail:msg:record${offset}`,body:offset===164?tail:'Stable record'}],nextOffset:offset<164?offset+1:null}
  }
  const reader=createSourceReader({bot:w.bot,orca:w.orca,maxPages:10,authorize:()=>({service:'gmail',account:'fixture@example.com',resources:['gmail:thread:fixture']})})
  let chain=null
  do { chain=normalizeResearchSource(await reader.read({service:'gmail',resource:'gmail:thread:fixture',...(chain?{cursor:chain.nextCursor}:{})}),chain) }while(chain.nextCursor!==null)
  const b=w.t.research_begin({}); w.t.research_write({batch:b.batch,slug:'goal-0',status:'blocked',summary:'Previously checked synthetic evidence.'})
  updateState(w.home,s=>({...s,research:{...s.research,records:{...s.research.records,'goal-0':{...s.research.records['goal-0'],sourceFingerprints:{0:chain.fingerprint}}}}}),w.env)
  offsets.length=0
  await reuseResearch(w.home,w.env,new Date('2026-12-06T03:00:00'),{bot:w.bot,orca:w.orca})
  const state=readState(w.home,w.env)
  assert.equal(offsets.length,60,'twenty reads of three provider pages')
  assert.equal(state.research.probes['goal-0'].chains[0].nextCursor,60)
  assert.notEqual(state.research.records['goal-0'].day,'2026-12-06','unread tail is never complete')
  if(changed)tail='Changed tail'
  offsets.length=0
  await reuseResearch(w.home,w.env,new Date('2026-12-07T03:00:00'),{bot:w.bot,orca:w.orca})
  assert.equal(offsets[0],60,'restart recovery uses the durable cursor')
  assert.equal(readState(w.home,w.env).research.probes['goal-0'].chains[0].observations.length,100,'retained identities stay bounded')
  assert.notEqual(readState(w.home,w.env).research.records['goal-0'].day,'2026-12-07')
  offsets.length=0
  await reuseResearch(w.home,w.env,new Date('2026-12-08T03:00:00'),{bot:w.bot,orca:w.orca})
  assert.equal(offsets[0],120)
  assert.equal(readState(w.home,w.env).research.probes['goal-0'],undefined)
  assert.equal(readState(w.home,w.env).research.records['goal-0'].day==='2026-12-08',!changed)
 }
})
test('probe progress is cancelled on scope changes and provider revision changes invalidate a chain', async () => {
 const { reuseResearch, normalizeResearchSource }=await import('../lib/research.mjs')
 const w=world(1);scope(w,'gmail','gmail:thread:fixture','fixture@example.com')
 const b=w.t.research_begin({});w.t.research_write({batch:b.batch,slug:'goal-0',status:'blocked',summary:'Synthetic previous read.'})
 w.orca.call=async args=>args.join(' ')==='bot connectors'?{bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]}:{account:'fixture@example.com',messages:[{ref:'gmail:msg:one',body:'Observed.'}],nextOffset:(args.includes('--offset') ? Number(args[args.indexOf('--offset')+1]) : 0)+1}
 await reuseResearch(w.home,w.env,new Date('2026-12-06T03:00:00'),{bot:w.bot,orca:w.orca})
 assert.ok(readState(w.home,w.env).research.probes['goal-0'])
 const file=join(w.home,'goals/goal-0/GOAL.md');writeFileSync(file,readFileSync(file,'utf8')+'\nOwner changed the input.\n')
 await reuseResearch(w.home,w.env,new Date('2026-12-07T03:00:00'),{bot:w.bot,orca:w.orca})
 assert.deepEqual(readState(w.home,w.env).research.probes,{})
 const partial=normalizeResearchSource({status:'partial',records:[],nextCursor:3,providerRevision:'first'})
 const invalid=normalizeResearchSource({status:'complete',records:[],nextCursor:null,providerRevision:'second'},partial)
 assert.equal(invalid.status,'partial');assert.equal(invalid.changed,true);assert.equal(invalid.nextCursor,null)
})

test('disabling research cancels durable probes without another provider read',async()=>{
 const {reuseResearch}=await import('../lib/research.mjs');const w=world(1)
 updateState(w.home,s=>({...s,research:{schema:1,records:{},enabled:false,probes:{'goal-0':{binding:'old',chains:{0:{nextCursor:10}}}}}}),w.env)
 await reuseResearch(w.home,w.env,now,{bot:w.bot,orca:{call:async()=>{throw new Error('disabled probe read')}}})
 assert.deepEqual(readState(w.home,w.env).research.probes,{})
})

test('a nightly rate-limited probe expires from admission and exposes its source gap',async()=>{
 const {runPrecheck}=await import('../lib/precheck.mjs');const {jobHealth}=await import('../lib/health.mjs')
 const {researchProgress,RESEARCH_PROBE_MAX_AGE}=await import('../lib/research.mjs')
 const w=world(1);const file=join(w.home,'goals/goal-0/GOAL.md')
 writeFileSync(file,readFileSync(file,'utf8').replace('kind: learning','kind: project'))
 scope(w,'gmail','gmail:thread:fixture','fixture@example.com')
 const b=w.t.research_begin({});w.t.research_write({batch:b.batch,slug:'goal-0',status:'blocked',summary:'Source is not available yet.'})
 let reads=0
 w.orca.call=async args=>{
  if(args.join(' ')==='bot connectors')return {bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]}
  reads++;throw Object.assign(new Error('Synthetic provider limit'),{code:'rate_limited'})
 }
 const start=new Date('2026-12-06T03:00:00')
 for(let night=0;night<30;night++){
  const time=new Date(start.getTime()+night*86400000)
  assert.equal((await runPrecheck({...w,job:'study',now:time})).run,false)
  const probe=readState(w.home,w.env).research.probes['goal-0']
  assert.equal(probe.at,start.getTime(),'nightly visits cannot renew admission')
  assert.equal(probe.chains[0].nextCursor,0)
 }
 const before=reads;const expired=new Date(start.getTime()+RESEARCH_PROBE_MAX_AGE)
 const result=await runPrecheck({...w,job:'study',now:expired})
 assert.equal(result.run,true,'an expired cursor must stop suppressing scheduled research')
 assert.equal(reads,before,'expiry does not start another provider read')
 const state=readState(w.home,w.env)
 assert.equal(state.research.probes['goal-0'].expired,true)
 assert.notEqual(state.research.records['goal-0'].day,'2027-01-05','expiry is not coverage')
 assert.match(jobHealth(w.home,'study',null,w.env,expired.getTime()).reason,/probe expired.*coverage/)
 assert.equal(researchProgress(w.home,w.env,expired).blocked,1)
 assert.match(researchProgress(w.home,w.env,expired).outcomes[0].reason,/probe expired/)
})

for (const trigger of ['expired brief','owner-edited brief','publication warnings']) test(`required research refresh wins over a quiet probe: ${trigger}`,async()=>{
 const {runPrecheck}=await import('../lib/precheck.mjs')
 const {reuseResearch,researchDue}=await import('../lib/research.mjs')
 for(const existingProbe of [false,true]){
  const w=world(1);const file=join(w.home,'goals/goal-0/GOAL.md')
  writeFileSync(file,readFileSync(file,'utf8').replace('kind: learning','kind: project'))
  scope(w,'gmail','gmail:thread:fixture','fixture@example.com')
  let limited=false,reads=0
  w.orca.call=async args=>{
   if(args.join(' ')==='bot connectors')return {bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]}
   reads++
   if(limited)throw Object.assign(new Error('Synthetic provider limit'),{code:'rate_limited'})
   return {account:'fixture@example.com',messages:[{ref:'gmail:msg:one',body:'Stable evidence.'}]}
  }
  const b=w.t.research_begin({});await w.t.research_source_read({batch:b.batch,slug:'goal-0',source:0})
  w.t.research_write(result(b.batch,'goal-0'))
  limited=true
  if(existingProbe){
   await reuseResearch(w.home,w.env,new Date('2026-12-06T03:00:00'),{bot:w.bot,orca:w.orca})
   assert.equal(readState(w.home,w.env).research.probes['goal-0'].chains[0].nextCursor,0)
  }
  const brief=join(w.home,'goals/goal-0/research.md')
  if(trigger==='owner-edited brief')writeFileSync(brief,'# Owner revision to retain\n')
  if(trigger==='publication warnings')updateState(w.home,s=>({...s,research:{...s.research,records:{...s.research.records,'goal-0':{...s.research.records['goal-0'],result:{...s.research.records['goal-0'].result,warnings:['Synthetic publication conflict.']}}}}}),w.env)
  const ownerText=readFileSync(brief,'utf8'),before=reads
  const time=new Date(trigger==='expired brief'?'2026-12-08T03:00:00':'2026-12-07T03:00:00')
  assert.equal(researchDue(w.home,w.env,time).length,1)
  assert.equal((await runPrecheck({...w,job:'study',now:time})).run,true,'a required refresh must not wait for a quiet probe')
  assert.equal(reads,before,'a required refresh bypasses probe admission')
  assert.equal(readFileSync(brief,'utf8'),ownerText)
 }
})

async function expiredGapWorld(){
 const {researchGoals,researchHash}=await import('../lib/research.mjs')
 const w=world(1),time=new Date('2026-12-06T03:00:00'),file=join(w.home,'goals/goal-0/GOAL.md')
 writeFileSync(file,readFileSync(file,'utf8').replace('kind: learning','kind: project'))
 scope(w,'gmail','gmail:thread:fixture','fixture@example.com')
 const b=w.t.research_begin({});w.t.research_write({batch:b.batch,slug:'goal-0',status:'blocked',summary:'Awaiting source access.'})
 const goal=researchGoals(w.home,w.env)[0],record=readState(w.home,w.env).research.records['goal-0']
 const probe={expired:true,at:time.getTime()-31*86400000,inputHash:goal.inputHash,notesHash:goal.notesHash,chains:{},reason:'Connected research source probe expired; research remains due.',binding:researchHash([w.bot,goal.inputHash,goal.notesHash,goal.sources,record.id,record.sourceFingerprints])}
 updateState(w.home,s=>({...s,research:{...s.research,probes:{'goal-0':probe}}}),w.env)
 return {...w,time,probe}
}
test('fresh reviewed research immediately clears an expired bound gap and its blocked report',async()=>{
 const {researchProgress}=await import('../lib/research.mjs');const {jobHealth}=await import('../lib/health.mjs');const {runPrecheck}=await import('../lib/precheck.mjs')
 const w=await expiredGapWorld()
 assert.equal(researchProgress(w.home,w.env,w.time).blocked,1)
 assert.match(jobHealth(w.home,'study',null,w.env,w.time.getTime()).reason,/probe expired/)
 await runPrecheck({...w,job:'study',now:w.time,force:true})
 w.orca.call=async args=>args.join(' ')==='bot connectors'?{bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]}:{account:'fixture@example.com',messages:[{ref:'gmail:msg:one',body:'Fresh evidence.'}]}
 const t=w.tools(()=>w.time),batch=t.research_begin({})
 await t.research_source_read({batch:batch.batch,slug:'goal-0',source:0})
 t.research_write(result(batch.batch,'goal-0',{summary:'Fresh reviewed source evidence.'}))
 assert.equal(readState(w.home,w.env).research.probes['goal-0'],undefined)
 const progress=researchProgress(w.home,w.env,w.time)
 assert.equal(progress.reviewed,1);assert.equal(progress.remaining,0);assert.equal(progress.blocked,0)
 assert.equal(progress.outcomes[0].reason,'Fresh reviewed source evidence.')
 assert.doesNotMatch(jobHealth(w.home,'study',null,w.env,w.time.getTime())?.reason || '',/probe expired|research remains due/)
 assert.notEqual(t.run_report({job:'study',status:'ok',no_change:true,summary:'Reviewed current research.'}).status,'blocked')
 // A retained stale probe from an older install cannot override the new receipt.
 updateState(w.home,s=>({...s,research:{...s.research,probes:{'goal-0':w.probe}}}),w.env)
 assert.equal(researchProgress(w.home,w.env,w.time).blocked,0)
 assert.doesNotMatch(jobHealth(w.home,'study',null,w.env,w.time.getTime())?.reason || '',/probe expired|research remains due/)
})
test('removing a goal immediately removes its expired gap from research and job health',async()=>{
 const {researchProgress}=await import('../lib/research.mjs');const {jobHealth}=await import('../lib/health.mjs')
 const w=await expiredGapWorld()
 assert.equal(researchProgress(w.home,w.env,w.time).blocked,1)
 assert.match(jobHealth(w.home,'study',null,w.env,w.time.getTime()).reason,/probe expired/)
 unlinkSync(join(w.home,'goals/goal-0/GOAL.md'))
 const progress=researchProgress(w.home,w.env,w.time)
 assert.equal(progress.active,0);assert.equal(progress.blocked,0);assert.equal(progress.remaining,0)
 assert.doesNotMatch(jobHealth(w.home,'study',null,w.env,w.time.getTime())?.reason || '',/probe expired|research remains due/)
})

test('expired probe health stays visible when bot.json name differs from its launch binding', async () => {
 const {jobHealth}=await import('../lib/health.mjs');const w=await expiredGapWorld()
 updateState(w.home,s=>({...s,research:{...s.research,probes:{'goal-0':{...w.probe,bot:w.bot}}}}),w.env)
 writeFileSync(join(w.home,'bot.json'),JSON.stringify({id:'fixture',name:'Otherbot',agent:'claude'}))
 const health=jobHealth(w.home,'study',null,w.env,w.time.getTime())
 assert.equal(health.status,'history_gap');assert.match(health.reason,/Bot name differs/)
})

for(const changed of ['receipt','pending','deferred','fingerprints']) test(`expired probe cannot bind to a changed ${changed}`,async()=>{
 const {researchProbeGaps}=await import('../lib/research.mjs');const w=await expiredGapWorld()
 updateState(w.home,s=>{
  const r=s.research.records['goal-0']
  const delta=changed==='receipt'?{id:'new-receipt'}:changed==='pending'?{pending:true}:changed==='deferred'?{status:'deferred'}:{sourceFingerprints:{0:'new'}}
  return {...s,research:{...s.research,records:{...s.research.records,'goal-0':{...r,...delta}}}}
 },w.env)
 assert.deepEqual(researchProbeGaps(w.home,w.env),{})
})

test('quiet probe progress survives a live batch without refreshing its reviewed record',async()=>{
 const {reuseResearch}=await import('../lib/research.mjs');const w=await expiredGapWorld()
 updateState(w.home,s=>({...s,research:{...s.research,probes:{},batch:{selected:[{slug:'goal-0'}],done:{},until:w.time.getTime()+60000}}}),w.env)
 w.orca.call=async args=>args.join(' ')==='bot connectors'?{bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]}:{account:'fixture@example.com',messages:[{ref:'gmail:msg:one',body:'Synthetic.'}],nextOffset:(args.includes('--offset')?Number(args[args.indexOf('--offset')+1]):0)+1}
 const before=readState(w.home,w.env).research.records['goal-0']
 await reuseResearch(w.home,w.env,w.time,{bot:w.bot,orca:w.orca})
 const after=readState(w.home,w.env).research
 assert.equal(after.probes['goal-0'].chains[0].nextCursor,60)
 assert.deepEqual(after.records['goal-0'],before)
})

test('exhausting an earlier source budget preserves a later source continuation',async()=>{
 const {reuseResearch,researchGoals,researchHash}=await import('../lib/research.mjs');const w=await expiredGapWorld()
 const path=join(w.home,'goals/goal-0/GOAL.md')
 writeFileSync(path,readFileSync(path,'utf8').replace(/^research_sources:.*$/m,'research_sources: '+JSON.stringify(JSON.stringify([{service:'gmail',resource:'gmail:thread:fixture',account:'fixture@example.com'},{service:'gmail',resource:'gmail:thread:second',account:'fixture@example.com'}]))))
 const goal=researchGoals(w.home,w.env)[0]
 assert.equal(goal.sources.length,2)
 updateState(w.home,s=>{
  const record={...s.research.records['goal-0'],inputHash:goal.inputHash}
  const binding=researchHash([w.bot,goal.inputHash,goal.notesHash,goal.sources,record.id,record.sourceFingerprints])
  return {...s,research:{...s.research,records:{'goal-0':record},probes:{'goal-0':{binding,at:w.time.getTime(),inputHash:goal.inputHash,notesHash:goal.notesHash,chains:{1:{nextCursor:37,status:'partial'}}}}}}
 },w.env)
 w.orca.call=async args=>args.join(' ')==='bot connectors'?{bot:w.bot,services:[{source:'google',signedIn:true,actsAs:'owner'}]}:{account:'fixture@example.com',messages:[{ref:'gmail:msg:one',body:'Synthetic.'}],nextOffset:(args.includes('--offset')?Number(args[args.indexOf('--offset')+1]):0)+1}
 await reuseResearch(w.home,w.env,w.time,{bot:w.bot,orca:w.orca})
 assert.equal(readState(w.home,w.env).research.probes['goal-0'].chains[1].nextCursor,37)
})

test('a live batch cannot preserve a stale probe that suppresses required research',async()=>{
 const {runPrecheck}=await import('../lib/precheck.mjs');const w=await expiredGapWorld()
 updateState(w.home,s=>({...s,research:{...s.research,batch:{selected:[{slug:'goal-0'}],done:{},until:w.time.getTime()+60000},records:{...s.research.records,'goal-0':{...s.research.records['goal-0'],pending:true}},probes:{'goal-0':{...w.probe,expired:false,at:w.time.getTime(),chains:{0:{nextCursor:37}}}}}}),w.env)
 const result=await runPrecheck({...w,job:'study',now:w.time})
 assert.equal(result.run,true)
 assert.equal(readState(w.home,w.env).research.probes['goal-0'],undefined)
})
