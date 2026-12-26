#!/usr/bin/env node
// orca-goals precheck: node precheck.mjs --bot <Name> --job <job>
// Exit 0 runs the job. Any other exit, error or timeout skips it.
//
// One-time backfill, run by hand (no time budget, outside Orca's 60 s limit):
//   node precheck.mjs --bot <Name> --job dream --backfill [--since 30d]
// It reads every human chat active in the window (automation run chats left
// out), prints progress on stderr, writes the digest the next run uses, and
// prints a JSON summary on stdout. --since takes 30d, 48h or an ISO date.
import { parseArgs } from 'node:util'
import { createOrca, execRunner } from '../lib/orca.mjs'
import { boundBotHome } from '../lib/paths.mjs'
import { log, parseSince, runPrecheck } from '../lib/precheck.mjs'
import { recordPrecheck } from '../lib/health.mjs'

let home = null
let watchdog = null
let job = null
let goal = null
try {
  const { values } = parseArgs({ options: { bot: { type: 'string' }, 'bot-id': { type: 'string' }, job: { type: 'string' }, goal: { type: 'string' }, backfill: { type: 'boolean' }, since: { type: 'string' } } })
  if (!values.bot || !values.job) throw new Error('usage: precheck.mjs --bot <Name> --job <job> [--backfill [--since 30d]]')
  if (values.since && !values.backfill) throw new Error('--since goes with --backfill')
  home = boundBotHome(values.bot, values['bot-id'])
  job = values.job
  goal = values.goal
  if (!values.backfill) {
    // Orca stops a precheck at 60 s. The chat reads stop at their own budget
    // (40 s); this is the last guard, so a hung Orca call still ends in a
    // logged skip rather than Orca's timeout.
    watchdog = setTimeout(() => {
      log(home, 'error: precheck ran past 55 s, skipped')
      const precheck = recordPrecheck(home, job, goal, { started: Date.now() - 55000, status: 'timeout', reason: 'precheck exceeded 55 seconds' })
      process.stdout.write(JSON.stringify({ run: false, reason: 'timeout', precheck }) + '\n')
      process.exit(1)
    }, 55000)
    watchdog.unref()
  }
  const orca = createOrca(execRunner(undefined, 20000))
  const backfill = values.backfill ? { sinceMs: parseSince(values.since || '30d') } : null
  const onProgress = backfill
    ? (done, total) => {
        if (done === total || done % 10 === 0) process.stderr.write(`read ${done}/${total} chats\n`)
      }
    : null
  const r = await runPrecheck({ bot: values.bot, job: values.job, goal: values.goal ?? null, home, orca, backfill, onProgress })
  log(home, `${values.job}${values.goal ? ` ${values.goal}` : ''}${backfill ? ' backfill' : ''} ${r.run ? 'run' : 'skip'}: ${r.reason}`)
  if (!backfill) process.stdout.write(JSON.stringify({ run: r.run, reason: r.reason, ...(r.notes ? { notes: r.notes } : {}), precheck: r.precheck }) + '\n')
  if (backfill) {
    process.stdout.write(JSON.stringify({ run: r.run, reason: r.reason, since: new Date(backfill.sinceMs).toISOString(), digest: r.digest ? r.digest.path : null, chats: r.sessions, pending: r.pending ?? null }, null, 2) + '\n')
  }
  process.exit(r.run ? 0 : 1)
} catch (err) {
  if (err.precheck) process.stdout.write(JSON.stringify({ run: false, reason: err.message, precheck: err.precheck }) + '\n')
  if (home) log(home, `error: ${err && err.message}`)
  if (process.argv.includes('--backfill')) process.stderr.write(`orca-goals backfill: ${err && err.message}\n`)
  else process.stderr.write(`orca-goals precheck: ${err && err.message}\n`)
  process.exit(1)
}
