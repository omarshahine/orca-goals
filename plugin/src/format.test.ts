// Unit tests for panel formatting and grouping helpers.
import { assert, test } from 'orca/testing'
import {
  formatDecisionKind,
  formatDeliverySummary,
  formatExactNextRun,
  formatFeedKind,
  formatFeedStatus,
  formatGoalItem,
  formatGoalStatus,
  formatJobName,
  formatJobRunSummary,
  formatJobStatus,
  formatRelativeTime,
  formatRunRecordStatus,
  formatTimestampWithRelative,
  formatVersion,
  groupJobs,
} from './format'

test('formatVersion separates short version from build hash', () => {
  const hash = '0'.repeat(64)
  assert.deepEqual(formatVersion(`1.2.14+${hash}`), {
    display: 'v1.2.14',
    full: `v1.2.14+${hash}`,
    hash,
  })
  assert.deepEqual(formatVersion('v0.2.0'), {
    display: 'v0.2.0',
    full: 'v0.2.0',
    hash: null,
  })
  assert.equal(formatVersion(''), null)
  assert.equal(formatVersion(null), null)
})

test('formatRelativeTime formats past, future and date-only stamps', () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  assert.equal(formatRelativeTime(now - 20_000, now), 'just now')
  assert.equal(formatRelativeTime(now - 15 * 60_000, now), '15 m ago')
  assert.equal(formatRelativeTime(now - 2 * 3_600_000, now), '2 h ago')
  assert.equal(formatRelativeTime(now - 3 * 86_400_000, now), '3 d ago')
  assert.equal(formatRelativeTime(now - 45 * 86_400_000, now), '2026-10-25')
  assert.equal(formatRelativeTime(now + 2 * 3_600_000, now), 'in 2 h')
  assert.equal(formatRelativeTime(now + 40_000, now), 'in <1 m')
  assert.equal(formatRelativeTime(now + 500, now), 'just now')
  assert.equal(formatRelativeTime('2026-12-09', now), 'today')
  assert.equal(formatRelativeTime('2026-12-08', now), '1 d ago')
  assert.equal(formatRelativeTime('2026-12-04', now), '5 d ago')
  assert.equal(formatRelativeTime('2026-10-01', now), '2026-10-01')
  assert.equal(formatRelativeTime(null, now), null)
})

test('formatExactNextRun and formatTimestampWithRelative keep exact timestamps alongside relative labels', () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  assert.equal(formatExactNextRun(null, now), 'Unavailable')
  assert.equal(formatExactNextRun('', now), 'Unavailable')
  assert.equal(formatExactNextRun('2026-12-09T18:00:00', now), '2026-12-09 18:00 (in 2 h)')
  assert.equal(formatExactNextRun('2026-12-09T16:00:40', now), '2026-12-09 16:00:40 (in <1 m)')
  assert.equal(formatExactNextRun('tomorrow morning', now), 'tomorrow morning')
  assert.equal(formatTimestampWithRelative(now - 2 * 3_600_000, now), '2026-12-09 14:00 (2 h ago)')
  assert.equal(formatTimestampWithRelative('2026-12-08', now), '2026-12-08 (1 d ago)')
  assert.equal(formatTimestampWithRelative('2026-10-01', now), '2026-10-01')
  assert.equal(formatTimestampWithRelative(null, now), null)
})

test('formatJobStatus and formatRunRecordStatus distinguish missing runs from unknown recorded status', () => {
  assert.deepEqual(formatJobStatus('ok'), { label: 'OK', tone: 'success', code: 'ok' })
  assert.deepEqual(formatJobStatus('completed'), { label: 'OK', tone: 'success', code: 'completed' })
  assert.deepEqual(formatJobStatus('no_change'), { label: 'No change', tone: 'neutral', code: 'no_change' })
  assert.deepEqual(formatJobStatus('unread_backlog'), { label: 'Waiting on unread backlog', tone: 'warning', code: 'unread_backlog' })
  assert.deepEqual(formatJobStatus('quiet_skip'), { label: 'No work due', tone: 'neutral', code: 'quiet_skip' })
  assert.deepEqual(formatJobStatus('missing_report'), { label: 'Missing report', tone: 'warning', code: 'missing_report' })
  assert.deepEqual(formatJobStatus('failed_run'), { label: 'Failed', tone: 'danger', code: 'failed_run' })
  assert.deepEqual(formatJobStatus('timeout'), { label: 'Timed out', tone: 'danger', code: 'timeout' })
  assert.deepEqual(formatJobStatus('custom_code'), { label: 'Custom code', tone: 'neutral', code: 'custom_code' })
  assert.deepEqual(formatJobStatus(null), { label: 'Not run yet', tone: 'neutral', code: '' })
  assert.deepEqual(formatRunRecordStatus(null), { label: 'Unknown', tone: 'neutral', code: '' })
  assert.deepEqual(formatRunRecordStatus(''), { label: 'Unknown', tone: 'neutral', code: '' })
  assert.deepEqual(formatRunRecordStatus('completed'), { label: 'OK', tone: 'success', code: 'completed' })
})

test('formatJobName strips orca-goals prefix and preserves external names', () => {
  assert.equal(formatJobName({ name: 'orca-goals: dream', key: 'dream', ours: true }), 'Dream')
  assert.equal(formatJobName({ name: 'orca-goals: skill-review', key: 'skill-review', ours: true }), 'Skill review')
  assert.equal(formatJobName({ name: 'orca-goals: memory-upkeep', key: 'memory-upkeep', ours: true }), 'Memory upkeep')
  assert.equal(formatJobName({ name: 'orca-goals: inbox-delivery', key: 'inbox-delivery', ours: true }), 'Inbox delivery')
  assert.equal(formatJobName({ name: 'orca-goals: goal-checkin learn-swift-6', key: 'goal-checkin learn-swift-6', ours: true }), 'Goal check-in: learn-swift-6')
  assert.equal(formatJobName({ name: 'Weekly tidy', ours: false }), 'Weekly tidy')
})

test('groupJobs separates plugin jobs in stable order from other automations', () => {
  const mixed = [
    { id: 'o1', name: 'Weekly tidy', ours: false },
    { id: 'p3', name: 'orca-goals: relationships', key: 'relationships', ours: true },
    { id: 'p4', name: 'orca-goals: goal-checkin beta', key: 'goal-checkin beta', ours: true },
    { id: 'p1', name: 'orca-goals: dream', key: 'dream', ours: true },
    { id: 'o2', name: 'Backup sync', ours: false },
    { id: 'p5', name: 'orca-goals: goal-checkin alpha', key: 'goal-checkin alpha', ours: true },
    { id: 'p2', name: 'orca-goals: ideas', key: 'ideas', ours: true },
  ]
  const { pluginJobs, otherJobs } = groupJobs(mixed)
  assert.deepEqual(pluginJobs.map(j => j.id), ['p1', 'p2', 'p3', 'p5', 'p4'])
  assert.deepEqual(otherJobs.map(j => j.id), ['o1', 'o2'])
})

test('formatJobRunSummary formats status, relative time, tooltip and bounds reasons', () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  const finished = now - 2 * 3_600_000
  const backlog = formatJobRunSummary(
    { ours: true, health: { status: 'unread_backlog', finished, reason: 'Unread input remains.\nHidden second line.' } },
    null,
    now,
  )
  assert.equal(backlog.statusLabel, 'Waiting on unread backlog')
  assert.equal(backlog.statusTone, 'warning')
  assert.equal(backlog.relativeTime, '2 h ago')
  assert.match(backlog.tooltip, /Status code: unread_backlog/)
  assert.match(backlog.tooltip, /Unread input remains\./)
  assert.ok(!backlog.tooltip.includes('Hidden second line'))

  const reportOnly = formatJobRunSummary(
    { ours: true },
    { date: '2026-12-07', status: 'ok', file: 'mind/reports/2026-12-07-dream.md' },
    now,
  )
  assert.equal(reportOnly.statusLabel, 'OK')
  assert.equal(reportOnly.relativeTime, '2 d ago')
  assert.match(reportOnly.tooltip, /report only/)

  const fromHistory = formatJobRunSummary(
    { ours: true, health: null },
    null,
    now,
    { status: 'failed', at: now - 3_600_000, error: 'Model rejected' },
  )
  assert.equal(fromHistory.statusLabel, 'Failed')
  assert.equal(fromHistory.statusTone, 'danger')
  assert.equal(fromHistory.relativeTime, '1 h ago')
  assert.equal(fromHistory.reasonPreview, 'Model rejected')
  assert.match(fromHistory.tooltip, /Orca history/)

  const unknownHistory = formatJobRunSummary(
    { ours: true, health: null },
    null,
    now,
    { status: null, at: now - 3_600_000, error: null },
  )
  assert.equal(unknownHistory.statusLabel, 'Unknown')
  assert.match(unknownHistory.tooltip, /Status code: unknown.*Orca history/)

  const empty = formatJobRunSummary({ ours: true }, null, now)
  assert.equal(empty.statusLabel, 'Not run yet')
  assert.equal(empty.relativeTime, null)
})

test('formatDeliverySummary scopes quota and paused state to ordinary posts', () => {
  assert.deepEqual(
    formatDeliverySummary({ sent: 1, limit: 1, start: '08:00', end: '20:00', timezone: 'UTC' }),
    {
      summary: '1 of 1 ordinary post today',
      quotaLine: '1 of 1 ordinary post sent today (excludes retirement questions and approvals)',
      hoursLine: '08:00 to 20:00 (UTC)',
    },
  )
  assert.deepEqual(
    formatDeliverySummary({ sent: 0, limit: 2, start: '08:00', end: '20:00', timezone: 'UTC' }),
    {
      summary: '0 of 2 ordinary posts today',
      quotaLine: '0 of 2 ordinary posts sent today (excludes retirement questions and approvals)',
      hoursLine: '08:00 to 20:00 (UTC)',
    },
  )
  assert.deepEqual(
    formatDeliverySummary({ sent: 0, limit: 0, start: '08:00', end: '20:00', timezone: 'UTC' }),
    {
      summary: 'Ordinary posts paused',
      quotaLine: '0 ordinary posts sent today; daily limit is 0 (retirement questions and approvals still work)',
      hoursLine: '08:00 to 20:00 (UTC)',
    },
  )
  assert.deepEqual(
    formatDeliverySummary({ sent: 1, limit: 0, start: '08:00', end: '20:00', timezone: 'UTC' }),
    {
      summary: 'Ordinary posts paused (1 sent today)',
      quotaLine: '1 ordinary post sent today; daily limit is 0 (retirement questions and approvals still work)',
      hoursLine: '08:00 to 20:00 (UTC)',
    },
  )
  assert.equal(formatDeliverySummary(null), null)
})

test('formatGoalItem, formatGoalStatus, and feed/decision labels use plain words', () => {
  assert.equal(formatGoalItem('120'), 'Item 120')
  assert.equal(formatGoalItem(null), 'No setup review')
  assert.equal(formatGoalStatus({ status: 'active', checkin: 'FREQ=DAILY', completion: null, blocked: null, muted: false }), 'Active, check-ins on')
  assert.equal(formatGoalStatus({ status: 'paused', checkin: 'FREQ=DAILY', completion: null, blocked: null, muted: false }), 'Paused, schedule saved')
  assert.equal(formatGoalStatus({ status: 'active', checkin: null, completion: null, blocked: 'waiting', muted: true }), 'Active, blocked, muted')
  assert.equal(formatGoalStatus({ status: 'closed', checkin: null, completion: { outcome: 'Done', at: '2026-12-05' }, blocked: null, muted: false }), 'Completed')
  assert.equal(formatFeedKind('idea'), 'Idea')
  assert.equal(formatFeedStatus('pending'), 'Waiting')
  assert.equal(formatDecisionKind('repair'), 'Repair')
})
