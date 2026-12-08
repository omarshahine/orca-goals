// Synthetic panel data for checks and tests. No real bot content.
import type { BotView, Overview } from './protocol'

const base = (bot: string): BotView => ({
  bot,
  ok: true,
  enrolled: true,
  paused: false,
  version: '0.2.0',
  dream: null,
  studying: null,
  leads: [],
  goals: [],
  proposals: [],
  jobs: [],
  lastRuns: {},
  messagedToday: false,
  awaiting: 0
})

const jobs = [
  { id: 'auto-1', name: 'orca-goals: dream', enabled: true, schedule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=0', nextRun: null, ours: true },
  { id: 'auto-4', name: 'orca-goals: study', enabled: true, schedule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=30', nextRun: null, ours: true },
  { id: 'auto-2', name: 'orca-goals: skill-review', enabled: true, schedule: 'FREQ=WEEKLY;BYDAY=SU;BYHOUR=5;BYMINUTE=0', nextRun: null, ours: true },
  { id: 'auto-3', name: 'Weekly tidy', enabled: true, schedule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', nextRun: null, ours: false }
]

export const emptyBot: Overview = {
  bots: [{
    ...base('Testbot'),
    enrolled: false,
    version: null,
    dailySchedule: {
      preview: true,
      paused: false,
      groups: [
        { agent: null, model: 'claude-opus-5-5', effort: 'high', launchSource: 'explicit', dailyRuns: 4, judgmentJobs: ['dream', 'study', 'skill-review', 'ideas'], checkinJobs: [], readingJobs: [], deliveryRuns: 0, hourlyJobs: [], hourlyReadingJobs: [], hourlyOtherJobs: [] },
        { agent: null, model: 'claude-sonnet-5-5', effort: 'medium', launchSource: 'explicit', dailyRuns: 0, judgmentJobs: [], checkinJobs: [], readingJobs: [], deliveryRuns: 0, hourlyJobs: ['memory-upkeep', 'relationships'], hourlyReadingJobs: ['memory-upkeep', 'relationships'], hourlyOtherJobs: [] }
      ],
      notToday: [],
      customSchedule: [{ key: 'inbox-delivery', schedule: 'FREQ=DAILY;BYHOUR=8,16;BYMINUTE=5', agent: null, model: 'claude-sonnet-5-5', effort: 'medium', launchSource: 'explicit' }],
      disabledCount: 0,
      checkinDefault: { agent: null, model: 'claude-opus-5-5', effort: 'high', launchSource: 'explicit' },
      error: null
    }
  }],
  awaiting: 0,
  at: 0
}

export const unhealthyBot: Overview = {
  bots: [{
    ...base('Testbot'),
    version: '0.4.1',
    expectedRuntime: '1.0.0+example',
    runtimeCompatible: false,
    runtimeError: 'Interrupted copy',
    jobModelWarning: 'Job model update failed: synthetic CLI failure',
    jobs: [{ ...jobs[0], health: { status: 'missing_report', reason: 'Automation finished without run_report' } }]
  }],
  awaiting: 0,
  at: 0
}

export const pendingBot: Overview = {
  bots: [
    {
      ...base('Testbot'),
      dream: { date: '2026-11-29', markdown: '## Portrait of the owner\n\n- Prefers short answers. [chat:c1 2026-11-28]\n' },
      studying: '# Studying\n\n## Example topic\n\n- band: learning\n',
      leads: [{ id: 'learning-an-example-language', title: 'Learning an example language', status: 'open', confidence: 'medium', open: true }],
      goals: [
        { slug: 'ship-example', title: 'Ship the example', status: 'active', kind: 'project', item: '12', itemStatus: null, checkpoint: 'Through week 2', checkin: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0', noItem: false },
        { slug: 'read-more', title: 'Read more', status: 'active', kind: 'learning', item: null, itemStatus: null, checkpoint: null, noItem: true }
      ],
      proposals: [{ path: 'proposals/skills/weekly-summary', kind: 'skill', title: 'weekly-summary', date: '2026-11-29' }],
      jobs: [
        ...jobs.map((j) => (j.name === 'orca-goals: dream' ? { ...j, key: 'dream', model: 'claude-opus-5-5', effort: 'high', lastRun: { date: '2026-11-29', status: 'ok', file: 'mind/reports/2026-11-29-dream.md' } } : j)),
        {
          id: 'auto-5',
          name: 'orca-goals: goal-checkin learn-swift-6',
          key: 'goal-checkin learn-swift-6',
          enabled: true,
          schedule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0',
          model: 'claude-opus-5-5',
          effort: 'high',
          nextRun: null,
          ours: true,
          lastRun: { date: '2026-11-30', status: 'failed', file: 'mind/reports/2026-11-30-goal-checkin--learn-swift-6.md' }
        }
      ],
      dailySchedule: {
        preview: false,
        paused: false,
        groups: [
          { agent: null, model: 'claude-opus-5-5', effort: 'high', launchSource: 'explicit', dailyRuns: 4, judgmentJobs: ['dream', 'study', 'ideas'], checkinJobs: ['goal-checkin learn-swift-6'], readingJobs: [], deliveryRuns: 0, hourlyJobs: [], hourlyReadingJobs: [], hourlyOtherJobs: [] },
          { agent: null, model: 'claude-sonnet-5-5', effort: 'medium', launchSource: 'explicit', dailyRuns: 0, judgmentJobs: [], checkinJobs: [], readingJobs: [], deliveryRuns: 1, hourlyJobs: ['memory-upkeep', 'relationships'], hourlyReadingJobs: ['memory-upkeep', 'relationships'], hourlyOtherJobs: [] }
        ],
        notToday: [{ key: 'skill-review', schedule: 'SU' }],
        customSchedule: [],
        disabledCount: 0,
        checkinDefault: null,
        error: null
      },
      lastRuns: {
        dream: { date: '2026-11-29', status: 'ok', file: 'mind/reports/2026-11-29-dream.md' }
      },
      messagedToday: true,
      awaiting: 3
    }
  ],
  awaiting: 3,
  at: 0
}

export const pausedBot: Overview = {
  bots: [{
    ...base('Testbot'),
    paused: true,
    jobs: jobs.map((j) => (j.ours ? { ...j, enabled: false } : j)),
    dailySchedule: { preview: false, paused: true, groups: [], notToday: [], customSchedule: [], disabledCount: 3, checkinDefault: null, error: null }
  }, { bot: 'Ghost', ok: false, error: 'no bot home on this host', awaiting: 0 }],
  awaiting: 0,
  at: 0
}

export const inboxBot: Overview = {
  ...pendingBot,
  bots: pendingBot.bots.map(b => ({
    ...b,
    leads: (b.leads || []).map(l => ({ ...l, snoozed: true, snoozeUntil: new Date('2026-12-11T08:00:00').getTime() })),
    decisions: [{ id: 'synthetic-decision', kind: 'repair', title: 'Review an example interaction', status: 'delivered', item: 42, snoozeUntil: null }]
  }))
}
