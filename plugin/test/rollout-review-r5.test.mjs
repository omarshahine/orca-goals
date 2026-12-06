import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeWorld } from './helpers.mjs'
import { archiveSources, maintainCoverage, prepareCoverage, readCoverageChunk, CLASSIFIER_VERSION } from '../lib/coverage.mjs'
import { readState, updateState } from '../lib/state.mjs'

test('round 5: upgrade reclassifies stale labels before retention can drop owner input', () => {
  for (const oldLabel of ['system-context', 'automation-prompt', 'agent-mail']) {
    for (const version of [undefined, CLASSIFIER_VERSION - 1]) {
      for (const load of ['maintenance', 'archive']) {
        const w = fakeWorld()
        const text = '<system-reminder>Fixture context</system-reminder> Please explain the plan.'
        archiveSources(w.home, [{ id: 'fixture-owner', messages: [{ role: 'user', at: Date.now(), text }] }], w.env)
        const id = Object.keys(readState(w.home, w.env).coverage.sources)[0]
        updateState(w.home, s => {
          const source = s.coverage.sources[id]
          source.provenance = oldLabel
          if (version === undefined) delete source.classifierVersion
          else source.classifierVersion = version
          return s
        }, w.env)
        if (load === 'maintenance') maintainCoverage(w.home, w.env)
        else archiveSources(w.home, [], w.env)
        const stored = readState(w.home, w.env).coverage.sources[id]
        assert.ok(stored, `${oldLabel} retained on ${load}`)
        assert.equal(stored.provenance, 'human-request')
        assert.equal(stored.classifierVersion, CLASSIFIER_VERSION)
        const batch = prepareCoverage(w.home, 'dream', { env: w.env })
        const messages = batch.chunks.flatMap(c => readCoverageChunk(w.home, 'dream', batch.id, c.id, w.env).messages)
        assert.ok(messages.some(m => m.text === text && m.provenance === 'human-request'))
      }
    }
  }
})

test('round 5: stale classifier migration preserves explicit external provenance', () => {
  const w = fakeWorld()
  archiveSources(w.home, [{ id: 'fixture-external', messages: [{ role: 'user', at: Date.now(), text: 'Fixture reference context.', provenance: 'external-context' }] }], w.env)
  const id = Object.keys(readState(w.home, w.env).coverage.sources)[0]
  updateState(w.home, s => { s.coverage.sources[id].classifierVersion = 0; return s }, w.env)
  maintainCoverage(w.home, w.env)
  const stored = readState(w.home, w.env).coverage.sources[id]
  assert.equal(stored.provenance, 'external-context')
  assert.equal(stored.classifierVersion, CLASSIFIER_VERSION)
})
