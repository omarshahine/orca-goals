import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld } from './helpers.mjs'
import { migrateSettings } from '../scripts/migrate-settings.mjs'

test('missing legacy settings is a clear no-op in preview and apply modes', () => {
  const w = fakeWorld()
  for (const apply of [false, true]) {
    const result = migrateSettings(w.root, { apply })
    assert.equal(result.migrated, false)
    assert.equal(result.noLegacySettings, true)
    assert.match(result.message, /No legacy settings/)
  }
  assert.equal(existsSync(join(w.root, 'plugins-data/omarshahine.goals')), false)
})

test('migration compares nested settings independently of object key order', () => {
  const w = fakeWorld()
  const source = join(w.root, 'plugins-data/local.orca-goals')
  const target = join(w.root, 'plugins-data/omarshahine.goals')
  mkdirSync(source, { recursive: true })
  mkdirSync(target)
  writeFileSync(join(source, 'settings.json'), JSON.stringify({ bots: '', future: { a: 1, b: [{ c: 2, d: 3 }] } }))
  writeFileSync(join(target, 'settings.json'), JSON.stringify({ future: { b: [{ d: 3, c: 2 }], a: 1 }, bots: '' }))
  assert.equal(migrateSettings(w.root, { apply: true }).alreadyPresent, true)
  for (const value of [null, [], 1]) {
    writeFileSync(join(target, 'settings.json'), JSON.stringify(value))
    assert.throws(() => migrateSettings(w.root), /Git plugin settings must be a JSON object/)
  }
})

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

test('settings migration refuses linked settings and linked plugin directories',{skip:process.platform==='win32'},()=>{
 const w=fakeWorld(), data=join(w.root,'plugins-data'), source=join(data,'local.orca-goals'), target=join(data,'omarshahine.goals')
 mkdirSync(source,{recursive:true});writeFileSync(join(w.root,'outside.json'),'{}')
 symlinkSync(join(w.root,'outside.json'),join(source,'settings.json'))
 assert.throws(()=>migrateSettings(w.root),/linked|symlink/)
 const other=fakeWorld(), from=join(other.root,'plugins-data/local.orca-goals')
 mkdirSync(from,{recursive:true});writeFileSync(join(from,'settings.json'),'{}')
 symlinkSync(w.root,join(other.root,'plugins-data/omarshahine.goals'))
 assert.throws(()=>migrateSettings(other.root,{apply:true}),/linked|symlink/)
 assert.equal(existsSync(join(w.root,'settings.json')),false)
})
