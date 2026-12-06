#!/usr/bin/env node
// orca-goals MCP server for one bot: node mcp.mjs --bot <Name>
// The bot comes from the launch (orca bot tools add), never from the caller (KTD4).
import { CAPTURE_INSTRUCTIONS } from '../lib/capture-instructions.mjs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createServer } from '../lib/mcp-protocol.mjs'
import { botHome } from '../lib/paths.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { readText } from '../lib/files.mjs'

const { values } = parseArgs({ options: { bot: { type: 'string' } } })
if (!values.bot) {
  process.stderr.write('usage: mcp.mjs --bot <Name>\n')
  process.exit(2)
}
const home = botHome(values.bot)
if (!existsSync(join(home, 'bot.json')) || !existsSync(join(home, 'mind'))) {
  process.stderr.write(`orca-goals: ${values.bot} is not an enrolled bot home\n`)
  process.exit(2)
}
const version = (readText(join(home, 'mind', 'VERSION'), '0.0.0') || '0.0.0').trim()
createServer({ name: 'orca-goals', version, instructions: readText(join(home, 'mind/GOAL-CAPTURE.md'), CAPTURE_INSTRUCTIONS), tools: allTools({ bot: values.bot, home, env: process.env }) }).listen()
