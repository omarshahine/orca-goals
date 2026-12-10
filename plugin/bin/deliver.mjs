#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { boundBotHome } from '../lib/paths.mjs'
import { createOrca } from '../lib/orca.mjs'
import { deliverInbox } from '../lib/inbox.mjs'
try {
  const { values } = parseArgs({ options: { bot: { type: 'string' }, 'bot-id': { type: 'string' }, token: { type: 'string' } } })
  if (!values.bot) throw new Error('usage: deliver.mjs --bot <name> [--token <reservation>]')
  const result = await deliverInbox({ bot: values.bot, home: boundBotHome(values.bot, values['bot-id']), token: values.token, orca: createOrca() })
  process.stdout.write(JSON.stringify(result) + '\n')
} catch (err) { process.stderr.write(`orca-goals delivery: ${err.message}\n`); process.exitCode = 1 }
