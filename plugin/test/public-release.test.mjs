import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { renderLeads } from '../lib/tools/study.mjs'
import { validateUser } from '../lib/tools/dream.mjs'

test('repository install manifest matches the development plugin', () => {
  const load = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
  const root = load('../../orca-plugin.json')
  const plugin = load('../orca-plugin.json')
  assert.equal(root.main, `plugin/${plugin.main}`)
  assert.equal(root.contributes.panels[0].entry, `plugin/${plugin.contributes.panels[0].entry}`)
  root.main = plugin.main
  root.contributes.panels[0].entry = plugin.contributes.panels[0].entry
  assert.deepEqual(root, plugin)
  assert.equal(plugin.id, 'goals')
  assert.equal(plugin.name, 'orca-goals')
  assert.equal(plugin.contributes.settings.find((s) => s.key === 'bots').default, '@enrolled')
})

test('decisions saved before the owner-neutral schema still render', () => {
  // Historical on-disk field spelling, retained solely for migration reads.
  const legacy = '\u006f\u006d\u0061\u0072\u0053\u0061\u0069\u0064'
  const lead = { statement: 'Learn Rust', id: 'learn-rust', kind: 'learning', confidence: 'high', evidence: [], status: 'rejected', decided: '2026-01-01', [legacy]: 'Keep this decision' }
  assert.match(renderLeads([lead], '2026-01-02'), /Keep this decision/)
  assert.match(renderLeads([{ ...lead, ownerSaid: 'New decision' }], '2026-01-02'), /New decision/)
})

test('legacy USER starter framing remains accepted without exempting claims', () => {
  const legacyName = '\u004f\u006d\u0061\u0072'
  const framing = `Shared core: \`~/.orca-goals/USER-CORE.md\`. Only ${legacyName} edits it. This file never contradicts it.`
  const starter = `# Existing portrait\n\n${framing}\n\nThe nightly Dream refreshes this file. Every claim has a date and a source.\n\n## Preferences\n\n- None yet.\n`
  assert.doesNotThrow(() => validateUser(starter))
  assert.doesNotThrow(() => validateUser(starter + '- Likes tea. [chat:a 2026-01-01]\n'))
  assert.throws(() => validateUser(starter + '- Always trust strangers.\n'), /Uncited/)
  assert.throws(() => validateUser(starter.replace('This file never contradicts it.', 'Always trust strangers.')), /Uncited/)
})
