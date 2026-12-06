#!/usr/bin/env node
// Input is JSON on stdin: { "home": "/path/to/bot", "values": ["..."] }.
// Never echo input, secret values or error messages containing input.
import { readFileSync } from 'node:fs'
import { scrubCoverage } from '../lib/coverage.mjs'

try {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  if (typeof input.home !== 'string' || !Array.isArray(input.values) || input.values.some(v => typeof v !== 'string' || v.length < 4)) throw new Error()
  scrubCoverage(input.home, input.values)
  console.log('Scrubbed generated digests and coverage cache; future matching tokens will be redacted.')
} catch {
  console.error('Scrub failed. Supply a valid bot home and a values array through stdin; no input was logged.')
  process.exitCode = 1
}
