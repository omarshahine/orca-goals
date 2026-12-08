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
import { enrollmentSettings, previewStep, savedSettingsPath } from '../lib/enroll-settings.mjs'
import { createOrca } from '../lib/orca.mjs'

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const { values } = parseArgs({
  options: {
    help: { type: 'boolean', short: 'h' },
    settings: { type: 'string' },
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
if (values.help) {
  console.log('usage: enroll.mjs --bot <Name> [--bot <Name>] [--apply] [--unenroll]\nReads saved plugin settings; an absent default-profile file warns and uses defaults. --settings <file> selects an exported settings object ({} for a host using only defaults).\nOverrides: --model, --effort, --agent-models, --node, --dream-time, --study-time. Preview shows the settings diff and all planned record values. Saved settings are never written.')
  process.exit(0)
}
if (!values.bot?.length) {
  process.stderr.write('usage: enroll.mjs --bot <Name> [--bot <Name>] [--apply]\n')
  process.exit(2)
}
const overrides = Object.fromEntries(Object.entries({ model: values.model, effort: values.effort, agentModels: values['agent-models'], nodePath: values.node, dreamTime: values['dream-time'], studyTime: values['study-time'] }).filter(([, v]) => v !== undefined))
let settings = {}
if (!values.unenroll) {
  try {
    const loaded = enrollmentSettings(values.settings ?? savedSettingsPath(), overrides, { allowMissing: values.settings === undefined })
    if (loaded.warning) console.error(`Warning: ${loaded.warning}`)
    settings = loaded.settings
    console.log(`Settings diff (saved → requested): ${JSON.stringify(loaded.diff)}`)
  } catch (error) { console.error(error.message); process.exit(1) }
}
const orca = createOrca(undefined, { local: true })
let failed = false
for (const bot of values.bot) {
  let p
  try {
    p = values.unenroll ? await planUnenroll({ bot, orca }) : await plan({ bot, orca, pluginRoot, settings })
    console.log(`# ${bot} (${p.home})${p.agent ? ` agent ${p.agent}, node ${p.nodePath}` : ''}`)
    for (const s of p.steps) console.log(previewStep(s))
    if (!p.steps.length) console.log('- nothing to change (converged)')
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
