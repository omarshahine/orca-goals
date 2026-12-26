// The background mind panel (R27): one section per bot with its waiting items,
// goals, grouped job health and inline details, feed, latest dream and studying
// notes. Buttons run a job now or pause a bot. All data comes from the worker;
// the panel never writes files.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  KeyValue,
  List,
  ListItem,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Table,
  Text,
  type PanelContext
} from 'orca'
import {
  formatDateYmd,
  formatDecisionKind,
  formatDeliverySummary,
  formatExactNextRun,
  formatFeedKind,
  formatFeedStatus,
  formatGoalItem,
  formatGoalStatus,
  formatJobName,
  formatJobRunSummary,
  formatRelativeTime,
  formatRunRecordStatus,
  formatTimestampWithRelative,
  formatVersion,
  groupJobs,
  waitingText
} from './format'
import type { BotView, FeedCard, Goal, Hosts, Job, KnowledgeNotReady, KnowledgeRecord, KnowledgeRecordRow, KnowledgeRecords, KnowledgeSources, KnowledgeStoreState, LastRunRef, Overview, RemoteBot, RemoteHost, TaskDetail } from './protocol'

const view = atom<Overview | null>(null)
const failure = atom<string | null>(null)
const busy = atom<string | null>(null)
const notice = atom<{ text: string; tone: 'success' | 'danger' } | null>(null)
let visibility: PanelContext['visible'] | null = null
let clockProvider: () => number = () => Date.now()
const clockNow = atom<number>(0)
const CLOCK_TICK_MS = 30_000
const feedViews = atom<Record<string, { cards: FeedCard[]; next_offset: number | null; retained: number }>>({})
const feedFilters = atom<Record<string, string>>({})
const taskViews = atom<Record<string, TaskDetail>>({})
const taskLoading = atom<Record<string, boolean>>({})
const taskErrors = atom<Record<string, string>>({})
const taskSeq = new Map<string, number>()
let overviewSeq = 0
let taskEpoch = 0
const feedDetails = atom<Record<string, boolean>>({})
const awaitingDetails = atom<Record<string, boolean>>({})
const jobDetailsOpen = atom<Record<string, boolean>>({})
const runMenuOpen = atom<Record<string, boolean>>({})
const runtimeDetailsOpen = atom<Record<string, boolean>>({})
const showHostHint = atom<boolean>(false)
// The host picker (issue 1): Orca does not tell plugins which chat is open,
// so the owner picks the host whose bots to show. 'local' is this computer.
const LOCAL = 'local'
const hostList = atom<Hosts | null>(null)
const hostsFailure = atom<string | null>(null)
const hostChoice = atom<string>(LOCAL)
const remoteViews = atom<Record<string, RemoteHost>>({})
const remoteFailures = atom<Record<string, string>>({})
const remoteLoading = atom<Record<string, boolean>>({})
// The newest read per host: an older answer that arrives late is dropped.
const remoteSeq = new Map<string, number>()
// The read-only Knowledge review, per bot. One open record per bot.
type KnowledgeFilter = { list: 'current' | 'excluded'; kind: 'all' | 'page' | 'claim' }
type KnowledgeOpen = { id: string; record: KnowledgeRecord | KnowledgeNotReady; evidence: KnowledgeRecord | KnowledgeNotReady; history: KnowledgeRecord | KnowledgeNotReady }
const knowledgeLists = atom<Record<string, KnowledgeRecords | KnowledgeNotReady>>({})
const knowledgeFilters = atom<Record<string, KnowledgeFilter>>({})
const knowledgeOpen = atom<Record<string, KnowledgeOpen | null>>({})
const knowledgeSources = atom<Record<string, KnowledgeSources | KnowledgeNotReady>>({})
const knowledgeFailures = atom<Record<string, string | null>>({})
const knowledgeSeq = new Map<string, number>()
// The record the owner asked to see per bot, open or still loading.
const knowledgeWanted = atom<Record<string, string | null>>({})

export function setClockForTest(fn: (() => number) | null): void {
  clockProvider = fn ?? (() => Date.now())
}

function nowClock(): number {
  return clockProvider()
}

// Host and bot names are data: `constructor` or `toString` must never read
// an inherited property of a keyed record.
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function load(refreshMirrors: boolean): Promise<void> {
  const seq = ++overviewSeq
  try {
    const nextView = await plugin.request('mind.overview', { refreshMirrors }, { timeoutMs: 60000 })
    if (seq !== overviewSeq) return
    set(view, nextView)
    set(failure, null)
    set(clockNow, nowClock())
    // A newer overview supersedes every cached or in-flight task detail snapshot.
    taskEpoch++
    set(taskViews, {})
    set(taskErrors, {})
    set(taskLoading, {})
    const openMap = read(jobDetailsOpen)
    const openKeys = Object.keys(openMap).filter(k => own(openMap, k) === true)
    if (openKeys.length) {
      const nextOpen: Record<string, boolean> = {}
      const toReload: Array<[string, string]> = []
      for (const b of nextView.bots) {
        if (!b.ok || !b.enrolled) continue
        for (const j of b.jobs ?? []) {
          if (!j.ours) continue
          const key = `${b.bot}:${j.id}`
          if (own(openMap, key) === true) {
            nextOpen[key] = true
            toReload.push([b.bot, j.id])
          }
        }
      }
      set(jobDetailsOpen, nextOpen)
      for (const [bot, id] of toReload) void showTask(bot, id)
    }
  } catch (err) {
    if (seq === overviewSeq) set(failure, message(err))
  }
}

async function act(key: string, run: () => Promise<string>): Promise<void> {
  set(busy, key)
  try {
    set(notice, { text: await run(), tone: 'success' })
  } catch (err) {
    set(notice, { text: `Failed: ${message(err)}`, tone: 'danger' })
  } finally {
    set(busy, null)
  }
  await load(false)
}

const runJob = (bot: string, job: 'dream' | 'study' | 'skill-review', label: string) =>
  act(`${bot}:${job}`, async () => {
    const result = await plugin.request('mind.run', { bot, job }, { timeoutMs: 60000 })
    return `${label} started for ${bot}. Its files appear here when the run finishes.${result.warnings?.length ? ` ${result.warnings.join(' ')}` : ''}`
  })

const pause = (bot: string, paused: boolean) =>
  act(`${bot}:pause`, async () => {
    const r = await plugin.request('mind.pause', { bot, paused })
    return `${bot} ${r.paused ? 'paused' : 'resumed'}: ${r.automations} automations ${r.paused ? 'disabled' : 'enabled'}.`
  })

// Saving a setting applies it on its own; this runs the same apply now and
// says what changed, or why it could not.
const applySettings = () =>
  act('apply', async () => {
    const r = await plugin.request('mind.apply', undefined, { timeoutMs: 120000 })
    if (!r.ok) throw new Error(r.summary.split('\n').join(' '))
    return `Settings applied. ${r.summary.split('\n').join(' ')}`
  })

function knowledgeBadge(state: BotView['knowledge']) {
  if (state === 'on') return <Badge tone="success">Knowledge on</Badge>
  if (state === 'unknown') return <Badge tone="warning">Knowledge flag unreadable</Badge>
  if (state === 'off' || state === 'missing') return <Badge tone="neutral">Knowledge off</Badge>
  return null
}

// Setup at a glance: the Apply settings button, saved settings that are not
// applied yet, a settings read that failed, and the last automatic apply.
function Setup({ o }: { o: Overview }) {
  const working = read(busy)
  const waiting = o.bots.filter(b => b.settingsPending && !b.applyHeld)
  const last = o.lastApply && !o.lastApply.manual ? o.lastApply : null
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center" wrap>
        <Button
          size="sm"
          variant={waiting.length ? 'solid' : 'outline'}
          icon="check"
          disabled={working !== null}
          tooltip="Enroll the bots in your Bots setting, write Knowledge flags and update jobs now"
          onPress={() => void applySettings()}
        >
          {working === 'apply' ? 'Applying…' : 'Apply settings'}
        </Button>
        <Text muted size="xs">Saving a setting applies it automatically. Use this to apply now and see what changed.</Text>
      </Row>
      {o.settingsError ? (
        <Callout tone="danger" title="Settings could not be read">
          {`${o.settingsError}. Nothing was applied. Fix the value in Settings, Goals for Orca, then save.`}
        </Callout>
      ) : null}
      {!o.settingsError && waiting.length ? (
        <Callout tone="warning" title="Settings saved, not applied yet">
          {waitingText(waiting, o.applying === true, read(clockNow))}
        </Callout>
      ) : null}
      {last ? (
        <Callout tone={last.ok ? 'success' : 'danger'} title={last.ok ? 'Settings applied automatically' : 'Automatic apply failed'}>
          <Stack gap="xs">
            {last.summary.split('\n').map((line, i) => <Text key={i} size="sm">{line}</Text>)}
            <Text muted size="xs"><RelativeTime at={last.at} /></Text>
          </Stack>
        </Callout>
      ) : null}
    </Stack>
  )
}

async function loadHosts(): Promise<void> {
  // A failed discovery keeps the last host list and says so; the local
  // overview stays usable either way.
  try {
    set(hostList, await plugin.request('mind.hosts', undefined, { timeoutMs: 30000 }))
    set(hostsFailure, null)
  } catch (err) {
    set(hostsFailure, message(err))
  }
}

async function loadRemote(environment: string): Promise<void> {
  const seq = (remoteSeq.get(environment) ?? 0) + 1
  remoteSeq.set(environment, seq)
  const latest = () => remoteSeq.get(environment) === seq
  set(remoteLoading, { ...read(remoteLoading), [environment]: true })
  try {
    const r = await plugin.request('mind.remote', { environment }, { timeoutMs: 120000 })
    if (!latest()) return
    set(remoteViews, { ...read(remoteViews), [environment]: r })
    set(clockNow, nowClock())
    const failures = { ...read(remoteFailures) }
    delete failures[environment]
    set(remoteFailures, failures)
  } catch (err) {
    if (latest()) set(remoteFailures, { ...read(remoteFailures), [environment]: message(err) })
  } finally {
    if (latest()) set(remoteLoading, { ...read(remoteLoading), [environment]: false })
  }
}

function chooseHost(value: string): void {
  set(hostChoice, value)
  set(clockNow, nowClock())
  if (value !== LOCAL && !own(read(remoteViews), value)) void loadRemote(value)
}

export function setup(ctx: PanelContext): void {
  visibility = ctx.visible
  set(clockNow, nowClock())
  const timer = setInterval(() => {
    if (visibility === null || read(visibility) === true) set(clockNow, nowClock())
  }, CLOCK_TICK_MS)
  ctx.subscriptions.push({ dispose: () => { clearInterval(timer); overviewSeq++; taskEpoch++ } })
  ctx.subscriptions.push(plugin.on('mind.changed', () => void load(false)))
  void load(true)
  void loadHosts()
}

async function interact(bot: string, id: string, event: 'impression' | 'click' | 'helpful' | 'unhelpful'): Promise<void> {
  const visible = visibility !== null && read(visibility) === true
  if (event === 'impression' && !visible) return
  try {
    await plugin.request('mind.feed.interact', { bot, id, event, visible })
  } catch (err) {
    set(notice, { text: `Feed feedback failed: ${message(err)}`, tone: 'danger' })
  }
}

async function readFeed(bot: string, kind: string, offset = 0): Promise<void> {
  try {
    const page = await plugin.request('mind.feed.read', { bot, kind, offset })
    set(feedViews, { ...read(feedViews), [bot]: page })
    set(feedFilters, { ...read(feedFilters), [bot]: kind })
    if (visibility !== null && read(visibility) === true) {
      await plugin.request('mind.feed.interact', { bot, ids: page.cards.map(c => c.id), event: 'impression', visible: true })
    }
  } catch (err) {
    set(notice, { text: `Feed read failed: ${message(err)}`, tone: 'danger' })
  }
}

function Feed({ b }: { b: BotView }) {
  const page = own(read(feedViews), b.bot) || b.feed
  if (!page) return null
  const details = read(feedDetails)
  const kind = own(read(feedFilters), b.bot) || 'all'
  const countLabel = page.retained ? `${page.retained} recent` : 'Empty'
  return (
    <Collapsible title="Feed" description={countLabel} defaultOpen={false} onChange={open => { if (open) void readFeed(b.bot, kind) }}>
      <Stack gap="sm">
        <Select
          label="Feed filter"
          value={kind}
          options={['all', 'idea', 'research', 'reflection', 'outcome', 'delivery'].map(value => ({ value, label: formatFeedKind(value) }))}
          onChange={value => void readFeed(b.bot, value)}
        />
        <Text muted size="xs">View and feedback never accept an idea. Use its item buttons in chat to accept, dismiss, or defer.</Text>
        {page.cards.map(c => {
          const cardKey = `${b.bot}:${c.id}`
          const open = own(details, cardKey) === true
          return (
            <Box key={c.id} padding="xs" radius="sm" border>
              <Stack gap="xs">
                <Text size="sm" weight="medium">{c.title}</Text>
                <Row gap="xs" wrap align="center">
                  <Badge tone="neutral">{formatFeedKind(c.kind)}</Badge>
                  <Text muted size="xs">{formatFeedStatus(c.status)}</Text>
                  {c.at > 0 ? <RelativeTime at={c.at} format="short" muted /> : <Text muted size="xs">Undated</Text>}
                  {c.goal ? <Text muted size="xs">{`Goal: ${c.goal}`}</Text> : null}
                  {c.item ? <Text muted size="xs">{`Item ${c.item}`}</Text> : null}
                </Row>
                <Row gap="xs" wrap>
                  <Button
                    size="xs"
                    variant="ghost"
                    tooltip={c.path ? `File: ${c.path}` : 'Show card details'}
                    onPress={() => {
                      set(feedDetails, { ...read(feedDetails), [cardKey]: !open })
                      void interact(b.bot, c.id, 'click')
                    }}
                  >
                    {open ? 'Hide' : 'Details'}
                  </Button>
                  <Button size="xs" variant="ghost" onPress={() => void interact(b.bot, c.id, 'helpful')}>Helpful</Button>
                  <Button size="xs" variant="ghost" onPress={() => void interact(b.bot, c.id, 'unhelpful')}>Not helpful</Button>
                </Row>
                {open ? (
                  <Stack gap="xs">
                    <Markdown content={c.text} />
                    {c.path ? (
                      <Row gap="xs" align="center" wrap>
                        <Text muted size="xs">File:</Text>
                        <Code>{c.path}</Code>
                      </Row>
                    ) : null}
                  </Stack>
                ) : null}
              </Stack>
            </Box>
          )
        })}
        {page.next_offset !== null ? <Button size="sm" variant="outline" onPress={() => void readFeed(b.bot, kind, page.next_offset!)}>Older cards</Button> : null}
      </Stack>
    </Collapsible>
  )
}

const DEFAULT_KNOWLEDGE_FILTER: KnowledgeFilter = { list: 'current', kind: 'all' }

function knowledgeFailed(bot: string, err: unknown): void {
  set(knowledgeFailures, { ...read(knowledgeFailures), [bot]: message(err) })
}

// The newest read per bot and part wins; a late older answer is dropped.
function knowledgeTicket(key: string): () => boolean {
  const seq = (knowledgeSeq.get(key) ?? 0) + 1
  knowledgeSeq.set(key, seq)
  return () => knowledgeSeq.get(key) === seq
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _drop, ...rest } = record
  return rest
}

// Fail closed: the open record's text leaves the screen and every pending
// detail read becomes stale. Returns the record to read again, if any.
function dropKnowledgeRecord(bot: string): string | null {
  knowledgeTicket(`${bot}:record`)
  if (own(read(knowledgeOpen), bot)) set(knowledgeOpen, { ...read(knowledgeOpen), [bot]: null })
  return own(read(knowledgeWanted), bot) ?? null
}

function closeKnowledgeRecord(bot: string): void {
  dropKnowledgeRecord(bot)
  set(knowledgeWanted, { ...read(knowledgeWanted), [bot]: null })
}

// Two answers belong together only when they saw the same store and record:
// generation, revision, hash, and the same exclusion, withholding and closed
// state.
function knowledgeSame(a: KnowledgeRecord, b: KnowledgeRecord): boolean {
  return a.generation === b.generation && a.revision === b.revision && a.hash === b.hash &&
    Boolean(a.excluded) === Boolean(b.excluded) && Boolean(a.withheld) === Boolean(b.withheld) && Boolean(a.closed) === Boolean(b.closed)
}

// Offset 0 is an open, a refresh or a filter change: the list and the open
// record leave the screen first and are read again, so a failed read leaves
// no old text behind.
async function readKnowledgeRecords(bot: string, filter: KnowledgeFilter, offset = 0): Promise<void> {
  const current = knowledgeTicket(`${bot}:records`)
  set(knowledgeFilters, { ...read(knowledgeFilters), [bot]: filter })
  if (!offset) {
    const reopen = dropKnowledgeRecord(bot)
    set(knowledgeLists, withoutKey(read(knowledgeLists), bot))
    set(knowledgeFailures, { ...read(knowledgeFailures), [bot]: null })
    if (reopen) void openKnowledgeRecord(bot, reopen)
  }
  try {
    const page = await plugin.request('mind.knowledge.records', { bot, list: filter.list, ...(filter.list === 'current' && filter.kind !== 'all' ? { kind: filter.kind } : {}), ...(offset ? { offset } : {}) })
    if (!current()) return
    const prev = own(read(knowledgeLists), bot)
    // A later page joins the earlier one only when the store did not change
    // between them (same generation and closed state); otherwise the list is
    // read again from the start.
    if (offset && !(page.state === 'ready' && prev?.state === 'ready' && page.generation === prev.generation && Boolean(page.closed) === Boolean(prev.closed))) {
      set(knowledgeLists, { ...read(knowledgeLists), [bot]: page.state === 'ready' ? { ...page, records: [] } : page })
      if (page.state === 'ready') await readKnowledgeRecords(bot, filter)
      else dropKnowledgeRecord(bot)
      return
    }
    const merged = offset && page.state === 'ready' && prev?.state === 'ready' ? { ...page, records: [...prev.records, ...page.records] } : page
    set(knowledgeLists, { ...read(knowledgeLists), [bot]: merged })
    set(knowledgeFailures, { ...read(knowledgeFailures), [bot]: null })
  } catch (err) {
    if (!current()) return
    set(knowledgeLists, withoutKey(read(knowledgeLists), bot))
    knowledgeFailed(bot, err)
  }
}

async function openKnowledgeRecord(bot: string, id: string): Promise<void> {
  set(knowledgeWanted, { ...read(knowledgeWanted), [bot]: id })
  dropKnowledgeRecord(bot)
  const current = knowledgeTicket(`${bot}:record`)
  const show = (open: KnowledgeOpen) => {
    set(knowledgeOpen, { ...read(knowledgeOpen), [bot]: open })
    set(knowledgeFailures, { ...read(knowledgeFailures), [bot]: null })
  }
  try {
    // The three sections are separate reads. A record is shown only when all
    // three are ready and agree (knowledgeSame); a section that is not ready
    // shows its state for the whole record, without any text.
    for (let attempt = 0; attempt < 3; attempt++) {
      const [record, evidence, history] = await Promise.all((['record', 'evidence', 'history'] as const).map(section => plugin.request('mind.knowledge.record', { bot, id, section })))
      if (!current()) return
      const notReady = [record, evidence, history].find(p => p.state !== 'ready')
      if (notReady && notReady.state !== 'ready') return show({ id, record: notReady, evidence: notReady, history: notReady })
      const parts = [record, evidence, history] as KnowledgeRecord[]
      if (parts.every(p => knowledgeSame(p, parts[0]))) return show({ id, record, evidence, history })
    }
    const busyState = { state: 'busy' } as const
    show({ id, record: busyState, evidence: busyState, history: busyState })
  } catch (err) {
    if (current()) knowledgeFailed(bot, err)
  }
}

// The next window of one section of the open record. If anything changed
// between the two reads (see knowledgeSame), or the answer is excluded or
// withheld, the text already on screen is dropped and the record is read
// again from the start.
async function moreKnowledgeRecord(bot: string, part: 'record' | 'evidence' | 'history', offset: number): Promise<void> {
  const opened = own(read(knowledgeOpen), bot)
  if (!opened) return
  const current = knowledgeTicket(`${bot}:record`)
  try {
    const next = await plugin.request('mind.knowledge.record', { bot, id: opened.id, section: part, offset })
    if (!current()) return
    const prev = opened[part]
    const same = prev.state === 'ready' && next.state === 'ready' && !next.excluded && !next.withheld && knowledgeSame(prev, next)
    if (!same) {
      await openKnowledgeRecord(bot, opened.id)
      return
    }
    const merged = {
      ...next,
      ...(part === 'record' ? { body: `${prev.body ?? ''}${next.body ?? ''}` } : {}),
      ...(part === 'evidence' ? { passages: [...(prev.passages ?? []), ...(next.passages ?? [])] } : {}),
      ...(part === 'history' ? { history: [...(prev.history ?? []), ...(next.history ?? [])] } : {}),
    }
    set(knowledgeOpen, { ...read(knowledgeOpen), [bot]: { ...opened, [part]: merged } })
  } catch (err) {
    if (!current()) return
    dropKnowledgeRecord(bot)
    knowledgeFailed(bot, err)
  }
}

async function readKnowledgeSources(bot: string, offsets: { offset?: number; grants_offset?: number } = {}): Promise<void> {
  const current = knowledgeTicket(`${bot}:sources`)
  if (!offsets.offset && !offsets.grants_offset) set(knowledgeSources, withoutKey(read(knowledgeSources), bot))
  try {
    const page = await plugin.request('mind.knowledge.sources', { bot, ...offsets })
    if (!current()) return
    const prev = own(read(knowledgeSources), bot)
    const paging = Boolean(offsets.offset || offsets.grants_offset)
    if (paging && !(page.state === 'ready' && prev?.state === 'ready' && page.generation === prev.generation && page.closed === prev.closed)) {
      set(knowledgeSources, { ...read(knowledgeSources), [bot]: page.state === 'ready' ? { ...page, sources: [], grants: [] } : page })
      if (page.state === 'ready') await readKnowledgeSources(bot)
      return
    }
    const merged = page.state === 'ready' && prev?.state === 'ready' && paging
      ? {
          ...page,
          sources: offsets.offset ? [...prev.sources, ...page.sources] : prev.sources,
          next_offset: offsets.offset ? page.next_offset : prev.next_offset,
          grants: offsets.grants_offset ? [...prev.grants, ...page.grants] : prev.grants,
          grants_next_offset: offsets.grants_offset ? page.grants_next_offset : prev.grants_next_offset,
        }
      : page
    set(knowledgeSources, { ...read(knowledgeSources), [bot]: merged })
    set(knowledgeFailures, { ...read(knowledgeFailures), [bot]: null })
  } catch (err) {
    if (!current()) return
    set(knowledgeSources, withoutKey(read(knowledgeSources), bot))
    knowledgeFailed(bot, err)
  }
}

// Every state the review can answer with, in plain words. Errors name the
// kind only.
export function knowledgeStateText(r: KnowledgeNotReady): { title: string; text: string; tone: 'neutral' | 'warning' | 'danger' } {
  switch (r.state) {
    case 'off':
      return r.flag === 'unknown'
        ? { title: 'Knowledge flag unreadable', text: 'The Knowledge flag could not be read, so the store stays closed. Press Apply settings to write it again.', tone: 'warning' }
        : { title: 'Knowledge is off', text: 'This bot has no Knowledge. Add it to the Knowledge bots setting to turn it on.', tone: 'neutral' }
    case 'node_too_old':
      return r.review
        ? { title: 'Node too old for the review', text: `The review needs Node ${r.floor} or newer to open this store without changing it. Knowledge still works in chat.`, tone: 'warning' }
        : { title: 'Node too old', text: `Knowledge needs Node ${r.floor} or newer. This Orca runs an older Node, so the store is not opened.`, tone: 'warning' }
    case 'empty':
      return { title: 'No Knowledge yet', text: 'This bot has no Knowledge store yet. It creates one the first time it saves something.', tone: 'neutral' }
    case 'busy':
      return { title: 'Store busy', text: 'The store is busy with a write. Try again in a moment.', tone: 'warning' }
    case 'damaged':
      return { title: 'Store damaged or unreadable', text: 'The review cannot read this store and does not repair it. Ask the bot for knowledge_status in chat.', tone: 'danger' }
    case 'outdated':
      return { title: 'Store needs an upgrade', text: 'This store is from an older version. The review never upgrades it; the bot does when it next opens Knowledge in chat.', tone: 'warning' }
    default:
      return { title: 'Not available', text: `The review could not read this (${r.state === 'error' ? r.kind : 'unknown'}).`, tone: 'warning' }
  }
}

function KnowledgeState({ r }: { r: KnowledgeNotReady }) {
  const s = knowledgeStateText(r)
  return <Callout tone={s.tone} title={s.title}>{s.text}</Callout>
}

function KnowledgeClosed({ s }: { s: KnowledgeStoreState }) {
  if (!s.closed) return null
  const n = s.unfinished_total ?? s.unfinished?.length ?? 0
  return (
    <Callout tone="warning" title="Unfinished exclusion">
      {`An exclusion did not finish${n ? ` (${n} record${n === 1 ? '' : 's'})` : ''}, so all source text is closed here until the bot finishes it. Ask the bot for knowledge_status in chat.`}
    </Callout>
  )
}

const RECORD_STATE_LABEL: Record<KnowledgeRecordRow['state'], string> = { current: 'Current', corrected: 'Corrected by you', excluded: 'Excluded' }
const recordStateTone = (state: KnowledgeRecordRow['state']) => (state === 'corrected' ? 'accent' : state === 'excluded' ? 'warning' : 'success')
const dateOf = (iso?: string | null) => (iso ? iso.slice(0, 10) : 'Undated')

function KnowledgeRecordView({ bot, opened }: { bot: string; opened: KnowledgeOpen }) {
  const { record, evidence, history } = opened
  const close = () => closeKnowledgeRecord(bot)
  if (record.state !== 'ready') {
    return (
      <Stack gap="xs">
        <KnowledgeState r={record} />
        <Button size="xs" variant="ghost" onPress={close}>Close record</Button>
      </Stack>
    )
  }
  if (record.excluded || record.withheld) {
    return (
      <Box padding="xs" radius="sm" border>
        <Stack gap="xs">
          <Text size="sm">{record.excluded ? 'This record is excluded. Its text is not shown.' : 'This record is withheld from this provider.'}</Text>
          <Button size="xs" variant="ghost" onPress={close}>Close record</Button>
        </Stack>
      </Box>
    )
  }
  const items = [
    { label: 'Kind', value: record.claim_kind ? `${record.kind ?? ''}, ${record.claim_kind}` : (record.kind ?? '') },
    { label: 'Revision', value: String(record.revision ?? '') },
    { label: 'Author', value: record.author === 'owner' ? 'You (correction)' : 'Bot' },
    { label: 'Updated', value: record.updated_at ?? '' },
    ...(record.event_date ? [{ label: 'Event date', value: record.event_date }] : []),
    ...(record.valid_until ? [{ label: 'Valid until', value: `${record.valid_until}${record.expired ? ' (expired)' : ''}` }] : []),
    ...(record.corrected ? [{ label: 'Corrected', value: `Item ${record.corrected.item}, ${record.corrected.at}` }] : []),
  ]
  return (
    <Box padding="xs" radius="sm" border>
      <Stack gap="sm">
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold">{record.title ?? ''}</Text>
          <Button size="xs" variant="ghost" onPress={close}>Close record</Button>
        </Row>
        <KeyValue label="Record" items={items} />
        <Text size="sm">{record.body ?? ''}</Text>
        {record.next_offset != null ? <Button size="xs" variant="outline" onPress={() => void moreKnowledgeRecord(bot, 'record', record.next_offset!)}>More text</Button> : null}
        <Text weight="medium" size="sm">Cited passages</Text>
        {evidence.state !== 'ready' ? <KnowledgeState r={evidence} /> : evidence.excluded || evidence.withheld ? <Text muted size="sm">Not shown.</Text> : (
          <Stack gap="xs">
            {(evidence.passages ?? []).map(p => (
              <Box key={`p:${p.index}`} padding="xs" radius="sm" border>
                <Stack gap="xs">
                  <Text muted size="xs">{`Source ${p.source_id}, lines ${p.start_line} to ${p.end_line}${p.source_title ? `: ${p.source_title}` : ''}${p.origin?.kind ? ` (${p.origin.kind})` : ''}`}</Text>
                  {p.origin?.url ? <Text muted size="xs">{`Address: ${p.origin.url}`}</Text> : null}
                  {p.text !== null ? <Text size="sm">{p.text}</Text> : <Text muted size="sm">{`Text not shown: ${p.withheld ?? 'withheld'}. Only its place is listed.`}</Text>}
                </Stack>
              </Box>
            ))}
            {!(evidence.passages ?? []).length ? <Text muted size="sm">No cited passages.</Text> : null}
            {evidence.next_offset != null ? <Button size="xs" variant="outline" onPress={() => void moreKnowledgeRecord(bot, 'evidence', evidence.next_offset!)}>More passages</Button> : null}
          </Stack>
        )}
        <Text weight="medium" size="sm">Revision history</Text>
        {history.state !== 'ready' ? <KnowledgeState r={history} /> : history.excluded || history.withheld ? <Text muted size="sm">Not shown.</Text> : (
          <Stack gap="xs">
            <Table
              label="Revision history"
              columns={[
                { key: 'revision', label: 'Revision', width: 'xs' },
                { key: 'author', label: 'Author', width: 'sm' },
                { key: 'at', label: 'Time' },
              ]}
              rows={(history.history ?? []).map(h => ({
                key: String(h.revision),
                cells: { revision: h.revision, author: h.withheld ? 'Unreadable' : h.author === 'owner' ? 'You' : 'Bot', at: h.withheld ? (h.reason ?? '') : (h.at ?? '') },
              }))}
            />
            {history.next_offset != null ? <Button size="xs" variant="outline" onPress={() => void moreKnowledgeRecord(bot, 'history', history.next_offset!)}>More revisions</Button> : null}
          </Stack>
        )}
      </Stack>
    </Box>
  )
}

function KnowledgeSourcesView({ bot }: { bot: string }) {
  const page = own(read(knowledgeSources), bot)
  if (!page) return own(read(knowledgeFailures), bot) ? <Text muted size="sm">Sources not loaded.</Text> : <Spinner label="Loading sources" />
  if (page.state !== 'ready') return <KnowledgeState r={page} />
  return (
    <Stack gap="sm">
      <KnowledgeClosed s={page} />
      <Text muted size="xs">Sources are listed by their place only, never their text.</Text>
      <Table
        label={`Sources (${page.total})`}
        emptyText="No sources."
        columns={[
          { key: 'kind', label: 'Kind', width: 'xs' },
          { key: 'exposure', label: 'Exposure', width: 'sm' },
          { key: 'captured', label: 'Captured', width: 'sm' },
          { key: 'complete', label: 'Content', width: 'xs' },
          { key: 'size', label: 'Lines', width: 'xs' },
          { key: 'id', label: 'Source ID', hideBelow: 'md' },
        ]}
        rows={page.sources.map(s => ({
          key: s.id,
          cells: {
            kind: s.kind,
            exposure: `${s.exposure === 'local_only' ? 'Local only' : 'Agent readable'}${s.this_provider ? '' : ', other provider'}`,
            captured: dateOf(s.captured_at),
            complete: s.complete ? 'Complete' : 'Partial',
            size: s.lines,
            id: s.id,
          },
        }))}
      />
      {page.next_offset !== null ? <Button size="xs" variant="outline" onPress={() => void readKnowledgeSources(bot, { offset: page.next_offset! })}>More sources</Button> : null}
      <Table
        label={`Your grants (${page.grants_total})`}
        emptyText="No grants."
        columns={[
          { key: 'kind', label: 'Kind', width: 'xs' },
          { key: 'resource', label: 'Address' },
          { key: 'exposure', label: 'Exposure', width: 'sm' },
          { key: 'ends', label: 'Ends', width: 'sm' },
          { key: 'state', label: 'State', width: 'xs' },
        ]}
        rows={page.grants.map(g => ({
          key: g.id,
          cells: {
            kind: g.kind,
            resource: g.resource,
            exposure: g.exposure === 'local_only' ? 'Local only' : 'Agent readable',
            ends: g.state === 'revoked' ? `Revoked ${dateOf(g.revoked_at)}` : dateOf(g.expires_at),
            state: g.state === 'active' ? 'Active' : g.state === 'expired' ? 'Expired' : 'Revoked',
          },
        }))}
      />
      {page.grants_next_offset !== null ? <Button size="xs" variant="outline" onPress={() => void readKnowledgeSources(bot, { grants_offset: page.grants_next_offset! })}>More grants</Button> : null}
    </Stack>
  )
}

// The owner's read-only look at one bot's Knowledge (PR-E1). Text is shown
// as plain text only; nothing here writes.
function KnowledgeReview({ b }: { b: BotView }) {
  if (b.knowledge !== 'on') {
    const off = knowledgeStateText({ state: 'off', ...(b.knowledge === 'unknown' ? { flag: 'unknown' as const } : {}) })
    return (
      <Collapsible title="Knowledge" description={off.title} defaultOpen={false}>
        <Text muted size="sm">{off.text}</Text>
      </Collapsible>
    )
  }
  const page = own(read(knowledgeLists), b.bot)
  const filter = own(read(knowledgeFilters), b.bot) ?? DEFAULT_KNOWLEDGE_FILTER
  const opened = own(read(knowledgeOpen), b.bot)
  const failed = own(read(knowledgeFailures), b.bot)
  const description = !page ? 'Read only' : page.state === 'ready' ? `${page.total} ${page.list === 'excluded' ? 'excluded' : 'records'}` : knowledgeStateText(page).title
  return (
    <Collapsible title="Knowledge" description={description} defaultOpen={false} onChange={open => { if (open) { void readKnowledgeRecords(b.bot, filter); void readKnowledgeSources(b.bot) } }}>
      <Stack gap="sm">
        <Row gap="xs" align="center" justify="between">
          <Text muted size="xs">This view only reads. To correct, exclude or revoke a grant, ask the bot in chat; it asks you to approve on an item.</Text>
          <IconButton icon="refresh" size="sm" variant="ghost" label="Refresh Knowledge" tooltip="Read Knowledge again" onPress={() => { void readKnowledgeRecords(b.bot, filter); void readKnowledgeSources(b.bot) }} />
        </Row>
        {failed ? <Callout tone="warning" title="Review unavailable">{failed}</Callout> : null}
        {opened ? <KnowledgeRecordView bot={b.bot} opened={opened} /> : null}
        <Row gap="xs" wrap align="end">
          <Select
            label="Records"
            value={filter.list}
            options={[{ value: 'current', label: 'Current' }, { value: 'excluded', label: 'Excluded' }]}
            onChange={value => void readKnowledgeRecords(b.bot, { ...filter, list: value === 'excluded' ? 'excluded' : 'current' })}
          />
          {filter.list === 'current' ? (
            <Select
              label="Kind"
              value={filter.kind}
              options={[{ value: 'all', label: 'All kinds' }, { value: 'page', label: 'Pages' }, { value: 'claim', label: 'Claims' }]}
              onChange={value => void readKnowledgeRecords(b.bot, { ...filter, kind: value === 'page' || value === 'claim' ? value : 'all' })}
            />
          ) : null}
        </Row>
        {!page ? (failed ? <Text muted size="sm">Records not loaded.</Text> : <Spinner label="Loading Knowledge" />) : page.state !== 'ready' ? <KnowledgeState r={page} /> : (
          <Stack gap="xs">
            <KnowledgeClosed s={page} />
            {page.withheld ? <Text muted size="xs">{`${page.withheld} record${page.withheld === 1 ? ' is' : 's are'} withheld from this provider and not listed.`}</Text> : null}
            {page.list === 'current' && page.excluded_total ? <Text muted size="xs">{`${page.excluded_total} excluded; their text is never shown.`}</Text> : null}
            {!page.records.length ? (
              <EmptyState title={page.list === 'excluded' ? 'No excluded records' : 'No records'} description={page.list === 'excluded' ? 'Nothing has been excluded.' : 'The bot has not saved anything here yet.'} />
            ) : page.records.map(r => (
              <Box key={r.id} padding="xs" radius="sm" border>
                <Stack gap="xs">
                  <Text size="sm" weight="medium">{r.state === 'excluded' ? `Excluded record ${r.id}` : (r.title ?? '')}</Text>
                  <Row gap="xs" wrap align="center">
                    <Badge tone={recordStateTone(r.state)}>{RECORD_STATE_LABEL[r.state]}</Badge>
                    {r.kind ? <Text muted size="xs">{r.claim_kind ? `${r.kind}, ${r.claim_kind}` : r.kind}</Text> : null}
                    {r.revision ? <Text muted size="xs">{`Revision ${r.revision}`}</Text> : null}
                    <Text muted size="xs">{r.state === 'excluded' ? `Excluded ${dateOf(r.excluded_at)}` : dateOf(r.event_date ?? r.updated_at)}</Text>
                    {r.expired ? <Text muted size="xs">Expired</Text> : null}
                  </Row>
                  {r.state !== 'excluded' ? <Button size="xs" variant="ghost" onPress={() => void openKnowledgeRecord(b.bot, r.id)}>{`Open ${r.title ?? 'record'}`}</Button> : null}
                </Stack>
              </Box>
            ))}
            {page.next_offset !== null ? <Button size="xs" variant="outline" onPress={() => void readKnowledgeRecords(b.bot, filter, page.next_offset!)}>More records</Button> : null}
          </Stack>
        )}
        <Collapsible title="Sources and grants" defaultOpen={false} onChange={open => { if (open) void readKnowledgeSources(b.bot) }}>
          <KnowledgeSourcesView bot={b.bot} />
        </Collapsible>
      </Stack>
    </Collapsible>
  )
}

type AwaitingEntry = {
  key: string
  title: string
  status: string
  detail: string
  path: string
}

function Awaiting({ b, nowMs }: { b: BotView; nowMs: number }) {
  const leads = b.leads ?? []
  const proposals = b.proposals ?? []
  const decisions = b.decisions ?? []
  const items: AwaitingEntry[] = [
    ...leads.map(l => ({
      key: `lead:${l.id}`,
      title: l.title,
      status: l.snoozed && l.snoozeUntil
        ? `Lead, snoozed until ${formatDateYmd(l.snoozeUntil)}`
        : `Lead${l.confidence ? `, ${l.confidence} confidence` : ''}`,
      detail: l.snoozed && l.snoozeUntil
        ? `Snoozed until ${formatDateYmd(l.snoozeUntil)}. Review in chat to confirm, reject, or defer.`
        : 'Review in chat to confirm, reject, or defer.',
      path: 'goals/LEADS.md',
    })),
    ...proposals.map(p => ({
      key: `proposal:${p.path}`,
      title: p.kind === 'skill' ? `Skill: ${p.title}` : `${p.kind === 'soul' ? 'SOUL.md' : 'USER-CORE.md'}: ${p.title}`,
      status: `Proposal${p.date ? `, ${formatRelativeTime(p.date, nowMs) ?? p.date}` : ''}`,
      detail: `Proposed${p.date ? ` on ${p.date}` : ''}. Approve or decline in chat.`,
      path: p.path,
    })),
    ...decisions.map(d => ({
      key: `decision:${d.id}`,
      title: d.title,
      status: `${formatDecisionKind(d.kind)}, ${formatFeedStatus(d.status).toLowerCase()}${d.item ? `, Item ${d.item}` : ''}`,
      detail: d.item ? `Answer Item ${d.item} in chat.` : 'Queued for daytime delivery.',
      path: `mind/inbox/${d.id}.md`,
    })),
  ]

  if (!items.length) return <Text muted size="sm">Nothing waiting for you.</Text>

  const details = read(awaitingDetails)
  const heading = b.awaiting > 0
    ? `Waiting for you (${b.awaiting})`
    : `Waiting for you (0 due, ${items.length} tracked)`

  return (
    <Collapsible title={heading} defaultOpen={true}>
      <Stack gap="xs">
        {items.map(item => {
          const detailKey = `${b.bot}:${item.key}`
          const open = own(details, detailKey) === true
          return (
            <Box key={item.key} padding="xs" radius="sm" border>
              <Stack gap="xs">
                <Text size="sm" weight="medium">{item.title}</Text>
                <Row justify="between" align="center" gap="xs">
                  <Text muted size="xs">{item.status}</Text>
                  <Button
                    size="xs"
                    variant="ghost"
                    tooltip={`File: ${item.path}`}
                    onPress={() => set(awaitingDetails, { ...read(awaitingDetails), [detailKey]: !open })}
                  >
                    {open ? 'Hide' : 'Details'}
                  </Button>
                </Row>
                {open ? (
                  <Stack gap="xs">
                    <Text muted size="xs">{item.detail}</Text>
                    <Row gap="xs" align="center" wrap>
                      <Text muted size="xs">File:</Text>
                      <Code>{item.path}</Code>
                    </Row>
                  </Stack>
                ) : null}
              </Stack>
            </Box>
          )
        })}
      </Stack>
    </Collapsible>
  )
}

function GoalTable({ goals, label = 'Goals' }: { goals: Goal[]; label?: string }) {
  return (
    <Table
      label={label}
      columns={[
        { key: 'goal', label: 'Goal', minWidth: 'md' },
        { key: 'item', label: 'Setup review', width: 'sm' },
        { key: 'status', label: 'Status', width: 'md' }
      ]}
      rows={goals.map(g => ({
        key: g.slug,
        cells: {
          goal: `${g.title}${g.parent ? ` (child of ${g.parent})` : ''}${g.openChildren?.length ? `; open child goals: ${g.openChildren.map(c => `${c.title} (${c.status})`).join(', ')}` : ''}`,
          item: formatGoalItem(g.item),
          status: formatGoalStatus(g),
        }
      }))}
    />
  )
}

function Goals({ b }: { b: BotView }) {
  const goals = b.goals ?? []
  if (!goals.length) return null
  const completed = goals.filter(g => g.completion && !g.openChildren?.length)
  const current = goals.filter(g => !g.completion || g.openChildren?.length)
  return (
    <Stack gap="xs">
      {current.length > 0 ? <GoalTable goals={current} /> : null}
      {completed.length > 0 ? (
        <Collapsible title={`Completed goals (${completed.length})`} defaultOpen={false}>
          <GoalTable goals={completed} label="Completed goals" />
        </Collapsible>
      ) : null}
    </Stack>
  )
}

async function showTask(bot: string, id: string): Promise<void> {
  const key = `${bot}:${id}`
  const epoch = taskEpoch
  const seq = (taskSeq.get(key) ?? 0) + 1
  taskSeq.set(key, seq)
  const latest = () => taskEpoch === epoch && taskSeq.get(key) === seq
  // Drop any cached detail snapshot before refreshing so stale runs, decisions
  // or grants are never shown as current while loading or after a failed reload.
  const clearedViews = { ...read(taskViews) }
  delete clearedViews[key]
  set(taskViews, clearedViews)
  set(taskLoading, { ...read(taskLoading), [key]: true })
  const clearedErrors = { ...read(taskErrors) }
  delete clearedErrors[key]
  set(taskErrors, clearedErrors)
  try {
    const detail = await plugin.request('mind.task.details', { bot, id })
    if (!latest()) return
    set(taskViews, { ...read(taskViews), [key]: detail })
  } catch (err) {
    if (latest()) set(taskErrors, { ...read(taskErrors), [key]: message(err) })
  } finally {
    if (latest()) set(taskLoading, { ...read(taskLoading), [key]: false })
  }
}

function JobDetailView({
  job,
  detail,
  reportRun,
  loading,
  error,
  nowMs,
  onRetry,
}: {
  job: Job
  detail?: TaskDetail
  reportRun?: LastRunRef | null
  loading: boolean
  error?: string
  nowMs: number
  onRetry: () => void
}) {
  // Treat a loaded detail response as an authoritative snapshot; fall back to
  // overview fields only before a detail response has loaded.
  const activeJob = detail ? detail.job : job
  const activeHealth = detail ? detail.health : job.health
  const nextLabel = formatExactNextRun(activeJob?.nextRun ?? null, nowMs)
  const healthStatus = activeHealth?.status ?? null
  const healthReason = String(activeHealth?.reason ?? '').trim() || null
  const latestHistory = detail && !detail.health && detail.history.length ? detail.history[0] : null
  const statusCodeItem = healthStatus
    ? { label: 'Status code', value: healthStatus, code: true }
    : latestHistory
      ? { label: 'Status code', value: `${latestHistory.status || 'unknown'} (Orca history)` }
      : reportRun
        ? { label: 'Status code', value: `${reportRun.status} (${reportRun.date}, report only)` }
        : { label: 'Status code', value: 'none' }
  const summaryItems = [
    { label: 'Schedule', value: activeJob?.schedule || 'Unavailable' },
    { label: 'Next run', value: nextLabel },
    statusCodeItem,
  ]
  return (
    <Box background="muted" padding="xs" radius="sm">
      <Stack gap="xs">
        <KeyValue label={`${formatJobName(activeJob)} details`} items={summaryItems} />
        {healthReason ? (
          <Stack gap="none">
            <Text size="xs" weight="medium">Health note</Text>
            {healthReason.split(/\r?\n/).map((line, i) => (
              <Text key={String(i)} size="xs">{line}</Text>
            ))}
          </Stack>
        ) : null}
        {error ? (
          <Callout tone="danger" title="Could not load job details">
            <Stack gap="xs">
              <Text size="xs">{error}</Text>
              <Row><Button size="xs" icon="refresh" tooltip="Retry loading job details" onPress={onRetry}>Retry</Button></Row>
            </Stack>
          </Callout>
        ) : null}
        {detail ? (
          <Stack gap="xs">
            <Text muted size="xs">{detail.historyLabel}</Text>
            {detail.historyError ? <Text tone="warning" size="xs">{detail.historyError}</Text> : null}
            {detail.history.length ? (
              <Stack gap="none">
                {detail.history.map((r, i) => {
                  const st = formatRunRecordStatus(r.status)
                  const when = r.at !== null ? (formatTimestampWithRelative(r.at, nowMs) ?? String(r.at)) : 'Undated'
                  return (
                    <Text key={r.id || String(i)} size="xs" muted={!r.error} tone={r.error ? 'danger' : undefined}>
                      {`${when}: ${st.label}${r.status ? ` (${r.status})` : ''}${r.error ? `; ${r.error}` : ''}`}
                    </Text>
                  )
                })}
              </Stack>
            ) : detail.historyAvailable && !detail.historyError ? (
              <Text muted size="xs">No recorded Orca runs.</Text>
            ) : null}
            <Text muted size="xs">
              {`Delivery decisions (latest 20): ${detail.decisions.map(d => `${formatDecisionKind(d.kind)}: ${formatFeedStatus(d.status).toLowerCase()}${d.item ? ` (Item ${d.item})` : ''}`).join('; ') || 'none'}`}
            </Text>
            {detail.grants.length ? (
              <Text muted size="xs">
                {`Action grants: ${detail.grants.map(g => `${g.kind}, ${g.repository}, issues ${g.issues.join(', ')}, ${g.used}/${g.max_actions}, expires ${g.expires_at}${g.revoked ? ', revoked' : ''}; approval Item ${g.item}`).join('; ')}`}
              </Text>
            ) : null}
            <Text muted size="xs">{detail.scope}</Text>
          </Stack>
        ) : loading ? (
          <Text muted size="xs">Loading run history and local evidence...</Text>
        ) : null}
      </Stack>
    </Box>
  )
}

function Jobs({ b, nowMs }: { b: BotView; nowMs: number }) {
  const jobs = b.jobs ?? []
  const runs = b.lastRuns ?? {}
  if (!jobs.length) return <Text muted size="sm">No automations mirrored in cron.d yet.</Text>
  const { pluginJobs, otherJobs } = groupJobs(jobs)
  const openMap = read(jobDetailsOpen)
  const detailsMap = read(taskViews)
  const loadingMap = read(taskLoading)
  const errorMap = read(taskErrors)

  const toggleJob = (jobId: string) => {
    const key = `${b.bot}:${jobId}`
    const next = own(openMap, key) !== true
    set(jobDetailsOpen, { ...openMap, [key]: next })
    if (next) {
      void showTask(b.bot, jobId)
    } else {
      // Cancel any in-flight detail read and clear cached state on close.
      taskSeq.set(key, (taskSeq.get(key) ?? 0) + 1)
      const nextViews = { ...read(taskViews) }
      delete nextViews[key]
      set(taskViews, nextViews)
      const nextLoading = { ...read(taskLoading) }
      delete nextLoading[key]
      set(taskLoading, nextLoading)
      const nextErrors = { ...read(taskErrors) }
      delete nextErrors[key]
      set(taskErrors, nextErrors)
    }
  }

  return (
    <Stack gap="sm">
      {pluginJobs.length > 0 ? (
        <Stack gap="xs">
          <Text size="xs" weight="semibold" muted>Background mind jobs</Text>
          {pluginJobs.map(j => {
            const run = j.lastRun ?? (j.key && Object.prototype.hasOwnProperty.call(runs, j.key) ? runs[j.key] : undefined)
            const key = `${b.bot}:${j.id}`
            const isOpen = own(openMap, key) === true
            const detail = own(detailsMap, key)
            const snapshot = isOpen ? detail : undefined
            const effectiveJob = snapshot
              ? { ...j, ...snapshot.job, health: snapshot.health, historyError: snapshot.historyError ?? undefined }
              : j
            // A detail snapshot without health or Orca history keeps the
            // local report as the run evidence.
            const latestHistory = snapshot && !snapshot.health && snapshot.history.length ? snapshot.history[0] : null
            const fallbackRun = snapshot ? (snapshot.health || latestHistory ? null : run) : run
            const summary = formatJobRunSummary(effectiveJob, fallbackRun, nowMs, latestHistory)
            const loading = own(loadingMap, key) === true
            const error = own(errorMap, key)
            const showInlineReason = summary.reasonPreview && (summary.statusTone === 'warning' || summary.statusTone === 'danger')
            return (
              <Box key={j.id} padding="xs" radius="sm" border>
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs">
                    <Row gap="xs" align="center" wrap>
                      <Text size="sm" weight="medium">{formatJobName(effectiveJob)}</Text>
                      {!effectiveJob.enabled ? <Badge tone="neutral">Off</Badge> : null}
                    </Row>
                    <Button
                      size="xs"
                      variant="ghost"
                      tooltip={summary.tooltip}
                      onPress={() => toggleJob(j.id)}
                    >
                      {isOpen ? 'Hide' : 'Details'}
                    </Button>
                  </Row>
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={summary.statusTone}>{summary.statusLabel}</Badge>
                    {summary.relativeTime ? <Text muted size="xs">{summary.relativeTime}</Text> : null}
                  </Row>
                  {showInlineReason ? <Text muted size="xs">{summary.reasonPreview}</Text> : null}
                  {isOpen ? (
                    <JobDetailView
                      job={j}
                      detail={detail}
                      reportRun={fallbackRun}
                      loading={loading}
                      error={error}
                      nowMs={nowMs}
                      onRetry={() => void showTask(b.bot, j.id)}
                    />
                  ) : null}
                </Stack>
              </Box>
            )
          })}
        </Stack>
      ) : null}
      {otherJobs.length > 0 ? (
        <Collapsible title={`Other automations (${otherJobs.length})`} defaultOpen={false}>
          <Table
            label="Other automations"
            columns={[
              { key: 'name', label: 'Automation' },
              { key: 'state', label: 'State', width: 'xs' }
            ]}
            rows={otherJobs.map(j => ({
              key: j.id,
              cells: { name: j.name, state: j.enabled ? 'On' : 'Off' }
            }))}
          />
        </Collapsible>
      ) : null}
    </Stack>
  )
}

function BotSection({ b, open, nowMs }: { b: BotView; open: boolean; nowMs: number }) {
  const working = read(busy)
  if (!b.ok) {
    return (
      <Collapsible title={b.bot} description="not found" defaultOpen={open}>
        <Callout tone="warning" title={b.bot}>
          <Stack gap="xs">
            <Text size="sm">{b.error ?? 'Not available'}</Text>
            {b.settingsPending ? <Text size="sm">{waitingText([b], false, nowMs)}</Text> : null}
          </Stack>
        </Callout>
      </Collapsible>
    )
  }
  const state = [
    b.awaiting ? `${b.awaiting} awaiting` : 'nothing awaiting',
    b.paused ? 'paused' : null,
    b.enrolled ? null : 'not enrolled',
  ].filter(Boolean).join(', ')
  const ver = formatVersion(b.version)
  const delivery = formatDeliverySummary(b.ordinaryDelivery)
  const menuOpen = own(read(runMenuOpen), b.bot) === true
  const runtimeOpen = own(read(runtimeDetailsOpen), b.bot) === true
  const closeRunMenu = () => set(runMenuOpen, { ...read(runMenuOpen), [b.bot]: false })

  const runtimeItems = [
    ...(delivery ? [
      { label: 'Ordinary posts', value: delivery.quotaLine },
      { label: 'Active hours', value: delivery.hoursLine },
    ] : []),
    ...(ver ? [
      { label: 'Runtime version', value: ver.display },
      ...(ver.hash ? [{ label: 'Runtime hash', value: ver.hash, code: true }] : []),
    ] : []),
  ]

  return (
    <Collapsible title={b.bot} description={state} defaultOpen={open || b.awaiting > 0 || b.paused === true || !b.enrolled}>
      <Stack gap="sm">
        {!b.enrolled ? (
          <Callout tone="neutral" title="Not enrolled">
            {b.applyHeld
              ? 'You unenrolled this bot, so it stays off. Press Apply settings to enroll it again, or remove it from Bots, save, and add it back.'
              : `It enrolls automatically because it is in your Bots setting. Press Apply settings to do it now.${b.applyError ? ` Last try failed: ${b.applyError}` : ''}`}
          </Callout>
        ) : null}
        {b.mirrorError ? (
          <Callout tone="warning" title="Mirrors not refreshed">
            {b.mirrorError}
          </Callout>
        ) : null}
        {b.jobModelWarning ? <Callout tone="warning" title="Job model update needs attention">{b.jobModelWarning} Press Apply settings to retry.</Callout> : null}
        {b.relationshipUpkeepWarning ? <Callout tone="warning" title="Relationship upkeep needs attention">{b.relationshipUpkeepWarning} Press Apply settings to retry. Other controls remain available.</Callout> : null}
        {b.memoryUpkeepWarning ? <Callout tone="warning" title="Memory upkeep needs attention">{b.memoryUpkeepWarning} Press Apply settings to retry. Other controls remain available.</Callout> : null}
        {b.deliveryJobMissing ? <Callout tone="warning" title="Decision delivery needs setup">Press Apply settings to add the daytime decision delivery job.</Callout> : null}
        {b.enrolled && (b.runtimeCompatible === false || b.runtimeError) ? (
          <Callout tone="warning" title="Runtime upgrade needed">
            {`Installed: ${b.version ?? 'missing'}. Plugin expects: ${b.expectedRuntime ?? 'unknown'}. ${b.runtimeError ?? ''} Press Apply settings before starting a job.`}
          </Callout>
        ) : null}
        <Row gap="xs" wrap align="center">
          {b.enrolled ? (b.paused ? <Badge tone="warning">Paused</Badge> : <Badge tone="success">Running</Badge>) : <Badge tone="neutral">Not enrolled</Badge>}
          {knowledgeBadge(b.knowledge)}
          {b.settingsPending && !b.applyHeld ? <Badge tone="warning">Settings not applied yet</Badge> : null}
          {b.messagedToday ? <Badge tone="neutral">Messaged today</Badge> : null}
          {ver ? (
            ver.hash ? (
              <Button
                size="xs"
                variant="ghost"
                tooltip={`Runtime ${ver.full}`}
                onPress={() => set(runtimeDetailsOpen, { ...read(runtimeDetailsOpen), [b.bot]: !runtimeOpen })}
              >
                {ver.display}
              </Button>
            ) : (
              <Badge tone="neutral">{ver.display}</Badge>
            )
          ) : null}
        </Row>
        <Row gap="xs" align="center">
          <Button
            size="sm"
            variant={menuOpen ? 'solid' : 'outline'}
            icon="play"
            disabled={!b.enrolled || working !== null}
            tooltip="Choose a background job to run now"
            onPress={() => set(runMenuOpen, { ...read(runMenuOpen), [b.bot]: !menuOpen })}
          >
            Run now
          </Button>
          <Button
            size="sm"
            variant="outline"
            tone={b.paused ? 'accent' : 'neutral'}
            icon={b.paused ? 'play' : 'pause'}
            disabled={!b.enrolled || working !== null}
            onPress={() => pause(b.bot, !b.paused)}
          >
            {b.paused ? 'Resume' : 'Pause'}
          </Button>
        </Row>
        {menuOpen ? (
          <Box background="muted" padding="xs" radius="sm" border>
            <Row gap="xs" wrap align="center">
              <Button size="sm" variant="ghost" icon="play" disabled={!b.enrolled || working !== null} tooltip="Run nightly Dream reflection now" onPress={() => { closeRunMenu(); void runJob(b.bot, 'dream', 'Dream') }}>
                Dream
              </Button>
              <Button size="sm" variant="ghost" icon="play" disabled={!b.enrolled || working !== null} tooltip="Run Study and lead check now" onPress={() => { closeRunMenu(); void runJob(b.bot, 'study', 'Study') }}>
                Study
              </Button>
              <Button size="sm" variant="ghost" icon="play" disabled={!b.enrolled || working !== null} tooltip="Run Skill review now" onPress={() => { closeRunMenu(); void runJob(b.bot, 'skill-review', 'Skill review') }}>
                Skill review
              </Button>
            </Row>
          </Box>
        ) : null}
        {b.ideasUpkeepWarning ? <Callout tone="warning" title="Ideas need attention">{b.ideasUpkeepWarning}</Callout> : null}
        <Awaiting b={b} nowMs={nowMs} />
        <Goals b={b} />
        <Jobs b={b} nowMs={nowMs} />
        <Feed b={b} />
        {b.enrolled ? <KnowledgeReview b={b} /> : null}
        {runtimeItems.length ? (
          <Collapsible
            title="Delivery & runtime"
            description={delivery ? delivery.summary : ver?.display}
            open={runtimeOpen}
            onChange={next => set(runtimeDetailsOpen, { ...read(runtimeDetailsOpen), [b.bot]: next })}
          >
            <KeyValue label="Delivery and runtime" items={runtimeItems} />
          </Collapsible>
        ) : null}
        <Collapsible
          title="Latest dream"
          description={b.dream ? (b.dream.date ? (formatRelativeTime(b.dream.date, nowMs) ?? b.dream.date) : 'Undated') : 'None yet'}
          disabled={!b.dream}
        >
          {b.dream?.markdown ? <Markdown content={b.dream.markdown} /> : <Text muted>No dream yet.</Text>}
        </Collapsible>
        <Collapsible
          title="Studying"
          description={b.studying ? 'Active notes' : 'None yet'}
          disabled={!b.studying}
        >
          {b.studying ? (
            <Stack gap="xs">
              <Markdown content={b.studying} />
              <Row gap="xs" align="center" wrap>
                <Text muted size="xs">File:</Text>
                <Code>goals/STUDYING.md</Code>
              </Row>
            </Stack>
          ) : (
            <Text muted>No studying notes yet.</Text>
          )}
        </Collapsible>
      </Stack>
    </Collapsible>
  )
}

function RemoteBotSection({ b, host, open, nowMs }: { b: RemoteBot; host: string; open: boolean; nowMs: number }) {
  const total = b.needsYouTotal ?? b.needsYou.length
  const count = `${total}${b.needsYouMore ? '+' : ''}`
  const state = [
    b.itemsError ? 'items unavailable' : total ? `${count} need you` : 'nothing needs you',
    b.jobsError ? 'jobs unavailable' : null,
    b.paused ? 'paused' : null,
    b.enrolled || b.jobsError ? null : 'no orca-goals jobs',
  ].filter(Boolean).join(', ')
  return (
    <Collapsible title={b.bot} description={state} defaultOpen={open || total > 0 || Boolean(b.itemsError || b.jobsError)}>
      <Stack gap="sm">
        {b.jobsError ? (
          <Callout tone="warning" title="Jobs unavailable">{`Could not read ${b.bot}'s orca-goals jobs: ${b.jobsError}`}</Callout>
        ) : !b.enrolled ? (
          <Text muted size="sm">{`No orca-goals jobs for ${b.bot} on ${host}.`}</Text>
        ) : (
          <Table
            label="Background mind jobs"
            columns={[
              { key: 'name', label: 'Job' },
              { key: 'state', label: 'State', width: 'xs' },
              { key: 'next', label: 'Next run', width: 'md' },
              { key: 'last', label: 'Last run', width: 'md' }
            ]}
            rows={b.jobs.map(j => {
              const st = j.lastRun ? formatRunRecordStatus(j.lastRun.status) : null
              const lastWhen = j.lastRun?.at ? formatTimestampWithRelative(j.lastRun.at, nowMs) : null
              const lastText = j.lastRun
                ? `${st!.label}${lastWhen ? `, ${lastWhen}` : ''}${j.lastRun.error ? `: ${j.lastRun.error}` : ''}`
                : j.historyError
                  ? `History unavailable: ${j.historyError}`
                  : 'Not run yet'
              return {
                key: j.id,
                cells: {
                  name: formatJobName({ name: j.name, ours: true }),
                  state: j.enabled ? 'On' : 'Off',
                  next: j.enabled ? formatExactNextRun(j.nextRun, nowMs) : 'Off',
                  last: lastText,
                }
              }
            })}
          />
        )}
        {b.jobs.filter(j => j.lastRun?.summary).map(j => (
          <Collapsible
            key={`summary:${j.id}`}
            title={`Last ${formatJobName({ name: j.name, ours: true })} run`}
            description={j.lastRun!.at ? (formatTimestampWithRelative(j.lastRun!.at, nowMs) ?? 'Undated') : 'Undated'}
            defaultOpen={false}
          >
            <Text>{j.lastRun!.summary!}</Text>
          </Collapsible>
        ))}
        {b.itemsError ? (
          <Callout tone="warning" title="Items unavailable">{`Could not read the items that need you: ${b.itemsError}`}</Callout>
        ) : b.needsYou.length ? (
          <List label={`Needs you (${count})`}>
            {b.needsYou.map(i => (
              <ListItem key={`item:${i.number}`} icon="flag" title={i.title} description={`Item ${i.number}. Answer in ${b.bot}'s chat.`} />
            ))}
          </List>
        ) : (
          <Text muted size="sm">No items need you.</Text>
        )}
        {!b.itemsError && (b.needsYouMore || total > b.needsYou.length) ? (
          <Text muted size="sm">{`Showing the newest ${b.needsYou.length} of ${count}. ${b.bot}'s chat has the rest.`}</Text>
        ) : null}
        <Text muted size="xs">Knowledge review is not available for another computer. Ask the bot in its chat.</Text>
      </Stack>
    </Collapsible>
  )
}

function RemotePanel({ environment, name, nowMs }: { environment: string; name: string; nowMs: number }) {
  const r = own(read(remoteViews), environment)
  const err = own(read(remoteFailures), environment)
  const loading = own(read(remoteLoading), environment) === true
  return (
    <Stack gap="sm">
      <Text muted size="xs">{`Read-only view from ${name}. Jobs and items come from Orca; bot files, Run now, and Pause stay on ${name}.`}</Text>
      {err ? <Callout tone="danger" title={`Could not read ${name}`}>{err}</Callout> : null}
      {loading && !r ? <Spinner label={`Reading ${name}`} /> : null}
      {r && !r.bots.length ? <EmptyState icon="bot" title={`No bots on ${name}`} description="Orca lists no bots on this paired server." /> : null}
      {r ? r.bots.map(b => <RemoteBotSection key={b.bot} b={b} host={name} open={r.bots.length === 1} nowMs={nowMs} />) : null}
      {r ? <Text muted size="xs">Read <RelativeTime at={r.at} />.</Text> : null}
    </Stack>
  )
}

function HostPicker({ hosts, choice }: { hosts: Hosts | null; choice: string }) {
  if (!hosts || !hosts.paired.length) return null
  const label = (name: string, bots: string[], suffix = '', unknown = false) =>
    `${name}${suffix}: ${bots.length ? `${bots.join(', ')}${unknown ? ', maybe more' : ''}` : unknown ? 'bots not listed' : 'no bots'}`
  return (
    <Select
      label="Host"
      value={choice}
      options={[
        { value: LOCAL, label: label(hosts.local.name, hosts.local.bots, ' (this computer)') },
        ...hosts.paired.map(h => ({ value: h.environment, label: label(h.name, h.bots, h.reachable === false ? ' (not reachable)' : '', h.botsUnknown === true) }))
      ]}
      onChange={chooseHost}
    />
  )
}

export default function Panel() {
  const o = read(view)
  const err = read(failure)
  const note = read(notice)
  const hosts = read(hostList)
  const choice = read(hostChoice)
  const hintOpen = read(showHostHint)
  void read(clockNow)
  if (visibility !== null) void read(visibility)
  const nowMs = nowClock()
  const remote = choice === LOCAL ? null : hosts?.paired.find(h => h.environment === choice) ?? null
  const localName = hosts?.local.name ?? 'this host'
  const hasPaired = Boolean(hosts && hosts.paired.length > 0)
  const hostHintFull = `The open chat may belong to a bot on another host. Orca does not tell plugins which chat is open, so this panel shows the host you pick${hasPaired ? ' above' : ''}, not the chat.`

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Heading level={2}>Background mind</Heading>
        <Row gap="xs" align="center">
          {!remote && o ? <Badge tone={o.awaiting ? 'accent' : 'neutral'}>{`${o.awaiting} awaiting`}</Badge> : null}
          <IconButton
            icon="info"
            size="sm"
            variant="ghost"
            label="About host selection"
            tooltip={hostHintFull}
            onPress={() => set(showHostHint, !hintOpen)}
          />
          <IconButton
            icon="refresh"
            size="sm"
            variant="ghost"
            label="Refresh"
            tooltip={remote ? `Read ${remote.name} again` : 'Refresh files and cron.d mirrors'}
            onPress={() => (remote ? loadRemote(remote.environment) : Promise.all([load(true), loadHosts()]).then(() => undefined))}
          />
        </Row>
      </Row>
      {hasPaired ? (
        <Stack gap="xs">
          <HostPicker hosts={hosts} choice={remote ? choice : LOCAL} />
          <Text muted size="xs">Shows the selected host, not the open chat.</Text>
        </Stack>
      ) : (
        <Text muted size="xs">{`Host: ${localName}. Shows this host's bots, not the open chat.`}</Text>
      )}
      {hintOpen ? (
        <Callout tone="neutral" title="Host selection">
          {hostHintFull}
        </Callout>
      ) : null}
      {read(hostsFailure) ? (
        <Callout tone="warning" title="Could not list paired hosts">
          <Stack gap="xs">
            <Text size="sm">{`${hosts ? 'The picker shows the last list read.' : 'The picker appears once paired hosts can be read.'} ${read(hostsFailure)}`}</Text>
            <Row><Button size="sm" icon="refresh" onPress={() => loadHosts()}>Retry</Button></Row>
          </Stack>
        </Callout>
      ) : null}
      {remote ? <RemotePanel environment={remote.environment} name={remote.name} nowMs={nowMs} /> : null}
      {!remote && err ? (
        <Callout tone="danger" title="Could not read the bots">
          {err}
        </Callout>
      ) : null}
      {!remote && note ? <Callout tone={note.tone}>{note.text}</Callout> : null}
      {!remote && !o && !err ? <Spinner label="Reading bot homes" /> : null}
      {!remote && o ? <Setup o={o} /> : null}
      {!remote && o && !o.bots.some(b => b.enrolled) ? (
        <EmptyState
          icon="bot"
          title={`No enrolled bots on ${localName}`}
          description="Add your bot names in Settings, Goals for Orca, Bots (for example: Alpha, Beta). Saving applies them; there is nothing else to run."
        />
      ) : null}
      {!remote && o ? o.bots.map(b => <BotSection key={b.bot} b={b} open={o.bots.length === 1} nowMs={nowMs} />) : null}
      {!remote && o ? (
        <Text muted size="xs">
          Updated <RelativeTime at={o.at} />. Approve leads and proposals in chat; Feed feedback is separate.
        </Text>
      ) : null}
    </Stack>
  )
}
