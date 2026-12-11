import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { mirrorChanges, writeMirrors } from '../lib/mirror.mjs'
import { BOT_ID, fakeWorld } from './helpers.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/automations.json', import.meta.url), 'utf8'))

test('a bot with three automations gets three mirrors; other bots are skipped', () => {
  const { home } = fakeWorld()
  const r = writeMirrors(home, BOT_ID, fixture)
  assert.equal(r.written.length, 3)
  const files = readdirSync(join(home, 'cron.d')).sort()
  assert.deepEqual(files, ['aaaaaaaa-0000-4000-8000-000000000001.yaml', 'aaaaaaaa-0000-4000-8000-000000000002.yaml', 'aaaaaaaa-0000-4000-8000-000000000003.yaml'])
  const doc = readFileSync(join(home, 'cron.d', files[0]), 'utf8')
  assert.match(doc, /^# Read-only mirror/)
  assert.match(doc, /rrule: "FREQ=DAILY;BYHOUR=4;BYMINUTE=0"/)
  assert.match(doc, /results_to: "none"/)
  assert.match(readFileSync(join(home, 'cron.d', files[2]), 'utf8'), /once_by: "2027-01-15T08:00:00.000Z"/)
})

test('a deleted automation loses its mirror (R23)', () => {
  const { home } = fakeWorld()
  writeMirrors(home, BOT_ID, fixture)
  writeMirrors(home, BOT_ID, fixture.filter((a) => !a.id.endsWith('2')))
  assert.equal(existsSync(join(home, 'cron.d/aaaaaaaa-0000-4000-8000-000000000002.yaml')), false)
  assert.equal(readdirSync(join(home, 'cron.d')).length, 2)
})

test('non-yaml files in cron.d are left alone', () => {
  const { home } = fakeWorld()
  mkdirSync(join(home, 'cron.d'), { recursive: true })
  writeFileSync(join(home, 'cron.d/README.md'), 'x')
  writeMirrors(home, BOT_ID, [])
  assert.ok(existsSync(join(home, 'cron.d/README.md')))
})

test('a goal-linked automation is mirrored under its goal too', () => {
  const { home } = fakeWorld()
  writeMirrors(home, BOT_ID, fixture, { goalItems: { 7: 'learn-swift' } })
  assert.ok(existsSync(join(home, 'goals/learn-swift/crons/aaaaaaaa-0000-4000-8000-000000000003.yaml')))
})

test('check-in mirrors survive Orca omitting item-side link metadata', () => {
  const { home } = fakeWorld()
  const automation = { id: 'checkin', name: 'orca-goals: goal-checkin example', bot: { botId: BOT_ID } }
  const options = { goalItems: { 7: 'example' } }
  const rel = 'goals/example/crons/checkin.yaml'
  assert.ok(mirrorChanges(home, BOT_ID, [automation], options).write.includes(rel))
  writeMirrors(home, BOT_ID, [automation], options)
  assert.ok(existsSync(join(home, rel)))
  assert.deepEqual(mirrorChanges(home, BOT_ID, [automation], options), { write: [], remove: [] })
  assert.equal(mirrorChanges(home, BOT_ID, [automation]).write.includes(rel), false)
})
