#!/usr/bin/env node
// Enroll or reconcile bots from the shell, the same way the plugin worker does.
//   node plugin/scripts/enroll.mjs --bot AlphaBot [--bot BetaBot] [--apply]
//   node plugin/scripts/enroll.mjs --bot AlphaBot --unenroll [--apply]
// --node <path> pins the node for prechecks and the MCP server; --agent-models
// "copilot=gpt-6.1-sol:high" sets the model for bots on another agent.
// Without --apply it prints the plan and the outside commands and changes nothing.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { apply, applyUnenroll, outsideCommands, plan, planUnenroll } from '../lib/enroll.mjs'
import { createOrca } from '../lib/orca.mjs'

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const { values } = parseArgs({
  options: {
    bot: { type: 'string', multiple: true },
    apply: { type: 'boolean', default: false },
    unenroll: { type: 'boolean', default: false },
    model: { type: 'string' },
    effort: { type: 'string' },
    'agent-models': { type: 'string' },
    node: { type: 'string' },
    'dream-time': { type: 'string' },
    'study-time': { type: 'string' },
  },
})
if (!values.bot?.length) {
  process.stderr.write('usage: enroll.mjs --bot <Name> [--bot <Name>] [--apply]\n')
  process.exit(2)
}
const settings = Object.fromEntries(Object.entries({ model: values.model, effort: values.effort, agentModels: values['agent-models'], nodePath: values.node, dreamTime: values['dream-time'], studyTime: values['study-time'] }).filter(([, v]) => v))
const orca = createOrca()
let failed = false
for (const bot of values.bot) {
  let p
  try {
    p = values.unenroll ? await planUnenroll({ bot, orca }) : await plan({ bot, orca, pluginRoot, settings })
    console.log(`# ${bot} (${p.home})${p.agent ? ` agent ${p.agent}, node ${p.nodePath}` : ''}`)
    for (const s of p.steps) console.log(`- ${s.kind}${s.rel ? ` ${s.rel}` : ''}${s.note ? `: ${s.note}` : ''}`)
    if (values.apply) console.log(`\napplied: ${(values.unenroll ? await applyUnenroll(p, { orca }) : await apply(p, { orca, pluginRoot })).join(', ')}`)
  } catch (err) {
    failed = true
    console.error(`${bot}: ${err.message}`)
  } finally {
    const cmds = p ? outsideCommands(p) : []
    if (cmds.length) console.log('\nOutside commands:\n' + cmds.map((c) => `  ${c}`).join('\n'))
    console.log('')
  }
}
process.exit(failed ? 1 : 0)
