import { deliveryCount, deliveryPolicy } from './delivery-policy.mjs'
import { feedPage } from './feed.mjs'
// What the panel and status bar show (R27, R28). Reads a bot home and never
// writes it. Goals and leads come from the bot's own state and files, never
// from Orca's private items store.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { botAgentOf, readJson, readText } from './files.mjs'
import { CHECKIN_JOB, DEFAULTS, SYSTEM_JOBS, effectiveJobSettings, jobSpec, launchFor } from './jobs.mjs'
import { botHome, localDate } from './paths.mjs'
import { keyFromAutomationName, parseReportName } from './reports.mjs'
import { readState } from './state.mjs'
import { listGoals } from './tools/goals.mjs'
import { pendingProposals } from './tools/proposals.mjs'
import { readLeads } from './tools/study.mjs'
import { jobHealth } from './health.mjs'

const MAX_DOC = 12 * 1024

function list(dir) {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}

function cap(text) {
  if (text == null) return null
  return text.length > MAX_DOC ? text.slice(0, MAX_DOC) + '\n\n[cut; open the file for the rest]\n' : text
}

// Leads come from the bot's versioned state (U9, lib/tools/study.mjs), the
// record LEADS.md is projected from. An open lead still waits for the owner.
export function readPanelLeads(home, env = process.env, now = new Date()) {
  const state = readState(home, env)
  return readLeads(home, env).map((l) => ({ id: l.id, title: l.statement, status: l.status, confidence: l.confidence, open: l.status === 'open', snoozeUntil: l.snoozeUntil || null, snoozed: l.snoozeUntil > now.getTime() }))
}

// Goals: the state record joined with the owner's GOAL.md (U8, lib/tools/goals.mjs).
// item is the linked Orca item number; a goal with no item is flagged (R13).
export function readGoals(home, env = process.env) {
  return listGoals(home, env).map((g) => ({
    slug: g.slug,
    title: g.title,
    status: g.status,
    kind: g.kind,
    item: g.item ? String(g.item) : null,
    itemStatus: null,
    checkpoint: g.checkpoint,
    checkin: g.checkin,
    blocked: g.blocked,
    parent: g.parent,
    completion: g.completion,
    muted: g.muted,
    openChildren: g.openChildren,
    noItem: g.flags.includes('no-item'),
  }))
}

export function parseMirror(text) {
  const out = {}
  for (const line of (text || '').split('\n')) {
    const kv = /^([a-z_]+):\s+(.*)$/.exec(line)
    if (!kv) continue
    try {
      out[kv[1]] = JSON.parse(kv[2])
    } catch {
      out[kv[1]] = kv[2]
    }
  }
  return out
}

export function readJobs(home) {
  const dir = join(home, 'cron.d')
  return list(dir)
    .filter((f) => f.endsWith('.yaml'))
    .map((f) => parseMirror(readText(join(dir, f), '')))
    .filter((m) => typeof m.id === 'string')
    .map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      key: keyFromAutomationName(m.name),
      enabled: m.enabled !== false,
      schedule: m.rrule ?? (m.once_by ? `once by ${m.once_by}` : null),
      onceEvent: m.once_event === true ? true : m.once_event === false ? false : null,
      timezone: typeof m.timezone === 'string' && m.timezone.trim() ? m.timezone.trim() : null,
      agent: typeof m.agent === 'string' && m.agent.trim() ? m.agent.trim() : null,
      model: typeof m.model === 'string' && m.model.trim() ? m.model.trim() : null,
      effort: typeof m.effort === 'string' && m.effort.trim() ? m.effort.trim() : null,
      launchListed: m.launch_listed === true ? true : m.launch_listed === false ? false : null,
      nextRun: m.next_run ?? null,
      ours: typeof m.name === 'string' && m.name.startsWith('orca-goals:'),
    }))
}

// Resolve what the mirror actually knows about a job's launch so the panel
// summary and Task details always agree and never resurrect a stale pin from
// state.jobSettings after an Orca `--agent bot` reset.
// - Explicit `agent` (from `bot.agentSetup`): preserves `agent` and `effort`
//   independently of `model` (null model means that agent's default, not the
//   bot's default).
// - Explicit `model` or `effort` without `agent`: shows the listed override.
// - `launchListed === true` with no agent/model/effort: explicitly inherits
//   the bot's own default launch (`bot-default`).
// - Otherwise (such as after `--agent bot` removed `bot.agentSetup`, or an
//   older Orca build without launch fields): reports `unknown` ("not known").
function resolveJobLaunch(job) {
  const agent = typeof job.agent === 'string' && job.agent ? job.agent : null
  const model = typeof job.model === 'string' && job.model ? job.model : null
  const effort = typeof job.effort === 'string' && job.effort ? job.effort : null
  if (agent) return { agent, model, effort, launchSource: 'explicit' }
  if (model || effort) return { agent: null, model, effort, launchSource: 'explicit' }
  if (job.launchListed === true) return { agent: null, model: null, effort: null, launchSource: 'bot-default' }
  return { agent: null, model: null, effort: null, launchSource: 'unknown' }
}

// Newest run report per job, keyed by reportKey (lib/reports.mjs): "dream",
// "goal-checkin learn-swift-6". Files: mind/reports/YYYY-MM-DD-<job>[--<goal>][~n].md.
export function lastRuns(home) {
  const dir = join(home, 'mind', 'reports')
  const best = {}
  for (const f of list(dir)) {
    const r = parseReportName(f)
    if (!r) continue
    // One order for both counter formats: by date, then counter, and on a tie
    // the current "~n" name over the legacy "-n" one (written later).
    const rank = `${r.date}-${String(r.n).padStart(4, '0')}-${/~\d+\.md$/.test(f) ? 1 : 0}`
    if (best[r.key] && best[r.key].rank >= rank) continue
    const status = /^- status:\s*(\w+)/m.exec(readText(join(dir, f), '') || '')
    best[r.key] = { rank, date: r.date, status: status ? status[1] : 'unknown', file: `mind/reports/${f}` }
  }
  return Object.fromEntries(Object.entries(best).map(([key, { rank, ...r }]) => [key, r]))
}

// Each job row carries its own newest report and resolved launch, looked up by the same key.
export function jobsWithRuns(home, env = process.env) {
  const runs = lastRuns(home)
  return readJobs(home).map((j) => {
    const launch = resolveJobLaunch(j)
    return {
      ...j,
      agent: launch.agent,
      model: launch.model,
      effort: launch.effort,
      launchSource: launch.launchSource,
      health: j.ours ? jobHealth(home, j.key, null, env) : null,
      lastRun: j.key && Object.hasOwn(runs, j.key) ? runs[j.key] : null,
    }
  })
}

const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const SHORT_WEEKDAY_TO_CODE = { Sun: 'SU', Mon: 'MO', Tue: 'TU', Wed: 'WE', Thu: 'TH', Fri: 'FR', Sat: 'SA' }
const CRON_DOW_TO_CODE = { 0: 'SU', 7: 'SU', 1: 'MO', 2: 'TU', 3: 'WE', 4: 'TH', 5: 'FR', 6: 'SA', SUN: 'SU', MON: 'MO', TUE: 'TU', WED: 'WE', THU: 'TH', FRI: 'FR', SAT: 'SA' }
const RRULE_KEYS_BY_FREQ = {
  HOURLY: new Set(['FREQ', 'BYMINUTE']),
  DAILY: new Set(['FREQ', 'BYHOUR', 'BYMINUTE']),
  WEEKLY: new Set(['FREQ', 'BYDAY', 'BYHOUR', 'BYMINUTE']),
}
const UPKEEP_STATE_KEYS = [['memory-upkeep', 'memoryUpkeep'], ['relationships', 'relationshipUpkeep'], ['ideas', 'ideasUpkeep']]
const READING_JOBS = new Set(['memory-upkeep', 'relationships'])
const JUDGMENT_JOBS = new Set(['dream', 'study', 'skill-review', 'ideas'])

function datePartsInZone(date, timezone) {
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        weekday: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(date)
      const byType = Object.fromEntries(parts.map(p => [p.type, p.value]))
      const weekday = SHORT_WEEKDAY_TO_CODE[byType.weekday]
      if (weekday && byType.year && byType.month && byType.day) {
        return { weekday, dateStr: `${byType.year}-${byType.month}-${byType.day}` }
      }
    } catch {}
  }
  return { weekday: WEEKDAY_CODES[date.getDay()], dateStr: localDate(date) }
}

function parseIntList(text, min, max) {
  if (!/^\d+(,\d+)*$/.test(text)) return null
  const values = text.split(',').map(Number)
  if (values.some(v => !Number.isInteger(v) || v < min || v > max)) return null
  return [...new Set(values)]
}

function parseSingleInt(text, min, max) {
  if (!/^\d+$/.test(text)) return null
  const n = Number(text)
  return Number.isInteger(n) && n >= min && n <= max ? n : null
}

// Conservative subset of RRULEs Orca accepts: plain HOURLY, plain DAILY, and
// WEEKLY with strict no-whitespace BYDAY codes (MO..SU) plus single-integer
// BYHOUR (0-23) and BYMINUTE (0-59). Every other RRULE (whitespace in BYDAY
// like "MO, TU", multi-hour BYHOUR=8,16, out-of-range BYHOUR=99, extra keys)
// returns custom ("not known") instead of guessing a count.
function parseRruleSchedule(trimmed, now, timezone) {
  if (!trimmed.includes('=')) return null
  // Match Orca's canonicalAutomationSchedule: uppercase ASCII RRULE keywords
  // (RFC 5545 §3.3.10) before parsing, without trimming or dropping empty tokens.
  const canonical = trimmed.replace(/[a-z]+/g, text => text.toUpperCase())
  if (!canonical.startsWith('FREQ=')) return null
  const entries = new Map()
  for (const part of canonical.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) return { kind: 'custom', runsToday: null, days: null, detail: trimmed }
    const key = part.slice(0, eq)
    const value = part.slice(eq + 1)
    if (!key || !value || /\s/.test(key) || /\s/.test(value) || entries.has(key)) {
      return { kind: 'custom', runsToday: null, days: null, detail: trimmed }
    }
    entries.set(key, value)
  }
  const freq = entries.get('FREQ')
  const allowed = RRULE_KEYS_BY_FREQ[freq]
  if (!allowed) return { kind: 'custom', runsToday: null, days: null, detail: trimmed }
  for (const [key, value] of entries) {
    if (key === 'INTERVAL' && value === '1') continue
    if (!allowed.has(key)) return { kind: 'custom', runsToday: null, days: null, detail: trimmed }
  }
  if (entries.has('BYHOUR') && parseSingleInt(entries.get('BYHOUR'), 0, 23) === null) {
    return { kind: 'custom', runsToday: null, days: null, detail: trimmed }
  }
  if (entries.has('BYMINUTE') && parseSingleInt(entries.get('BYMINUTE'), 0, 59) === null) {
    return { kind: 'custom', runsToday: null, days: null, detail: trimmed }
  }
  if (freq === 'HOURLY') return { kind: 'hourly', runsToday: 24, days: null, detail: null }
  if (freq === 'DAILY') return { kind: 'daily', runsToday: 1, days: null, detail: null }
  const rawDays = (entries.get('BYDAY') || '').split(',')
  if (!rawDays.length || rawDays.some(d => !WEEKDAY_CODES.includes(d))) {
    return { kind: 'custom', runsToday: null, days: null, detail: trimmed }
  }
  const days = [...new Set(rawDays)]
  const { weekday } = datePartsInZone(now, timezone)
  return { kind: 'weekly', runsToday: days.includes(weekday) ? 1 : 0, days, detail: null }
}

function parseCronSchedule(schedule, now, timezone) {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const [min, hour, dom, month, dow] = fields
  if (dom !== '*' || month !== '*') return { kind: 'custom', runsToday: null, days: null, detail: schedule }
  if (parseSingleInt(min, 0, 59) === null) return { kind: 'custom', runsToday: null, days: null, detail: schedule }
  if (hour === '*' && dow === '*') return { kind: 'hourly', runsToday: 24, days: null, detail: null }
  const hours = parseIntList(hour, 0, 23)
  if (!hours) return { kind: 'custom', runsToday: null, days: null, detail: schedule }
  if (dow === '*') return { kind: 'daily', runsToday: hours.length, days: null, detail: null }
  const rawDays = dow.toUpperCase().split(',')
  const days = rawDays.map(tok => CRON_DOW_TO_CODE[tok])
  if (!days.length || days.some(d => !d)) return { kind: 'custom', runsToday: null, days: null, detail: schedule }
  const uniqueDays = [...new Set(days)]
  const { weekday } = datePartsInZone(now, timezone)
  return { kind: 'weekly', runsToday: uniqueDays.includes(weekday) ? hours.length : 0, days: uniqueDays, detail: null }
}

function parseDailyCadence(schedule, now, timezone = null, { onceEvent = null } = {}) {
  if (onceEvent === true) {
    return { kind: 'custom', runsToday: null, days: null, detail: schedule ? `event wait (${schedule})` : 'event wait' }
  }
  if (!schedule || typeof schedule !== 'string' || !schedule.trim()) {
    return { kind: 'custom', runsToday: null, days: null, detail: 'not known' }
  }
  const trimmed = schedule.trim()
  if (/^once by\b/i.test(trimmed) || onceEvent === false) {
    return { kind: 'custom', runsToday: null, days: null, detail: onceEvent === false ? `one-off (${trimmed})` : `not known (${trimmed})` }
  }
  const rrule = parseRruleSchedule(trimmed, now, timezone)
  if (rrule) return rrule
  const cron = parseCronSchedule(trimmed, now, timezone)
  if (cron) return cron
  return { kind: 'custom', runsToday: null, days: null, detail: trimmed }
}

// Summarize typical-day cadence opportunities and models per bot from cron.d
// mirrors (when enrolled) or shared enrollment defaults (before enrollment).
// Where the mirror does not have enough data, reports "not known" instead of
// guessing. Errors degrade only this summary and never fail overview().
export function dailySchedule({ bot, home, enrolled, paused, state = {}, jobs = [], settings = {}, now = new Date() }) {
  const preview = !enrolled
  if (!preview && paused) {
    const disabledCount = jobs.filter(j => j.ours).length
    return { preview: false, paused: true, groups: [], notToday: [], customSchedule: [], disabledCount, checkinDefault: null, error: null }
  }
  try {
    let sourceJobs
    let checkinDefault = null
    if (preview) {
      const agent = botAgentOf(home) || 'claude'
      const merged = { ...DEFAULTS, ...settings }
      const previewJobs = [
        ...SYSTEM_JOBS,
        ...UPKEEP_STATE_KEYS.filter(([, stateKey]) => state[stateKey]?.enabled !== false).map(([job]) => job),
      ]
      sourceJobs = previewJobs.map(job => {
        const spec = jobSpec(job, { bot, home, nodePath: '/usr/local/bin/node', settings: effectiveJobSettings(job, merged, { state, enrolled: false }), agent })
        return {
          key: job,
          enabled: true,
          schedule: spec.rrule,
          onceEvent: null,
          timezone: null,
          agent: null,
          model: spec.model,
          effort: spec.model ? spec.effort : null,
          launchSource: spec.model ? 'explicit' : 'bot-default',
        }
      })
      const checkinLaunch = launchFor(agent, merged, CHECKIN_JOB)
      checkinDefault = { agent: null, model: checkinLaunch.model, effort: checkinLaunch.effort, launchSource: checkinLaunch.model ? 'explicit' : 'bot-default' }
    } else {
      sourceJobs = jobs.filter(j => j.ours).map(j => ({
        key: j.key || j.name,
        enabled: j.enabled !== false,
        schedule: j.schedule,
        onceEvent: j.onceEvent ?? null,
        timezone: j.timezone ?? null,
        agent: j.agent ?? null,
        model: j.model ?? null,
        effort: j.effort ?? null,
        launchSource: j.launchSource || (j.agent || j.model || j.effort ? 'explicit' : 'unknown'),
      }))
    }

    const groupsMap = new Map()
    const notToday = []
    const customSchedule = []
    let disabledCount = 0

    for (const job of sourceJobs) {
      if (!preview && !job.enabled) {
        disabledCount++
        continue
      }
      const key = job.key || ''
      const type = key.startsWith('goal-checkin ') ? CHECKIN_JOB : key
      const cadence = parseDailyCadence(job.schedule, now, job.timezone, { onceEvent: job.onceEvent })
      const agent = job.agent ?? null
      const model = job.model ?? null
      const effort = job.effort ?? null
      const launchSource = job.launchSource || 'unknown'
      if (cadence.kind === 'custom') {
        customSchedule.push({ key, schedule: cadence.detail || job.schedule || 'not known', agent, model, effort, launchSource })
        continue
      }
      if (cadence.runsToday === 0) {
        notToday.push({ key, schedule: cadence.days?.length ? cadence.days.join(',') : (cadence.detail || job.schedule) })
        continue
      }
      const groupKey = `${launchSource}\0${agent ?? ''}\0${model ?? ''}\0${effort ?? ''}`
      if (!groupsMap.has(groupKey)) {
        groupsMap.set(groupKey, { agent, model, effort, launchSource, dailyRuns: 0, judgmentJobs: [], checkinJobs: [], readingJobs: [], deliveryRuns: 0, hourlyJobs: [], hourlyReadingJobs: [], hourlyOtherJobs: [] })
      }
      const g = groupsMap.get(groupKey)
      if (cadence.kind === 'hourly') {
        g.hourlyJobs.push(key)
        if (READING_JOBS.has(type)) g.hourlyReadingJobs.push(key)
        else g.hourlyOtherJobs.push(key)
      } else if (type === 'inbox-delivery') {
        g.deliveryRuns += cadence.runsToday
      } else if (type === CHECKIN_JOB) {
        g.checkinJobs.push(key)
        g.dailyRuns += cadence.runsToday
      } else if (READING_JOBS.has(type)) {
        g.readingJobs.push(key)
        g.dailyRuns += cadence.runsToday
      } else if (JUDGMENT_JOBS.has(type)) {
        g.judgmentJobs.push(key)
        g.dailyRuns += cadence.runsToday
      } else {
        g.judgmentJobs.push(key)
        g.dailyRuns += cadence.runsToday
      }
    }

    const groups = [...groupsMap.values()].sort((a, b) => {
      if (b.dailyRuns !== a.dailyRuns) return b.dailyRuns - a.dailyRuns
      if (b.hourlyJobs.length !== a.hourlyJobs.length) return b.hourlyJobs.length - a.hourlyJobs.length
      if (a.launchSource !== b.launchSource) return a.launchSource === 'unknown' ? 1 : b.launchSource === 'unknown' ? -1 : 0
      return String(a.model || a.agent || '').localeCompare(String(b.model || b.agent || ''))
    })

    return {
      preview,
      paused: false,
      groups,
      notToday,
      customSchedule,
      disabledCount,
      checkinDefault,
      error: null,
    }
  } catch (err) {
    return {
      preview,
      paused: false,
      groups: [],
      notToday: [],
      customSchedule: [],
      disabledCount: 0,
      checkinDefault: null,
      error: err?.message || String(err),
    }
  }
}

export function botOverview(bot, { env = process.env, now = new Date(), expectedRuntime = null, settings = {} } = {}) {
  let home
  try {
    home = botHome(bot, env)
  } catch (err) {
    return { bot, ok: false, error: err.message, awaiting: 0 }
  }
  const botJson = readJson(join(home, 'bot.json'), null)
  if (!botJson) return { bot, ok: false, error: 'no bot home on this host', awaiting: 0 }
  const enrolled = existsSync(join(home, 'mind', 'VERSION'))
  let state = { paused: false, lastMessageDate: null }
  try {
    if (existsSync(join(home, 'mind', 'state'))) state = readState(home, env)
  } catch {}
  const latest = readText(join(home, 'dreams', 'alignment', 'latest.md'), null)
  const dreamDate = latest ? (/copy of (\d{4}-\d{2}-\d{2})\.md/.exec(latest) || [])[1] || null : null
  let leads = []
  let goals = []
  try {
    leads = readPanelLeads(home, env, now).filter((l) => l.open)
    goals = readGoals(home, env).filter((g) => (['active', 'paused'].includes(g.status) || g.completion || g.openChildren?.length))
  } catch {}
  const proposals = pendingProposals(home)
  const decisions = Object.values(state.inbox || {}).filter(e => ['pending', 'delivered'].includes(e.status) && e.kind !== 'forget' && e.source?.kind !== 'forget' && !['lead', 'proposal'].includes(e.source?.kind))
    .map(e => ({ id: e.id, kind: e.kind, title: e.subject, status: e.ideaHeld ? 'held' : e.status, item: e.item || null, snoozeUntil: e.snoozeUntil || null }))
  const awaiting = leads.filter(l => !l.snoozed).length + proposals.length + goals.filter((g) => g.noItem).length + decisions.filter(e => e.status === 'pending' && (!e.snoozeUntil || e.snoozeUntil <= now.getTime())).length
  const jobs = jobsWithRuns(home, env)
  return {
    bot,
    ok: true,
    enrolled,
    paused: state.paused === true,
    version: (readText(join(home, 'mind', 'VERSION'), '') || '').trim() || null,
    expectedRuntime,
    jobModelWarning: state.jobModelWarning || null,
    memoryUpkeepWarning: state.memoryUpkeepError || null,
    feed: feedPage(home, {}, env, now),
    ideasUpkeepWarning: state.ideasUpkeepError || null,
    relationshipUpkeepWarning: state.relationshipUpkeepError || null,
    deliveryJobMissing: enrolled && !jobs.some(j => j.key === 'inbox-delivery'),
    runtimeCompatible: enrolled && expectedRuntime ? readText(join(home, 'mind/VERSION'), '').trim() === expectedRuntime : null,
    dream: latest ? { date: dreamDate, markdown: cap(latest.replace(/^<!--.*-->\n/, '')) } : null,
    studying: cap(readText(join(home, 'goals', 'STUDYING.md'), null)),
    leads,
    goals,
    proposals,
    decisions,
    jobs,
    dailySchedule: dailySchedule({ bot, home, enrolled, paused: state.paused === true, state, jobs, settings, now }),
    lastRuns: lastRuns(home),
    messagedToday: deliveryCount(home, state, now) > 0,
    ordinaryDelivery: { ...deliveryPolicy(state), sent: deliveryCount(home, state, now) },
    awaiting,
  }
}

export function overview(bots, opts = {}) {
  const list = bots.map((b) => botOverview(b, opts))
  return { bots: list, awaiting: list.reduce((n, b) => n + (b.awaiting || 0), 0), at: (opts.now || new Date()).getTime() }
}

// The status bar item for an overview (R28).
export function statusFor(o) {
  const n = o.awaiting
  const per = o.bots.filter((b) => b.awaiting).map((b) => `${b.bot}: ${b.awaiting}`)
  return {
    id: 'awaiting',
    text: n ? `Mind ${n}` : 'Mind',
    tone: n ? 'accent' : 'neutral',
    tooltip: n ? `orca-goals: ${n} awaiting you on this host (${per.join(', ')})` : 'orca-goals: nothing awaiting you on this host',
  }
}
