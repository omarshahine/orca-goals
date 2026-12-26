// The panel <-> worker contract (worker.mjs answers with orca.panels.handle).
export {}

export type Lead = { id: string; title: string; status: string; confidence: string | null; open: boolean; snoozed?: boolean; snoozeUntil?: number | null }
export type Decision = { id: string; kind: string; title: string; status: string; item: number | null; snoozeUntil: number | null }
export type Goal = { parent?: string | null; completion?: { outcome: string; at: string } | null; muted?: boolean; openChildren?: { slug: string; title: string; status: string }[]; slug: string; title: string; status: string; kind: string | null; item: string | null; itemStatus: string | null; checkpoint: string | null; checkin?: string | null; blocked?: string | null }
export type Proposal = { path: string; kind: 'soul' | 'user-core' | 'skill'; title: string; date: string | null }
export type LastRunRef = { date: string; status: string; file: string }
export type Job = { id: string; name: string; key?: string | null; enabled: boolean; schedule: string | null; nextRun: string | null; ours: boolean; lastRun?: LastRunRef | null; health?: { status: string; reason?: string; started?: number; finished?: number; retries?: number } | null; historyError?: string }
export type LastRun = { date: string; status: string; file: string }
export type FeedCard = { id: string; kind: string; title: string; text: string; at: number; status: string; goal?: string | null; item?: number | null; path?: string }
export type BotView = {
  feed?: { cards: FeedCard[]; next_offset: number | null; retained: number }
  ideasUpkeepWarning?: string | null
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
  jobModelWarning?: string | null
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
  ordinaryDelivery?: { limit: number; sent: number; start: string; end: string; timezone: string }
  messagedToday?: boolean
  /** The recorded Knowledge flag: missing means never turned on. */
  knowledge?: 'on' | 'off' | 'missing' | 'unknown'
  /** Saved settings differ from what was last applied to this bot. */
  settingsPending?: boolean
  /** Unenrolled by the owner: automatic applies skip it until it leaves Bots and comes back. */
  applyHeld?: boolean
  applyError?: string
  /** A held model change that waits for a run with that model to dispatch. */
  applyWaiting?: string
  /** When the automatic retry after a failure or held model change comes (ms). */
  applyRetryAt?: number
  awaiting: number
}
export type ApplyResult = { ok: boolean; at: number; manual: boolean; summary: string }
export type TaskDetail = { job: Job; health: Job['health']; historyAvailable: boolean; historyLabel: string; historyError: string | null; history: { id: string | null; status: string | null; at: string | number | null; finishedAt: string | number | null; error: string | null }[]; decisions: { id: string; kind: string; status: string; item: number | null }[]; grants: { id: string; kind: string; repository: string; issues: number[]; account: string; expires_at: string; used: number; max_actions: number; revoked: string | null; item: number }[]; scope: string }
export type Overview = { bots: BotView[]; awaiting: number; at: number; settingsError?: string; applying?: boolean; lastApply?: ApplyResult | null }
export type PairedHost = { environment: string; name: string; bots: string[]; botsUnknown?: boolean; reachable?: boolean; error?: string }
export type Hosts = { local: { name: string; bots: string[] }; paired: PairedHost[] }
export type RemoteJob = { id: string; name: string; enabled: boolean; nextRun: number | null; lastRun: { status: string; at: number | null; summary: string | null; error: string | null } | null; historyError?: string }
export type RemoteBot = { bot: string; agent: string | null; paused: boolean; enrolled: boolean; jobs: RemoteJob[]; jobsError?: string; needsYou: { number: number; title: string }[]; needsYouTotal?: number; needsYouMore?: boolean; itemsError?: string }
export type RemoteHost = { environment: string; name: string; bots: RemoteBot[]; at: number }
// The read-only Knowledge review (PR-E1). Every reply has a state; only
// 'ready' carries data. Text is untrusted and shown as plain text.
// basis: opaque, the same for every answer read under the same inputs (the
// vault and its committed contents, files, grants, the day, the bot's
// provider, memory and relationships; lib/knowledge/review.mjs).
export type KnowledgeStoreState = { generation: number; closed: boolean; unfinished?: string[]; unfinished_total?: number; basis: string }
export type KnowledgeNotReady =
  | { state: 'off'; flag?: 'unknown' }
  | { state: 'node_too_old'; floor: string; review?: boolean }
  | { state: 'empty' | 'busy' | 'damaged' | 'outdated' }
  | { state: 'error'; kind: string }
export type KnowledgeRecordRow = { id: string; title?: string; kind?: string; claim_kind?: string; revision?: number; updated_at?: string; event_date?: string; expired?: boolean; state: 'current' | 'corrected' | 'excluded'; excluded_at?: string | null }
export type KnowledgeRecords = KnowledgeStoreState & { state: 'ready'; view: 'records'; list: 'current' | 'excluded'; kind?: string; offset: number; total: number; withheld?: number; excluded_total: number; next_offset: number | null; records: KnowledgeRecordRow[] }
export type KnowledgeOwnerEvent = { item: number; event: string; at: string }
export type KnowledgeEvidence = { index: number; source_id: string; source_hash: string; start_line: number; end_line: number; text: string | null; withheld?: string; source_title?: string; source_title_withheld?: string; complete?: boolean; captured_at?: string; origin?: { kind?: string; url?: string; final_url?: string; fetched_at?: string; truncated?: boolean; chat?: string; damaged?: boolean } | null }
export type KnowledgeRecord = KnowledgeStoreState & {
  state: 'ready'
  view: 'record'
  section: 'record' | 'evidence' | 'history'
  id: string
  hash?: string
  revision?: number
  excluded?: boolean
  withheld?: boolean
  reason?: string
  kind?: string
  claim_kind?: string
  title?: string
  aliases?: string[]
  origin?: string
  memory_ids?: string[]
  entity_ids?: string[]
  author?: string
  created_at?: string
  updated_at?: string
  event_date?: string
  valid_until?: string
  expired?: boolean
  corrected?: KnowledgeOwnerEvent
  body?: string
  offset?: number
  total_chars?: number
  total?: number
  next_offset?: number | null
  passages?: KnowledgeEvidence[]
  history?: { revision: number; at?: string; author?: string; withheld?: boolean; reason?: string }[]
  // Why a shown record deserves a second look (a linked claim superseded, a
  // linked person merged).
  warnings?: string[]
}
export type KnowledgeSources = KnowledgeStoreState & {
  state: 'ready'
  view: 'sources'
  offset: number
  total: number
  next_offset: number | null
  sources: { id: string; kind: string; exposure: string; this_provider: boolean; complete: boolean; truncated?: boolean; captured_at: string; lines: number; bytes: number }[]
  grants_offset: number
  grants_total: number
  grants_next_offset: number | null
  grants: { id: string; kind: string; resource: string; exposure: string; this_provider: boolean; upkeep: boolean; approved_at: string; expires_at: string; state: 'active' | 'expired' | 'revoked'; revoked_at?: string | null }[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel shows, per bot in the Bots setting. Refreshes cron.d mirrors unless refreshMirrors is false. */
    'mind.task.details': { input: { bot: string; id: string }; output: TaskDetail }
    'mind.overview': { input: { refreshMirrors?: boolean }; output: Overview }
    /** This computer's name and the paired Orca servers with their bots (orca bot list). */
    'mind.hosts': { output: Hosts }
    /** A paired server's orca-goals jobs, newest runs and items needing the owner, read-only through Orca's CLI. */
    'mind.remote': { input: { environment: string }; output: RemoteHost }
    /** Runs one system job now for one bot (Run now bypasses the precheck; the worker writes the digest first). */
    'mind.feed.interact': { input: { bot: string; id?: string; ids?: string[]; event: 'impression' | 'click' | 'helpful' | 'unhelpful'; visible?: boolean }; output: { recorded: boolean } }
    /** Read-only Knowledge review of one local bot: records, one record section, or sources and grants. Never writes. */
    'mind.knowledge.records': { input: { bot: string; list?: 'current' | 'excluded'; kind?: 'page' | 'claim'; offset?: number }; output: KnowledgeRecords | KnowledgeNotReady }
    'mind.knowledge.record': { input: { bot: string; id: string; section?: 'record' | 'evidence' | 'history'; offset?: number }; output: KnowledgeRecord | KnowledgeNotReady }
    'mind.knowledge.sources': { input: { bot: string; offset?: number; grants_offset?: number }; output: KnowledgeSources | KnowledgeNotReady }
    'mind.feed.read': { input: { bot: string; kind?: string; offset?: number }; output: { cards: FeedCard[]; next_offset: number | null; retained: number } }
    'mind.run': { input: { bot: string; job: 'dream' | 'study' | 'skill-review' }; output: { started: string; warnings?: string[] } }
    /** Applies the saved settings now: enrolls bots in Bots, writes Knowledge flags, updates jobs. */
    'mind.apply': { output: { ok: boolean; summary: string } }
    /** Pauses or resumes a bot's background mind: disables or enables its orca-goals automations, never deletes them. */
    'mind.pause': { input: { bot: string; paused: boolean }; output: { paused: boolean; automations: number } }
  }
  interface PluginPanelEvents {
    'mind.changed': { bot: string }
  }
}
