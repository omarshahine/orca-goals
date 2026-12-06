// Run reports (mind/reports/): one key for a job run, used when the report is
// written (run_report), parsed (the panel overview) and looked up from an
// automation name (the panel's job rows).
//
// The key is "<job>" for a system job and "<job> <goal>" for a goal check-in,
// the same words as the automation name after "orca-goals: ". The file is
// YYYY-MM-DD-<job>[--<goal>][~<n>].md: "--" separates the goal slug (job names
// never contain it) and "~" the counter, so a slug with digits (learn-swift-6)
// is never mistaken for a counter.
import { readState, updateState } from './state.mjs'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readText, removeInHome } from './files.mjs'
import { localDate } from './paths.mjs'
import { JOB_PREFIX } from './paths.mjs'

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
const JOB = /^[a-z][a-z-]*[a-z]$/
const FILE = /^(\d{4}-\d{2}-\d{2})-([a-z][a-z-]*?[a-z])(?:--([a-z0-9][a-z0-9-]{0,63}))?(?:~(\d+)|-(\d+))?\.md$/

export function reportKey(job, goal = null) {
  if (!JOB.test(job) || job.includes('--')) throw new Error(`bad job: ${job}`)
  if (goal != null && !SLUG.test(goal)) throw new Error(`bad goal slug: ${goal}`)
  return goal ? `${job} ${goal}` : job
}

// The report key for an automation name, or null when it is not ours.
export function keyFromAutomationName(name) {
  if (typeof name !== 'string' || !name.startsWith(`${JOB_PREFIX} `)) return null
  const [job, goal, extra] = name.slice(JOB_PREFIX.length + 1).split(' ')
  if (extra !== undefined) return null
  try {
    return reportKey(job, goal ?? null)
  } catch {
    return null
  }
}

// mind/reports/<date>-<job>[--<goal>] without the counter or extension.
export function reportBase(date, job, goal = null) {
  reportKey(job, goal)
  return `mind/reports/${date}-${job}${goal ? `--${goal}` : ''}`
}

// A report file name, or null. n is the counter (1 for the first report of the
// day); the old "-<n>" counter of earlier reports is still read.
export function parseReportName(file) {
  const m = FILE.exec(file)
  if (!m) return null
  const [, date, job, goal, n1, n2] = m
  if (job.includes('--')) return null
  return { date, job, goal: goal ?? null, key: goal ? `${job} ${goal}` : job, n: Number(n1 || n2 || 1) }
}

// Hourly upkeep does not generate a new no-change report. Changed/error reports
// have a verifiable content marker so retention never removes an owner edit.
export function markedUpkeepReport(text) {
  return `<!-- orca-goals upkeep sha256:${createHash('sha256').update(text).digest('hex')} -->\n${text}`
}

// Every generated report carries a content hash, so the day's report for a job
// can be extended by later runs while an owner edit is never overwritten.
// Memory upkeep keeps its own marker, which retention also checks.
export function markedReport(job, text) {
  return job === 'memory-upkeep' ? markedUpkeepReport(text) : `<!-- orca-goals report sha256:${createHash('sha256').update(text).digest('hex')} -->\n${text}`
}

// The generated body of a marked report, or null when the file is unmarked
// (older or owner-written) or its content no longer matches the hash.
export function generatedReportBody(text) {
  const match = /^<!-- orca-goals (?:upkeep|report) sha256:([a-f0-9]{64}) -->\n([\s\S]*)$/.exec(text ?? '')
  return match && createHash('sha256').update(match[2]).digest('hex') === match[1] ? match[2] : null
}

export const GENERATED_REPORT_MARKER = /^<!-- orca-goals (?:upkeep|report) sha256:/
export function pruneUpkeepReports(home, env, now = new Date()) {
  let warning = null
  try { pruneReports(home, env, now) }
  catch (err) { warning = `Report retention deferred: ${String(err.message).slice(0, 500)}` }
  // A cleanup or warning-write failure must never invalidate a committed run
  // or prevent an unrelated job from reaching its own gate.
  try {
    if ((readState(home, env).reportRetentionWarning || null) !== warning) updateState(home, s => ({ ...s, reportRetentionWarning: warning }), env)
  } catch {}
  return { warning }
}
function pruneReports(home, env, now) {
  const dir = join(home, 'mind/reports')
  if (!existsSync(dir)) return
  const files = readdirSync(dir).filter(f => parseReportName(f)?.job === 'memory-upkeep').sort((a, b) => { const x = parseReportName(a), y = parseReportName(b); return y.date.localeCompare(x.date) || y.n - x.n })
  for (const [i, file] of files.entries()) {
    const report = parseReportName(file)
    if (i < 200 && report.date >= localDate(new Date(now.getTime() - 90 * 86400000))) continue
    const text = readText(join(dir, file), '')
    const match = /^<!-- orca-goals upkeep sha256:([a-f0-9]{64}) -->\n([\s\S]*)$/.exec(text)
    if (match && createHash('sha256').update(match[2]).digest('hex') === match[1]) removeInHome(home, `mind/reports/${file}`, env)
  }
}
