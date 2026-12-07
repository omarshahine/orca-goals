// The USER.md projection under its character budget: a claim the update
// just added must survive, older and lower-value lines are trimmed first,
// and a new claim that still cannot fit is reported, never dropped silently.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeWorld, fakeOrca } from './helpers.mjs'
import { allTools } from '../lib/tools/index.mjs'

function setup() {
  const w = fakeWorld(); mkdirSync(join(w.home, 'mind'), { recursive: true }); writeFileSync(join(w.home, 'mind/VERSION'), '1.2.2')
  const t = Object.fromEntries(allTools({ ...w, orca: fakeOrca(), clock: () => new Date('2026-12-06T12:00:00Z') }).map(x => [x.name, x.handler]))
  return { w, t, user: () => readFileSync(join(w.home, 'USER.md'), 'utf8') }
}
const padding = 'Fixture preference detail that takes room in the projection. '.repeat(2)
const claim = (id, date, extra = {}) => ({ id, text: `Fixture claim ${id}. ${padding}`, date, source: `[chat:fixture ${date}]`, speaker: 'owner', kind: 'preference', ...extra })

test('a newly added claim survives a full USER.md and an older line is trimmed instead', () => {
  const { t, user } = setup()
  // Older claims with ids that sort before the new one fill the budget.
  const older = ['a-one', 'b-two', 'c-three', 'd-four', 'e-five', 'f-six'].map((id, i) => claim(id, `2026-11-2${i}`))
  t.reflection_update({ target: 'user', claims: older, max_chars: 1000 })
  const before = user()
  assert.ok(older.some(c => !before.includes(`Fixture claim ${c.id}.`)), 'the fixture must overflow the budget')
  const result = t.reflection_update({ target: 'user', claims: [claim('z-new', '2026-12-06')] })
  assert.match(user(), /Fixture claim z-new\./)
  assert.ok(user().length <= 1000)
  assert.equal(result.omittedFresh, undefined)
  // The oldest kept line made room, not the newest.
  assert.doesNotMatch(user(), /Fixture claim a-one\./)
})

test('provisional readings are trimmed before preferences of the same day', () => {
  const { t, user } = setup()
  const day = '2026-12-01'
  t.reflection_update({ target: 'user', claims: [claim('a-guess', day, { kind: 'provisional', valid_until: '2026-12-30' }), ...['b-pref', 'c-pref', 'd-pref', 'e-pref', 'f-pref'].map(id => claim(id, day))], max_chars: 1000 })
  assert.doesNotMatch(user(), /Fixture claim a-guess\./)
})

test('a new claim that cannot fit next to owner corrections is reported, not silently dropped', () => {
  const { t, user } = setup()
  const corrections = ['a-fix', 'b-fix', 'c-fix', 'd-fix', 'e-fix', 'f-fix'].map(id => claim(id, '2026-11-20', { kind: 'correction' }))
  t.reflection_update({ target: 'user', claims: corrections, max_chars: 1000 })
  const result = t.reflection_update({ target: 'user', claims: [claim('z-new', '2026-12-06')] })
  assert.doesNotMatch(user(), /Fixture claim z-new\./)
  assert.deepEqual(result.omittedFresh, ['z-new'])
  assert.match(result.warning, /z-new did not fit/)
})

test('a claim this update changed survives even when its evidence is older than the lines it displaces', () => {
  const { t, user } = setup()
  const newer = ['b-two', 'c-three', 'd-four', 'e-five', 'f-six', 'g-seven'].map((id, i) => claim(id, `2026-11-2${i}`))
  t.reflection_update({ target: 'user', claims: [claim('a-old', '2026-11-01'), ...newer], max_chars: 1000 })
  assert.doesNotMatch(user(), /Fixture claim a-old\./, 'the oldest claim starts out trimmed')
  // New evidence for the old claim, still dated before every shown line.
  const result = t.reflection_update({ target: 'user', claims: [claim('a-old', '2026-11-02', { text: `Fixture claim a-old, revised. ${padding}`, source: '[chat:fixture-revised 2026-11-02]' })] })
  assert.ok(result.delta.updated.includes('a-old') || result.delta.added.includes('a-old'))
  assert.match(user(), /Fixture claim a-old, revised\./)
})

test('the budget counts the real size of the empty-section markers, so a document that fits is not trimmed', () => {
  for (const [count, size] of [[4, 95], [3, 150], [6, 60], [9, 40]]) {
    const { t, user } = setup()
    const claims = Array.from({ length: count }, (_, i) => claim(`fit-${i}`, '2026-12-01', { text: `Fixture claim fit-${i}. ${'x'.repeat(size)}` }))
    const result = t.reflection_update({ target: 'user', claims, max_chars: 1000 })
    const text = user()
    assert.ok(text.length <= 1000, `${count}x${size}: ${text.length}`)
    const shown = claims.filter(c => text.includes(`Fixture claim ${c.id}.`))
    // Every omitted line was omitted because it does not fit, never because
    // of a flat reserve.
    const room = 1000 - text.length
    for (const c of claims.filter(c => !shown.includes(c))) assert.ok(`- ${c.date}: ${c.text} ${c.source}`.length + 1 > room, `${c.id} fit in ${room}`)
    if (count === 4) { assert.equal(shown.length, 4); assert.equal(result.omittedFresh, undefined) }
  }
})

test('an update that changes nothing renders the same document after a new claim displaced an older one', () => {
  const { t, user } = setup()
  const older = ['a-one', 'b-two', 'c-three', 'd-four', 'e-five', 'f-six'].map((id, i) => claim(id, `2026-12-0${i + 1}`))
  t.reflection_update({ target: 'user', claims: older, max_chars: 1000 })
  // Dated before every shown line, so it is shown only as this update's claim.
  t.reflection_update({ target: 'user', claims: [claim('z-new', '2026-11-01')] })
  const after = user()
  assert.match(after, /Fixture claim z-new\./)
  const result = t.reflection_update({ target: 'user', claims: [] })
  assert.equal(user(), after)
  assert.equal(result.omittedFresh, undefined)
})
