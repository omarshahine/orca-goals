import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { migrateSettings } from '../scripts/migrate-settings.mjs'

test('identity migration previews without writing, preserves all settings and is resumable', () => {
  const w = fakeWorld()
  const source = join(w.root, 'plugins-data/local.orca-goals')
  const target = join(w.root, 'plugins-data/omarshahine.goals/settings.json')
  mkdirSync(source, { recursive: true })
  const settings = { bots: '', model: 'example-model', dreamTime: '07:45', effort: 'high', futureSetting: false }
  const original = JSON.stringify(settings)
  writeFileSync(join(source, 'settings.json'), original)
  assert.equal(migrateSettings(w.root).migrated, false)
  assert.equal(existsSync(target), false)
  assert.equal(migrateSettings(w.root, { apply: true }).migrated, true)
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), settings)
  assert.equal(readFileSync(join(source, 'settings.json'), 'utf8'), original)
  assert.equal(migrateSettings(w.root, { apply: true }).alreadyPresent, true)
  writeFileSync(target, '{}')
  assert.throws(() => migrateSettings(w.root, { apply: true }), /refusing to overwrite/)
  assert.equal(readFileSync(target, 'utf8'), '{}')
})
