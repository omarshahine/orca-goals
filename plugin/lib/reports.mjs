// Run reports (mind/reports/): one key for a job run, used when the report is
// written (run_report), parsed (the panel overview) and looked up from an
// automation name (the panel's job rows).
//
// The key is "<job>" for a system job and "<job> <goal>" for a goal check-in,
// the same words as the automation name after "orca-goals: ". The file is
// YYYY-MM-DD-<job>[--<goal>][~<n>].md: "--" separates the goal slug (job names
// never contain it) and "~" the counter, so a slug with digits (learn-swift-6)
// is never mistaken for a counter.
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
