// Pure formatting and grouping helpers for the Background mind panel.
import type { Tone } from 'orca'
import type { BotView, Goal, Job, LastRunRef } from './protocol'

export type FormattedVersion = {
  display: string
  full: string
  hash: string | null
}

export type FormattedStatus = {
  label: string
  tone: Tone
  code: string
}

export type FormattedJobRun = {
  statusLabel: string
  statusTone: Tone
  relativeTime: string | null
  tooltip: string
  reasonPreview: string | null
  rawCode: string | null
  reportOnly: boolean
  historyError: string | null
}

export type HistoryRunRef = {
  status: string | null
  at: string | number | null
  finishedAt?: string | number | null
  error?: string | null
}

export type FormattedDelivery = {
  summary: string
  quotaLine: string
  hoursLine: string
}

const JOB_LABELS: Record<string, string> = {
  dream: 'Dream',
  study: 'Study',
  'skill-review': 'Skill review',
  ideas: 'Ideas',
  'inbox-delivery': 'Inbox delivery',
  'memory-upkeep': 'Memory upkeep',
  relationships: 'Relationships',
}

const JOB_ORDER: Record<string, number> = {
  dream: 0,
  study: 1,
  'skill-review': 2,
  ideas: 3,
  'inbox-delivery': 4,
  'memory-upkeep': 5,
  relationships: 6,
}

const STATUS_MAP: Record<string, { label: string; tone: Tone }> = {
  ok: { label: 'OK', tone: 'success' },
  completed: { label: 'OK', tone: 'success' },
  succeeded: { label: 'OK', tone: 'success' },
  success: { label: 'OK', tone: 'success' },
  no_change: { label: 'No change', tone: 'neutral' },
  quiet_skip: { label: 'No work due', tone: 'neutral' },
  unread_backlog: { label: 'Waiting on unread backlog', tone: 'warning' },
  prechecking: { label: 'Checking inputs', tone: 'accent' },
  awaiting_report: { label: 'Running', tone: 'accent' },
  superseded: { label: 'Replaced by newer run', tone: 'neutral' },
  blocked: { label: 'Blocked', tone: 'warning' },
  history_gap: { label: 'Partial history', tone: 'warning' },
  source_failure: { label: 'Source error', tone: 'danger' },
  missing_report: { label: 'Missing report', tone: 'warning' },
  failed_run: { label: 'Failed', tone: 'danger' },
  failed: { label: 'Failed', tone: 'danger' },
  dispatch_failed: { label: 'Failed to start', tone: 'danger' },
  failed_precheck: { label: 'Precheck failed', tone: 'danger' },
  consent_failure: { label: 'Needs approval', tone: 'warning' },
  timeout: { label: 'Timed out', tone: 'danger' },
  timed_out: { label: 'Timed out', tone: 'danger' },
  unknown_skip: { label: 'Skipped', tone: 'neutral' },
  skipped_precheck: { label: 'Skipped', tone: 'neutral' },
}

const FEED_KIND_LABELS: Record<string, string> = {
  all: 'All',
  idea: 'Idea',
  research: 'Research',
  reflection: 'Reflection',
  outcome: 'Outcome',
  delivery: 'Delivery',
}

const FEED_STATUS_LABELS: Record<string, string> = {
  pending: 'Waiting',
  delivered: 'Delivered',
  held: 'Held',
  accepted: 'Accepted',
  dismissed: 'Dismissed',
  deferred: 'Deferred',
}

const DECISION_KIND_LABELS: Record<string, string> = {
  repair: 'Repair',
  idea: 'Idea',
  lead: 'Lead',
  proposal: 'Proposal',
  retirement: 'Goal review',
  action: 'Action',
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function capitalize(text: string): string {
  const s = text.trim()
  return s ? s[0].toUpperCase() + s.slice(1) : ''
}

export function shortLine(text: string | null | undefined, max = 96): string {
  return String(text ?? '').trim().split(/\r?\n/, 1)[0].slice(0, max)
}

export function formatVersion(raw: string | null | undefined): FormattedVersion | null {
  const clean = String(raw ?? '').trim()
  if (!clean) return null
  const withoutV = clean.replace(/^[vV]/, '')
  const plus = withoutV.indexOf('+')
  const base = (plus >= 0 ? withoutV.slice(0, plus) : withoutV).trim()
  const hash = plus >= 0 ? withoutV.slice(plus + 1).trim() || null : null
  const display = base ? `v${base}` : clean
  const full = hash ? `${display}+${hash}` : display
  return { display, full, hash }
}

export function formatDateYmd(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function formatDateTime(ms: number): string {
  const d = new Date(ms)
  return `${formatDateYmd(ms)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatExactDateTime(ms: number): string {
  const d = new Date(ms)
  const base = formatDateTime(ms)
  return d.getSeconds() ? `${base}:${pad2(d.getSeconds())}` : base
}

export function formatRelativeTime(at: number | string | null | undefined, nowMs: number = Date.now()): string | null {
  if (at === null || at === undefined || at === '') return null
  if (typeof at === 'string') {
    const trimmed = at.trim()
    const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
    if (ymd) {
      const target = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])).getTime()
      const nowDate = new Date(nowMs)
      const today = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()
      const days = Math.round((today - target) / 86_400_000)
      if (days === 0) return 'today'
      if (days >= 1 && days < 30) return `${days} d ago`
      return trimmed
    }
  }
  const ms = typeof at === 'number' ? at : Date.parse(at)
  if (!Number.isFinite(ms) || ms <= 0) return null
  const diff = nowMs - ms
  if (diff < 0) {
    const ahead = -diff
    if (ahead < 1_000) return 'just now'
    if (ahead < 60_000) return 'in <1 m'
    if (ahead < 3_600_000) return `in ${Math.max(1, Math.round(ahead / 60_000))} m`
    if (ahead < 86_400_000) return `in ${Math.max(1, Math.round(ahead / 3_600_000))} h`
    if (ahead < 30 * 86_400_000) return `in ${Math.max(1, Math.round(ahead / 86_400_000))} d`
    return formatDateYmd(ms)
  }
  if (diff < 60_000) return 'just now'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} d ago`
  return formatDateYmd(ms)
}

export function formatTimestampWithRelative(
  at: number | string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (at === null || at === undefined) return null
  if (typeof at === 'string') {
    const trimmed = at.trim()
    if (!trimmed) return null
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const rel = formatRelativeTime(trimmed, nowMs)
      return rel && rel !== trimmed ? `${trimmed} (${rel})` : trimmed
    }
    const ms = Date.parse(trimmed)
    if (!Number.isFinite(ms) || ms <= 0) return trimmed
    const exact = formatExactDateTime(ms)
    const rel = formatRelativeTime(ms, nowMs)
    return rel && rel !== formatDateYmd(ms) ? `${exact} (${rel})` : exact
  }
  if (!Number.isFinite(at) || at <= 0) return null
  const exact = formatExactDateTime(at)
  const rel = formatRelativeTime(at, nowMs)
  return rel && rel !== formatDateYmd(at) ? `${exact} (${rel})` : exact
}

export function formatExactNextRun(nextRun: string | number | null | undefined, nowMs: number = Date.now()): string {
  return formatTimestampWithRelative(nextRun, nowMs) ?? 'Unavailable'
}

export function formatJobStatus(code: string | null | undefined): FormattedStatus {
  const raw = String(code ?? '').trim()
  if (!raw) return { label: 'Not run yet', tone: 'neutral', code: '' }
  const normalized = raw.toLowerCase()
  const mapped = Object.prototype.hasOwnProperty.call(STATUS_MAP, normalized) ? STATUS_MAP[normalized] : null
  if (mapped) return { label: mapped.label, tone: mapped.tone, code: raw }
  const fallback = capitalize(raw.replace(/[_-]+/g, ' '))
  return { label: fallback, tone: 'neutral', code: raw }
}

export function formatRunRecordStatus(code: string | null | undefined): FormattedStatus {
  const raw = String(code ?? '').trim()
  if (!raw) return { label: 'Unknown', tone: 'neutral', code: '' }
  return formatJobStatus(raw)
}

function jobKeyOf(job: { name: string; key?: string | null; ours?: boolean }): string {
  if (job.key) return job.key.trim()
  const stripped = job.name.replace(/^orca-goals:\s*/i, '').trim()
  return stripped
}

export function formatJobName(job: { name: string; key?: string | null; ours?: boolean }): string {
  const isOurs = job.ours === true || /^orca-goals:/i.test(job.name)
  if (!isOurs) return job.name
  const key = jobKeyOf(job)
  if (Object.prototype.hasOwnProperty.call(JOB_LABELS, key)) return JOB_LABELS[key]
  if (key.startsWith('goal-checkin ')) {
    const slug = key.slice('goal-checkin '.length).trim()
    return slug ? `Goal check-in: ${slug}` : 'Goal check-in'
  }
  return capitalize(key.replace(/[-_]+/g, ' ')) || job.name
}

export function groupJobs<T extends Pick<Job, 'name' | 'key' | 'ours'>>(jobs: readonly T[]): {
  pluginJobs: T[]
  otherJobs: T[]
} {
  const pluginJobs: T[] = []
  const otherJobs: T[] = []
  for (const job of jobs) {
    if (job.ours) pluginJobs.push(job)
    else otherJobs.push(job)
  }
  const rank = (job: T): [number, string] => {
    const key = jobKeyOf(job)
    if (Object.prototype.hasOwnProperty.call(JOB_ORDER, key)) return [JOB_ORDER[key], key]
    if (key.startsWith('goal-checkin ')) return [100, key]
    return [200, key]
  }
  pluginJobs.sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    return ra[0] - rb[0] || ra[1].localeCompare(rb[1])
  })
  return { pluginJobs, otherJobs }
}

export function formatJobRunSummary(
  job: Pick<Job, 'ours' | 'health' | 'historyError'>,
  run?: LastRunRef | null,
  nowMs: number = Date.now(),
  latestHistory?: HistoryRunRef | null,
): FormattedJobRun {
  const historyError = job.historyError ? shortLine(job.historyError) : null
  const historyNote = historyError ? `History unavailable: ${historyError}.` : ''

  if (job.health) {
    const status = formatJobStatus(job.health.status)
    const at = job.health.finished ?? job.health.started
    const relativeTime = at !== undefined
      ? formatRelativeTime(at, nowMs)
      : run?.date
        ? formatRelativeTime(run.date, nowMs)
        : null
    const stamp = at !== undefined ? formatDateTime(at) : run?.date ?? null
    const reasonPreview = shortLine(job.health.reason) || null
    const retries = job.health.retries ? `${job.health.retries} tool retries` : null
    const parts = [
      `Status code: ${status.code}${stamp ? ` (${stamp})` : ''}`,
      reasonPreview,
      retries,
      historyNote || null,
    ].filter(Boolean)
    return {
      statusLabel: status.label,
      statusTone: status.tone,
      relativeTime,
      tooltip: parts.join('. '),
      reasonPreview,
      rawCode: status.code,
      reportOnly: false,
      historyError,
    }
  }

  if (latestHistory) {
    const status = formatRunRecordStatus(latestHistory.status)
    const at = latestHistory.finishedAt ?? latestHistory.at
    const relativeTime = formatRelativeTime(at, nowMs)
    const stamp = at !== null && at !== undefined
      ? (typeof at === 'number' && Number.isFinite(at) && at > 0 ? formatDateTime(at) : String(at).trim() || null)
      : null
    const reasonPreview = shortLine(latestHistory.error) || null
    const codeText = status.code || 'unknown'
    const parts = [
      `Status code: ${codeText}${stamp ? ` (${stamp}, Orca history)` : ' (Orca history)'}`,
      reasonPreview,
      historyNote || null,
    ].filter(Boolean)
    return {
      statusLabel: status.label,
      statusTone: status.tone,
      relativeTime,
      tooltip: parts.join('. '),
      reasonPreview,
      rawCode: status.code || null,
      reportOnly: false,
      historyError,
    }
  }

  if (run) {
    const status = formatJobStatus(run.status)
    const relativeTime = formatRelativeTime(run.date, nowMs)
    const parts = [
      `Status code: ${status.code} (${run.date}, report only)`,
      historyNote || null,
    ].filter(Boolean)
    return {
      statusLabel: status.label,
      statusTone: status.tone,
      relativeTime,
      tooltip: parts.join('. '),
      reasonPreview: null,
      rawCode: status.code,
      reportOnly: true,
      historyError,
    }
  }

  if (historyError) {
    return {
      statusLabel: 'History unavailable',
      statusTone: 'warning',
      relativeTime: null,
      tooltip: historyNote,
      reasonPreview: null,
      rawCode: null,
      reportOnly: false,
      historyError,
    }
  }

  return {
    statusLabel: job.ours ? 'Not run yet' : 'No run data',
    statusTone: 'neutral',
    relativeTime: null,
    tooltip: job.ours ? 'No runs recorded yet.' : 'Managed outside Goals for Orca.',
    reasonPreview: null,
    rawCode: null,
    reportOnly: false,
    historyError: null,
  }
}

export function formatDeliverySummary(
  delivery: BotView['ordinaryDelivery'] | null | undefined,
): FormattedDelivery | null {
  if (!delivery) return null
  const hoursLine = `${delivery.start} to ${delivery.end} (${delivery.timezone})`
  if (delivery.limit === 0) {
    const sent = Math.max(0, delivery.sent)
    const postNoun = sent === 1 ? 'post' : 'posts'
    return {
      summary: sent > 0
        ? `Ordinary posts paused (${sent} sent today)`
        : 'Ordinary posts paused',
      quotaLine: `${sent} ordinary ${postNoun} sent today; daily limit is 0 (retirement questions and approvals still work)`,
      hoursLine,
    }
  }
  const noun = delivery.limit === 1 ? 'post' : 'posts'
  return {
    summary: `${delivery.sent} of ${delivery.limit} ordinary ${noun} today`,
    quotaLine: `${delivery.sent} of ${delivery.limit} ordinary ${noun} sent today (excludes retirement questions and approvals)`,
    hoursLine,
  }
}

export function formatGoalItem(item: string | null | undefined): string {
  const clean = String(item ?? '').trim()
  return clean ? `Item ${clean}` : 'No setup review'
}

export function formatGoalStatus(goal: Pick<Goal, 'status' | 'completion' | 'blocked' | 'checkin' | 'muted'>): string {
  let base: string
  if (goal.completion) base = 'Completed'
  else if (goal.status === 'paused') base = 'Paused, schedule saved'
  else if (goal.blocked) base = `${capitalize(goal.status)}, blocked`
  else if (goal.checkin) base = `${capitalize(goal.status)}, check-ins on`
  else base = capitalize(goal.status)
  return goal.muted ? `${base}, muted` : base
}

export function formatFeedKind(kind: string): string {
  const key = kind.trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(FEED_KIND_LABELS, key) ? FEED_KIND_LABELS[key] : capitalize(key)
}

export function formatFeedStatus(status: string): string {
  const key = status.trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(FEED_STATUS_LABELS, key) ? FEED_STATUS_LABELS[key] : capitalize(key.replace(/[_-]+/g, ' '))
}

export function formatDecisionKind(kind: string): string {
  const key = kind.trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(DECISION_KIND_LABELS, key) ? DECISION_KIND_LABELS[key] : capitalize(key.replace(/[_-]+/g, ' '))
}

// Bots waiting out a failure or a held model change say when the automatic
// retry comes; only the others are being applied now.
export function waitingText(waiting: BotView[], applying: boolean, nowMs: number): string {
  const retrying = waiting.filter(b => typeof b.applyRetryAt === 'number')
  const fresh = waiting.filter(b => typeof b.applyRetryAt !== 'number')
  const parts: string[] = []
  if (fresh.length) parts.push(`${fresh.map(b => b.bot).join(', ')}: ${applying ? 'applying now.' : 'they apply automatically in a moment, or press Apply settings.'}`)
  const failed = fresh.filter(b => b.applyError)
  if (failed.length) parts.push(`Last try failed: ${failed.map(b => `${b.bot}: ${b.applyError}`).join('; ')}`)
  for (const b of retrying) {
    const minutes = Math.max(1, Math.ceil(((b.applyRetryAt as number) - nowMs) / 60000))
    const why = b.applyWaiting ? `Waiting: ${b.applyWaiting}` : b.applyError ? `Last try failed: ${b.applyError}` : 'Last try did not finish.'
    parts.push(`${b.bot}: ${why} Automatic retry in about ${minutes} min, or press Apply settings.`)
  }
  return parts.join(' ')
}
