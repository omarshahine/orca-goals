// Synthetic panel data for checks and tests. No real bot content.
import type { BotView, Hosts, Overview, RemoteHost } from './protocol'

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

export const emptyBot: Overview = { bots: [{ ...base('Testbot'), enrolled: false, version: null }], awaiting: 0, at: 0 }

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
        ...jobs.map((j) => (j.name === 'orca-goals: dream' ? { ...j, key: 'dream', lastRun: { date: '2026-11-29', status: 'ok', file: 'mind/reports/2026-11-29-dream.md' } } : j)),
        {
          id: 'auto-5',
          name: 'orca-goals: goal-checkin learn-swift-6',
          key: 'goal-checkin learn-swift-6',
          enabled: true,
          schedule: 'FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0',
          nextRun: null,
          ours: true,
          lastRun: { date: '2026-11-30', status: 'failed', file: 'mind/reports/2026-11-30-goal-checkin--learn-swift-6.md' }
        }
      ],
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
  bots: [{ ...base('Testbot'), paused: true, jobs: jobs.map((j) => (j.ours ? { ...j, enabled: false } : j)) }, { bot: 'Ghost', ok: false, error: 'no bot home on this host', awaiting: 0 }],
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

// A computer paired with two example Orca servers; the second is not reachable.
export const pairedHosts: Hosts = {
  local: { name: 'Example Laptop', bots: ['Testbot'] },
  paired: [
    { environment: 'example-server', name: 'Example Server', bots: ['Remotebot'], reachable: true },
    { environment: 'offline-server', name: 'Offline Server', bots: [], reachable: false }
  ]
}

export const remoteHost: RemoteHost = {
  environment: 'example-server',
  name: 'Example Server',
  at: Date.parse('2026-12-01T09:00:00Z'),
  bots: [{
    bot: 'Remotebot',
    agent: 'claude',
    paused: false,
    enrolled: true,
    jobs: [
      { id: 'job-dream', name: 'dream', enabled: true, nextRun: Date.parse('2026-12-02T12:00:00Z'), lastRun: { status: 'completed', at: Date.parse('2026-12-01T12:05:00Z'), summary: null, error: null } },
      { id: 'job-relationships', name: 'relationships', enabled: true, nextRun: null, lastRun: { status: 'completed', at: Date.parse('2026-12-01T14:00:00Z'), summary: 'Reviewed one example chunk. No pages needed changes.', error: null } }
    ],
    needsYou: [{ number: 7, title: 'Review an example lead' }]
  }]
}
