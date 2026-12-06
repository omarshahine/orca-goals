#!/usr/bin/env node
// Preview unmarked reports. Only an explicitly reviewed, hash-bound list moves.
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { readText, moveExclusiveInHome } from '../lib/files.mjs'
import { resolveWritable } from '../lib/guard.mjs'
import { GENERATED_REPORT_MARKER, parseReportName } from '../lib/reports.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
export function legacyUpkeep(home, approved = null, env = process.env) {
  const dir = resolveWritable(home, 'mind/reports', env)
  const candidates = readdirSync(dir).sort().flatMap(file => {
    const report = parseReportName(file)
    if (!report || !['memory-upkeep', 'relationships'].includes(report.job)) return []
    const rel = `mind/reports/${file}`
    const text = readText(resolveWritable(home, rel, env), null)
    if (text === null || GENERATED_REPORT_MARKER.test(text)) return []
    return [{ rel, hash: hash(text), bytes: Buffer.byteLength(text) }]
  })
  if (approved === null) return candidates
  if (!Array.isArray(approved) || approved.length > 10000) throw new Error('expected a reviewed candidate array')
  // Validate the whole list before moving anything, including stale edits.
  const selected = approved.map(row => {
    const found = candidates.find(c => c.rel === row.rel && c.hash === row.hash)
    if (!found) throw new Error('reviewed report is missing, changed or ineligible; preview again')
    return found
  })
  if (new Set(selected.map(row => row.rel)).size !== selected.length) throw new Error('duplicate reviewed report')
  return selected.map(row => {
    const target = `mind/reports/owner-reviewed/${row.hash}-${row.rel.slice('mind/reports/'.length)}`
    moveExclusiveInHome(home, row.rel, target, env)
    return { ...row, archived: target }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { home: { type: 'string' }, approved: { type: 'string' } } })
  if (!values.home) throw new Error('usage: legacy-upkeep.mjs --home <bot-home> [--approved <reviewed-json>]')
  const approved = values.approved ? JSON.parse(readText(resolve(values.approved))) : null
  console.log(JSON.stringify(legacyUpkeep(resolve(values.home), approved), null, 2))
}
