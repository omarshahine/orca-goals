#!/usr/bin/env node
// Input is JSON on stdin: { "home": "/path/to/bot", "values": ["..."] }.
// Preview is the default. Apply only with the returned preview fingerprint.
// Never echo input, secret values or error messages containing input.
import { readFileSync } from 'node:fs'
import { scrubCoverage, previewCoverageScrub } from '../lib/coverage.mjs'

try {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const values = input.values || []
  const hashes = input.hashes || []
  if (typeof input.home !== 'string' || !Array.isArray(values) || values.some(v => typeof v !== 'string' || v.length < 4) || !Array.isArray(hashes) || hashes.some(h => typeof h === 'string' ? !/^[a-f0-9]{64}$/.test(h) : !h || !/^[a-f0-9]{64}$/.test(h.hash) || !((Number.isInteger(h.length) && h.length >= 4) || h.algorithm === 'hmac-sha256' && h.input === 'sha256' && h.length === undefined)) || !values.length && !hashes.length) throw new Error()
  if (input.apply === undefined) console.log(JSON.stringify(previewCoverageScrub(input.home, values, process.env, hashes)))
  else {
    if (typeof input.apply !== 'string' || !/^[a-f0-9]{64}$/.test(input.apply)) throw new Error()
    scrubCoverage(input.home, values, process.env, { hashes, explicit: true, preview: input.apply })
    console.log('Scrubbed the previewed generated digests and coverage cache; future matching values will be masked.')
  }
} catch {
  console.error('Scrub failed. Supply a valid bot home and values or hashes through stdin; preview again before applying. No input was logged.')
  process.exitCode = 1
}
