import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs, { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { fakeWorld, fakeOrca } from './helpers.mjs'
import { updateState, readState } from '../lib/state.mjs'
import { jobHealth } from '../lib/health.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { archiveSources, prepareCoverage } from '../lib/coverage.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { markedUpkeepReport } from '../lib/reports.mjs'
import { writeInHome } from '../lib/files.mjs'
const now = new Date('2026-12-06T10:00:00Z')
const tools = w => Object.fromEntries(allTools({ ...w, clock: () => now }).map(t => [t.name, t.handler]))
const cases = [
 ['memory-upkeep', { memoryBank: { capacityWarning: true } }, 'blocked', /memory budget/],
 ['memory-upkeep', { memoryPublicationError: 'Publication failed' }, 'source_failure', /Publication failed/],
 ['memory-upkeep', { memoryConflicts: ['world.md'] }, 'source_failure', /local edits/],
 ['dream', { reflection: { user: { capacityWarning: true } } }, 'blocked', /reflection claim budget/],
 ['dream', {}, 'source_failure', /could not be read/, { skipped: 2 }],
 ['study', { studyPublicationError: 'Owner projection needs review' }, 'blocked', /projection needs review/],
 ['relationships', { relationshipPublicationError: 'Profile publication failed' }, 'source_failure', /Profile publication failed/],
]
for (const [job, extra, status, reason, metrics = {}] of cases) test(`stored backlog retains ${job} warning ${reason}`, () => {
 const w = fakeWorld()
 updateState(w.home, s => ({ ...s, ...extra, health: { [job]: { status: 'unread_backlog', reason: 'Input remains', started: now.getTime(), metrics: { unreadBacklog: true, ...metrics } } } }), w.env)
 const result = jobHealth(w.home, job, null, w.env, now.getTime())
 assert.equal(result.status, status); assert.match(result.reason, reason)
 assert.equal(result.unreadBacklog, true); assert.match(result.reason, /backlog remains/)
})
test('history gaps remain visible alongside stored backlog rather than replacing it', () => {
 const w = fakeWorld()
 updateState(w.home, s => ({ ...s, coverage: { retention: { at: now.getTime(), jobs: ['dream'], evictedMessages: 1 } }, health: { dream: { status: 'unread_backlog', reason: 'Input remains', metrics: { unreadBacklog: true } } } }), w.env)
 const result = jobHealth(w.home, 'dream', null, w.env, now.getTime())
 assert.equal(result.status, 'unread_backlog'); assert.match(result.reason, /history.*incomplete/)
})
test('a due-blocked Study completion keeps blocked primary health while unread coverage remains', () => {
 const w = fakeWorld()
 archiveSources(w.home, [{ id: 'input', lastActivityAt: now.getTime(), messages: [{ role: 'user', text: 'Practice a new topic.' }] }], w.env)
 prepareCoverage(w.home, 'study', { sinceMs: 0, env: w.env })
 updateState(w.home, s => ({ ...s, pendingJobInputs: { study: 'fixture' } }), w.env)
 // Legacy active learning with no topics is due; its completed review is blocked.
 writeInHome(w.home, 'goals/fixture/STATUS.md', 'Generated status', w.env)
 fs.writeFileSync(join(w.home, 'goals/fixture/GOAL.md'), '---\ntitle: Fixture learning\nkind: learning\n---\nRead evidence.\n')
 const result = tools(w).run_report({ job: 'study', status: 'ok', no_change: true, summary: 'Nothing actionable for the due review.' })
 assert.equal(readState(w.home, w.env).health.study.status, 'blocked')
 assert.equal(result.status, 'blocked')
 const visible = jobHealth(w.home, 'study', null, w.env, now.getTime())
 assert.equal(visible.status, 'blocked'); assert.equal(visible.unreadBacklog, true)
 assert.match(readFileSync(join(w.home, result.report), 'utf8'), /status: blocked[\s\S]*Unread digest input remains/)
})
test('a report delete failure cannot undo a committed report or block another job; health clears after repair', async () => {
 const w = fakeWorld(), orca = fakeOrca(), t = tools(w)
 const path = 'mind/reports/2000-01-01-memory-upkeep.md'
 writeInHome(w.home, path, markedUpkeepReport('Old generated report'), w.env)
 const remove = fs.rmSync
 fs.rmSync = (target, ...args) => {
  if (String(target).endsWith('2000-01-01-memory-upkeep.md')) throw Object.assign(new Error('Synthetic cleanup denied'), { code: 'EACCES' })
  return remove(target, ...args)
 }
 syncBuiltinESMExports()
 try {
  const result = t.run_report({ job: 'memory-upkeep', status: 'ok', no_change: true, summary: 'Committed no-change result.' })
  assert.match(result.health_note, /retention deferred.*cleanup denied/i)
  assert.equal(readState(w.home, w.env).health['memory-upkeep'].finished, now.getTime())
  assert.equal((await runPrecheck({ ...w, orca, job: 'dream', now })).run, false)
  assert.match(jobHealth(w.home, 'dream', null, w.env, now.getTime()).reason, /retention deferred.*cleanup denied/i)
 } finally { fs.rmSync = remove; syncBuiltinESMExports() }
 await runPrecheck({ ...w, orca, job: 'dream', now })
 assert.equal(readState(w.home, w.env).reportRetentionWarning, null)
 assert.doesNotMatch(jobHealth(w.home, 'dream', null, w.env, now.getTime()).reason, /retention deferred/i)
})

test('unrun jobs show an incomplete source warning without claiming a failed run',()=>{
 const w=fakeWorld()
 updateState(w.home,s=>({...s,sourceSignals:{enabled:true,revision:1,scopes:[{service:'docs',resource:'fixture'}],progress:{}}}),w.env)
 assert.equal(jobHealth(w.home,'memory-upkeep',null,w.env,now.getTime()).status,'history_gap')
})
test('in-progress collection does not present its pending digest as an unread backlog',()=>{
 const w=fakeWorld()
 archiveSources(w.home,[{id:'fixture-chat',messages:[{role:'user',at:now.getTime(),text:'A local request.'}]}],w.env,'dream',{now:now.getTime()})
 prepareCoverage(w.home,'dream',{env:w.env,now:now.getTime()})
 updateState(w.home,s=>({...s,health:{dream:{id:'fixture',status:'awaiting_report',started:now.getTime(),reason:'Working'}}}),w.env)
 const health=jobHealth(w.home,'dream',null,w.env,now.getTime())
 assert.equal(health.status,'awaiting_report');assert.doesNotMatch(health.reason,/backlog/i)
})
