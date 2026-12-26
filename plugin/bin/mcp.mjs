#!/usr/bin/env node
// orca-goals MCP server for one bot: node mcp.mjs --bot <Name>
// The bot comes from the launch (orca bot tools add), never from the caller (KTD4).
import { CAPTURE_INSTRUCTIONS } from '../lib/capture-instructions.mjs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createServer } from '../lib/mcp-protocol.mjs'
import { supersededBy } from '../lib/runtime-version.mjs'
import { boundBotHome } from '../lib/paths.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { readText } from '../lib/files.mjs'
import { knowledgeFlag } from '../lib/knowledge/host.mjs'
import { KNOWLEDGE_GUIDANCE } from '../lib/knowledge/index.mjs'

const { values } = parseArgs({ options: { bot: { type: 'string' }, 'bot-id': { type: 'string' } } })
if (!values.bot) {
  process.stderr.write('usage: mcp.mjs --bot <Name>\n')
  process.exit(2)
}
let home
try {
  home = boundBotHome(values.bot, values['bot-id'])
} catch (err) {
  process.stderr.write(`orca-goals: ${err.message}\n`)
  process.exit(2)
}
if (!existsSync(join(home, 'bot.json')) || !existsSync(join(home, 'mind'))) {
  process.stderr.write(`orca-goals: ${values.bot} is not an enrolled bot home\n`)
  process.exit(2)
}
const installedVersion = () => (readText(join(home, 'mind', 'VERSION'), '0.0.0') || '0.0.0').trim()
const version = installedVersion()
// Knowledge guidance is added only for a bot with the Knowledge flag on.
const instructions = readText(join(home, 'mind/GOAL-CAPTURE.md'), CAPTURE_INSTRUCTIONS) + (knowledgeFlag(home) ? `\n\n${KNOWLEDGE_GUIDANCE}\n` : '')
createServer({ name: 'orca-goals', version, instructions, tools: allTools({ bot: values.bot, home, env: process.env }), refuse: () => supersededBy(version, installedVersion()) }).listen()
