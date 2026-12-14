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
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createExclusiveInHome, readText, removeInHome, writeInHome } from './files.mjs'
import { resolveWritable } from './guard.mjs'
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

// Run sections of a day report, newest first. Each section starts with a
// "<!-- orca-goals run <id> -->" line. Run content cannot forge that line:
// saveDayReport rewrites any copy of it in the content, so Markdown such as
// "---" or "# " inside a summary never splits a section.
export const REPORT_SECTION_SEPARATOR = '\n---\n\n'
const RUN_MARKER = /<!-- orca-goals run ([a-f0-9-]{36}) -->\n/
const RUN_BOUNDARY = /(?:^|\n---\n\n)(?=<!-- orca-goals run [a-f0-9-]{36} -->\n)/
// Runs written before run sections. Only 1.2.0 memory-upkeep reports carried a
// content hash, so only they were ever extended by a later runtime: 1.2.0
// joined a run to the earlier one as "<run>\n---\n\n<hash of the rest>\n<rest>",
// and 1.2.1 appended that body, without a run marker, under its own section,
// which was then the only (so now the last) section of the file. Such runs are
// split out only on that evidence; anything ambiguous stays in its section.
// The one shape that still passes is a summary that ends with a verbatim,
// complete earlier upkeep run of the same day in the file's oldest section;
// it becomes its own upkeep section (never a Feed card) and no text is lost.
const LEGACY_RUN = /^# memory-upkeep run (\d{4}-\d{2}-\d{2})\n\n- status: [a-z_]+\n- no_change: (?:true|false)\n- finished: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\n- message: [^\n]*\n\n## Summary\n\n/
const HASHED = /^<!-- orca-goals upkeep sha256:([a-f0-9]{64}) -->\n([\s\S]*)$/
const hashedBody = text => { const m = HASHED.exec(text); return m && createHash('sha256').update(m[2]).digest('hex') === m[1] ? m[2] : null }
// A 1.2.0 upkeep body split at the joins 1.2.0 wrote: a rule, then the rest
// under a hash that still verifies it.
function legacyRuns(text) {
  const runs = []
  for (let rest = text; ;) {
    let at = -1
    let inner = null
    for (let i = rest.indexOf('\n---\n\n<!-- orca-goals upkeep sha256:'); i >= 0; i = rest.indexOf('\n---\n\n<!-- orca-goals upkeep sha256:', i + 1)) {
      inner = hashedBody(rest.slice(i + 6))
      if (inner !== null) { at = i; break }
    }
    if (at < 0) return [...runs, rest]
    runs.push(rest.slice(0, at))
    rest = inner
  }
}
// The 1.2.0 runs 1.2.1 appended under the last section, or null. Each must be
// a whole 1.2.0 upkeep run of the section's day, finished before it.
function appendedLegacy(text) {
  const own = LEGACY_RUN.exec(text)
  if (!own) return null
  for (let i = text.indexOf('\n---\n\n# memory-upkeep run '); i >= 0; i = text.indexOf('\n---\n\n# memory-upkeep run ', i + 1)) {
    const runs = legacyRuns(text.slice(i + 6))
    let last = Date.parse(own[2])
    const valid = runs.every(run => {
      const m = LEGACY_RUN.exec(run)
      const ok = m && m[1] === own[1] && Date.parse(m[2]) < last
      if (ok) last = Date.parse(m[2])
      return ok
    })
    if (valid) return [text.slice(0, i), ...runs]
  }
  return null
}
// New content cannot look like such a join: a rule followed by a report
// header is written as "- - -", which renders as the same rule.
const FORGED_JOIN = /\n---\n\n(?=(?:<!-- orca-goals (?:upkeep|report) sha256:[a-f0-9]{64} -->\n)?# [a-z][a-z-]*[a-z](?: [a-z0-9][a-z0-9-]{0,63})? run \d{4}-\d{2}-\d{2}\n)/g
const escapeRunMarker = text => text.replace(/<!-- orca-goals run /g, '<!-- orca-goals: run ').replace(FORGED_JOIN, '\n- - -\n\n')
function parseSections(body) {
  const sections = body.split(RUN_BOUNDARY).filter((piece, i) => i > 0 || piece).map(piece => {
    const m = new RegExp(`^${RUN_MARKER.source}`).exec(piece)
    return m ? { id: m[1], text: piece.slice(m[0].length) } : { id: null, text: piece }
  })
  const last = sections.at(-1)
  if (!last) return sections
  // An unmarked body is a whole 1.2.0 report; a marked last section may hold
  // the 1.2.0 runs 1.2.1 appended under it.
  const split = last.id === null ? legacyRuns(last.text) : appendedLegacy(last.text)
  if (!split || split.length < 2) return sections
  return [...sections.slice(0, -1), { id: last.id, text: split[0] }, ...split.slice(1).map(text => ({ id: null, text }))]
}
// Every section without a run marker (a run from a runtime before sections)
// gets its own marker when it is written back, so a later rewrite of the
// section above it replaces only that section and never drops the older run.
const joinSections = sections => sections.map(s => `<!-- orca-goals run ${s.id || randomUUID()} -->\n${s.text}`).join(REPORT_SECTION_SEPARATOR)
export function reportSections(text) {
  return parseSections(String(text ?? '').replace(/^<!-- orca-goals (?:upkeep|report) sha256:[a-f0-9]{64} -->\n/, '')).map(s => s.text)
}

const SLEEP = new Int32Array(new SharedArrayBuffer(4))
// One writer at a time per job and day, across processes. A lock older than
// 30 seconds is from a crashed writer and is cleared.
function withDayLock(home, base, env, fn, { waitMs = 5000, staleMs = 30000 } = {}) {
  const rel = `mind/locks/report-${basename(base)}.lock`
  const deadline = Date.now() + waitMs
  for (let first = true; ; first = false) {
    if (!first && Date.now() > deadline) throw Object.assign(new Error('another run is writing this report; retry run_report'), { code: 'report_locked' })
    if (createExclusiveInHome(home, rel, String(process.pid), env)) break
    try {
      if (Date.now() - statSync(resolveWritable(home, rel, env)).mtimeMs > staleMs) { removeInHome(home, rel, env); continue }
    } catch (err) { if (err.code === 'ENOENT') continue; throw err }
    Atomics.wait(SLEEP, 0, 0, 20)
  }
  try { return fn() } finally { try { removeInHome(home, rel, env) } catch { /* Stale-lock expiry recovers. */ } }
}

// Write one run's section into the job's day report under the day lock.
// prior is this run's earlier save ({ rel, section }); its section is replaced
// in place only while the file is still generated and still holds it. A new
// section goes on top of the day's newest generated report. An owner-edited
// or unmarked file is never changed: the section starts a new "~<n>" file.
// Returns the save for the next call.
export function saveDayReport(home, { base, job, section, prior = null, env = process.env, lockWaitMs = Number(env.ORCA_GOALS_REPORT_LOCK_MS) || 5000 }) {
  const id = prior?.id || randomUUID()
  const text = escapeRunMarker(section)
  return withDayLock(home, base, env, () => {
    const read = rel => readText(resolveWritable(home, rel, env), null)
    if (prior) {
      const body = generatedReportBody(read(prior.rel))
      const sections = body === null ? [] : parseSections(body)
      const own = sections.find(s => s.id === id)
      if (own) {
        own.text = text
        writeInHome(home, prior.rel, markedReport(job, joinSections(sections)), env)
        return { rel: prior.rel, id }
      }
    }
    const folder = dirname(base)
    const want = parseReportName(`${basename(base)}.md`)
    let top = 0
    let latest = null
    let names = []
    try { names = readdirSync(resolveWritable(home, folder, env)) } catch {}
    for (const f of names) {
      const r = parseReportName(f)
      if (!r || r.date !== want.date || r.key !== want.key) continue
      // On a tie the current "~n" name wins over the legacy "-n" one.
      const rank = r.n * 2 + (/~\d+\.md$/.test(f) ? 1 : 0)
      if (!latest || rank > latest.rank) latest = { file: f, rank }
      top = Math.max(top, r.n)
    }
    const previous = latest && !(prior && `${folder}/${latest.file}` === prior.rel) ? generatedReportBody(read(`${folder}/${latest.file}`)) : null
    const mine = { id, text }
    if (previous !== null) {
      const rel = `${folder}/${latest.file}`
      const sections = parseSections(previous)
      if (job === 'inbox-delivery' && text.includes('\n## Deferred suggestions\n')) {
        const withoutTime = run => run.replace(/^- finished: .*$/m, '').trim()
        if (sections.length && withoutTime(sections[0].text) === withoutTime(text)) return { rel, id: sections[0].id }
      }
      writeInHome(home, rel, markedReport(job, joinSections([mine, ...sections])), env)
      return { rel, id }
    }
    let rel = top > 0 ? `${base}~${top + 1}.md` : `${base}.md`
    for (let i = top + 2; existsSync(resolveWritable(home, rel, env)); i++) rel = `${base}~${i}.md`
    writeInHome(home, rel, markedReport(job, joinSections([mine])), env)
    return { rel, id }
  }, { waitMs: lockWaitMs })
}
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
