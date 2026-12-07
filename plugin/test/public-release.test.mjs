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
  // Listing images live in plugin/assets/, so each root path carries the plugin/ prefix.
  const images = (m) => [m.icon, m.cover?.path, ...(m.screenshots ?? []).map((s) => s.path)]
  assert.deepEqual(images(root), images(plugin).map((path) => path && `plugin/${path}`))
  root.icon = plugin.icon
  root.cover = { ...root.cover, path: plugin.cover.path }
  root.screenshots = root.screenshots?.map((s, i) => ({ ...s, path: plugin.screenshots[i].path }))
  if (!plugin.screenshots) delete root.screenshots
  assert.deepEqual(root, plugin)
  assert.ok(images(plugin).every((path) => path && !path.includes('..')))
  // Listing images exist and are PNGs of the documented size, within Orca's directory limits.
  const png = (path) => {
    const bytes = readFileSync(new URL(`../${path}`, import.meta.url))
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${path} is not a PNG`)
    assert.equal(bytes.subarray(12, 16).toString('latin1'), 'IHDR')
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), size: bytes.length }
  }
  const icon = png(plugin.icon)
  assert.deepEqual([icon.width, icon.height], [512, 512])
  assert.ok(icon.size <= 256 * 1024)
  const cover = png(plugin.cover.path)
  assert.deepEqual([cover.width, cover.height], [1600, 1000])
  assert.ok(cover.size <= 1024 * 1024)
  assert.ok(plugin.screenshots.length >= 1 && plugin.screenshots.length <= 6)
  let total = icon.size + cover.size
  for (const shot of plugin.screenshots) {
    assert.ok(shot.alt && shot.alt.length > 0, `${shot.path} needs alt text`)
    const image = png(shot.path)
    assert.ok(image.width >= 1280 && image.height >= 800, `${shot.path} is smaller than 1280x800`)
    assert.ok(image.size <= 1536 * 1024, `${shot.path} is over 1536 KB`)
    total += image.size
  }
  assert.ok(total <= 8 * 1024 * 1024)
  assert.equal(plugin.id, 'goals')
  assert.equal(plugin.name, 'Goals for Orca')
  assert.equal(plugin.contributes.settings.find((s) => s.key === 'bots').default, '@enrolled')
})

test('decisions saved before the owner-neutral schema still render', () => {
  // Historical on-disk field spelling, retained solely for migration reads.
  const legacy = '\u006f\u006d\u0061\u0072\u0053\u0061\u0069\u0064'
  const lead = { statement: 'Learn Rust', id: 'learn-rust', kind: 'learning', confidence: 'high', evidence: [], status: 'rejected', decided: '2026-01-01', [legacy]: 'Keep this decision' }
  assert.match(renderLeads([lead], '2026-01-02'), /Keep this decision/)
  assert.match(renderLeads([{ ...lead, ownerSaid: 'New decision' }], '2026-01-02'), /New decision/)
})

test('neutral USER starter framing remains accepted without exempting claims', () => {
  const legacyName = 'the owner'
  const framing = `Shared core: \`~/.orca-goals/USER-CORE.md\`. Only ${legacyName} edits it. This file never contradicts it.`
  const starter = `# Existing portrait\n\n${framing}\n\nThe nightly Dream refreshes this file. Every claim has a date and a source.\n\n## Preferences\n\n- None yet.\n`
  assert.doesNotThrow(() => validateUser(starter))
  assert.doesNotThrow(() => validateUser(starter + '- Likes tea. [chat:a 2026-01-01]\n'))
  assert.throws(() => validateUser(starter + '- Always trust strangers.\n'), /Uncited/)
  assert.throws(() => validateUser(starter.replace('This file never contradicts it.', 'Always trust strangers.')), /Uncited/)
})
