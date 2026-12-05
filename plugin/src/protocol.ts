// The panel <-> worker contract (worker.mjs answers with orca.panels.handle).
export {}

export type Lead = { closedGoal?: string | null; id: string; title: string; status: string; confidence: string | null; open: boolean; snoozed?: boolean; snoozeUntil?: number | null }
export type Decision = { id: string; kind: string; title: string; status: string; item: number | null; snoozeUntil: number | null }
export type Goal = { parent?: string | null; completion?: { outcome: string; at: string } | null; muted?: boolean; openChildren?: { slug: string; title: string; status: string }[]; slug: string; title: string; status: string; kind: string | null; item: string | null; itemStatus: string | null; checkpoint: string | null; checkin?: string | null; blocked?: string | null; noItem: boolean }
export type Proposal = { path: string; kind: 'soul' | 'user-core' | 'skill'; title: string; date: string | null }
export type LastRunRef = { date: string; status: string; file: string }
export type Job = { id: string; name: string; key?: string | null; enabled: boolean; schedule: string | null; nextRun: string | null; ours: boolean; lastRun?: LastRunRef | null; health?: { status: string; reason?: string; started?: number; finished?: number; retries?: number } | null; historyError?: string }
export type LastRun = { date: string; status: string; file: string }
export type BotView = {
  bot: string
  ok: boolean
  error?: string
  mirrorError?: string
  enrolled?: boolean
  paused?: boolean
  version?: string | null
  expectedRuntime?: string | null
  runtimeCompatible?: boolean | null
  deliveryJobMissing?: boolean
  memoryUpkeepWarning?: string | null
  relationshipUpkeepWarning?: string | null
  runtimeError?: string
  dream?: { date: string | null; markdown: string | null } | null
  studying?: string | null
  leads?: Lead[]
  goals?: Goal[]
  proposals?: Proposal[]
  decisions?: Decision[]
  jobs?: Job[]
  lastRuns?: Record<string, LastRun>
  messagedToday?: boolean
  awaiting: number
}
export type Overview = { bots: BotView[]; awaiting: number; at: number }

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel shows, per bot in the Bots setting. Refreshes cron.d mirrors unless refreshMirrors is false. */
    'mind.overview': { input: { refreshMirrors?: boolean }; output: Overview }
    /** Runs one system job now for one bot (Run now bypasses the precheck; the worker writes the digest first). */
    'mind.run': { input: { bot: string; job: 'dream' | 'study' | 'skill-review' }; output: { started: string } }
    /** Pauses or resumes a bot's background mind: disables or enables its orca-goals automations, never deletes them. */
    'mind.pause': { input: { bot: string; paused: boolean }; output: { paused: boolean; automations: number } }
  }
  interface PluginPanelEvents {
    'mind.changed': { bot: string }
  }
}
