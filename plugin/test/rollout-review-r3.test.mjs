import assert from 'node:assert/strict'
import { test } from 'node:test'
import { performance } from 'node:perf_hooks'
import { fakeWorld } from './helpers.mjs'
import { archiveSources, prepareCoverage, readCoverageChunk, provenance, previewCoverageScrub, scrubCoverage } from '../lib/coverage.mjs'
import { scrubHash, scrubContext, redactHashes } from '../lib/privacy.mjs'
import { readState } from '../lib/state.mjs'

test('round 3: bare hashes scan tokens linearly on 2,000 and 100,000 characters', () => {
  const w = fakeWorld()
  const context = scrubContext(w.home, [scrubHash('leaf')], w.env)
  for (const size of [2000, 100000]) {
    const text = 'leaf '.repeat(size / 5)
    let calls = 0
    const started = performance.now()
    const result = redactHashes(text, context.rules, true, (value, rule) => {
      if (++calls > size / 5) throw new Error('Bare-hash matching exceeded one fingerprint per token')
      return context.fingerprint(value, rule)
    })
    assert.equal(calls, size / 5)
    assert.equal(result, '**** '.repeat(size / 5))
    assert.ok(performance.now() - started < (size === 2000 ? 500 : 3000), `linear scan did not finish quickly at ${size} characters`)
  }
})

test('round 3: bare-hash previews disclose whole-token matching and rules upgrade when specified', () => {
  for (const upgrade of ['length', 'value']) {
    const w = fakeWorld(), value = 'leaf'
    const preview = previewCoverageScrub(w.home, [], w.env, [scrubHash(value)])
    assert.equal(preview.matching[0].mode, 'whole-token')
    scrubCoverage(w.home, [], w.env, { hashes: preview.hashes, explicit: true, preview: preview.preview })
    const current = scrubContext(w.home, readState(w.home, w.env).coverage.scrubHashes, w.env)
    assert.equal(redactHashes('leaf prefixleafsuffix', current.rules, true, current.fingerprint), '**** prefixleafsuffix')
    const next = previewCoverageScrub(w.home, upgrade === 'value' ? [value] : [], w.env, upgrade === 'length' ? [{ hash: scrubHash(value), length: value.length }] : [])
    assert.equal(next.matching.length, 1)
    assert.equal(next.matching[0].mode, 'embedded')
    scrubCoverage(w.home, [], w.env, { hashes: next.hashes, explicit: true, preview: next.preview })
    const upgraded = scrubContext(w.home, readState(w.home, w.env).coverage.scrubHashes, w.env)
    assert.equal(redactHashes('key=leaf prefixleafsuffix', upgraded.rules, true, upgraded.fingerprint), 'key=**** prefix****suffix')
  }
})

test('round 3: hash-only tokens retain whole emails, URLs, identifiers and words', () => {
  const w = fakeWorld()
  const values = ['fixture@example.com', 'https://example.invalid/a/page', 'fixture-id-123', 'fixtureword']
  const context = scrubContext(w.home, values.map(scrubHash), w.env)
  const text = values.join(', ')
  assert.equal(redactHashes(text, context.rules, true, context.fingerprint), values.map(v => '*'.repeat(v.length)).join(', '))
})

test('round 3: owner sentences resembling automation headers remain available owner input', () => {
  const w = fakeWorld()
  const texts = ['Current MEMORY.md needs this correction.', 'Loaded MEMORY.md is missing my preference.', 'Look around: I want a better explanation.', 'Tidy up: keep my existing shortcuts.', 'You have some agent mail that I want to discuss.', 'Repeated MEMORY.md text is confusing me.', 'NO_REPLY is the response I saw.', 'You are working inside Orca, a multi-agent IDE; explain this feature.', '<system-reminder>Context</system-reminder> Please explain the result.']
  for (const text of texts) {
    assert.equal(provenance({ role: 'user', text }, {}), 'human-request')
    assert.equal(provenance({ role: 'user', text, provenance: 'human-request' }, {}), 'human-request')
  }
  archiveSources(w.home, [{ id: 'owner-fixture', messages: texts.map(text => ({ role: 'user', at: Date.now(), text })) }], w.env)
  const batch = prepareCoverage(w.home, 'dream', { env: w.env })
  const parts = batch.chunks.flatMap(c => readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env).messages)
  for (const text of texts) assert.ok(parts.some(part => part.text.includes(text) && part.provenance === 'human-request'))
})

test('round 3: exact automation prompts and runtime delimiters remain classified', () => {
  const prompt = 'Look around: inspect the fixture workspace.'
  assert.equal(provenance({ role: 'user', text: prompt }, { automationPrompt: prompt }), 'automation-prompt')
  assert.equal(provenance({ role: 'user', text: 'Look around: explain what changed.' }, { automationPrompt: prompt }), 'human-request')
  assert.equal(provenance({ role: 'user', text: 'Run the dream job: read and follow mind/jobs/dream.md.' }, {}), 'automation-prompt')
  assert.equal(provenance({ role: 'user', text: 'Run the goal-checkin job for goal fixture: read and follow mind/jobs/goal-checkin.md.' }, {}), 'automation-prompt')
  assert.equal(provenance({ role: 'user', text: '<system-reminder>Loaded memory context</system-reminder>' }, {}), 'system-context')
  assert.equal(provenance({ role: 'user', text: '──── From: fixture (status) ────\nAgent mail.' }, {}), 'agent-mail')
  assert.equal(provenance({ role: 'assistant', text: 'NO_REPLY' }, {}), 'automation-prompt')
})
