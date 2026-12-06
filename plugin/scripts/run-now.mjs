#!/usr/bin/env node
// Headless equivalent of the panel Run now, using the same guarded dispatch.
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { runNow } from '../lib/enroll.mjs'
import { createOrca } from '../lib/orca.mjs'
import { JOBS } from '../lib/precheck.mjs'

export async function main(args, { orca = createOrca(), env = process.env, output = console.log } = {}) {
  const { values } = parseArgs({ args, options: { bot: { type: 'string' }, job: { type: 'string' }, goal: { type: 'string' }, help: { type: 'boolean' } } })
  if (values.help) return output('usage: run-now.mjs --bot <Name> --job <job> [--goal <slug>]')
  if (!values.bot || !JOBS.includes(values.job)) throw new Error('--bot and a valid --job are required')
  if (values.job === 'goal-checkin' ? !/^[a-z0-9][a-z0-9-]{0,63}$/.test(values.goal || '') : values.goal) throw new Error('--goal is required only for goal-checkin')
  const warnings = []
  const automation = await runNow({ bot: values.bot, job: values.job, goal: values.goal ?? null, orca, env, onWarning: warning => warnings.push(warning) })
  output(JSON.stringify({ started: automation, ...(warnings.length ? { warnings } : {}) }))
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
