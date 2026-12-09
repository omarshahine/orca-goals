// The background mind panel (R27): one section per bot with its latest dream,
// STUDYING.md, leads and proposals awaiting the owner, goals with their item, and job
// health from the cron.d mirrors. Buttons run a job now or pause a bot. All data
// comes from the worker, which reads the bot homes; the panel never writes files.
import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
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
import type { TaskDetail, FeedCard, BotView, Goal, Hosts, Job, LastRunRef, Overview, RemoteBot, RemoteHost } from './protocol'

const view = atom<Overview | null>(null)
const failure = atom<string | null>(null)
const busy = atom<string | null>(null)
const notice = atom<string | null>(null)
let visibility: PanelContext['visible'] | null = null
const feedViews = atom<Record<string, { cards: FeedCard[]; next_offset: number | null; retained: number }>>({})
const feedFilters = atom<Record<string, string>>({})
const taskViews = atom<Record<string, TaskDetail>>({})
// Views are keyed by bot name, which may be any text (constructor, __proto__).
const viewOf = <T,>(map: Record<string, T>, key: string): T | undefined => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined)
const feedDetails = atom<Record<string, boolean>>({})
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
// Environment names are data: `constructor` or `toString` must never read
// an inherited property of a host-keyed record.
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function load(refreshMirrors: boolean): Promise<void> {
  try {
    set(view, await plugin.request('mind.overview', { refreshMirrors }, { timeoutMs: 60000 }))
    set(failure, null)
  } catch (err) {
    set(failure, message(err))
  }
}

async function act(key: string, run: () => Promise<string>): Promise<void> {
  set(busy, key)
  try {
    set(notice, await run())
  } catch (err) {
    set(notice, `Failed: ${message(err)}`)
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

async function loadHosts(): Promise<void> {
  // A failed discovery keeps the last host list and says so; the local
  // overview stays usable either way.
  try {
    set(hostList, await plugin.request('mind.hosts', undefined, { timeoutMs: 30000 }))
    set(hostsFailure, null)
  } catch (err) { set(hostsFailure, message(err)) }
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
  if (value !== LOCAL && !own(read(remoteViews), value)) void loadRemote(value)
}

export function setup(ctx: PanelContext): void {
  visibility = ctx.visible
  ctx.subscriptions.push(plugin.on('mind.changed', () => void load(false)))
  void load(true)
  void loadHosts()
}

async function interact(bot: string, id: string, event: 'impression' | 'click' | 'helpful' | 'unhelpful'): Promise<void> {
  const visible = visibility !== null && read(visibility) === true
  if (event === 'impression' && !visible) return
  try { await plugin.request('mind.feed.interact', { bot, id, event, visible }) }
  catch (err) { set(notice, `Feed feedback failed: ${message(err)}`) }
}
async function readFeed(bot: string, kind: string, offset = 0): Promise<void> {
  try {
    const page = await plugin.request('mind.feed.read', { bot, kind, offset })
    set(feedViews, { ...read(feedViews), [bot]: page })
    set(feedFilters, { ...read(feedFilters), [bot]: kind })
    if (visibility !== null && read(visibility) === true) await plugin.request('mind.feed.interact', { bot, ids: page.cards.map(c => c.id), event: 'impression', visible: true })
  } catch (err) { set(notice, `Feed read failed: ${message(err)}`) }
}
function Feed({ b }: { b: BotView }) {
  const page = viewOf(read(feedViews), b.bot) || b.feed
  if (!page) return null
  const details = read(feedDetails)
  const kind = viewOf(read(feedFilters), b.bot) || 'all'
  return <Collapsible title="Feed" defaultOpen={false} onChange={open => { if (open) void readFeed(b.bot, kind) }}>
    <Stack>
      <Select label="Feed filter" value={kind} options={['all', 'idea', 'research', 'reflection', 'outcome', 'delivery'].map(value => ({ value, label: value }))} onChange={value => void readFeed(b.bot, value)} />
      <Text muted size="sm">Recent cards on this host. View and feedback never accept an idea. Use its item buttons to Accept, Dismiss or choose Not now.</Text>
      {page.cards.map(c => <Stack key={c.id}>
        <Row wrap>{c.at > 0 ? <RelativeTime at={c.at} /> : <Text muted>Undated</Text>}<Text>{`${c.title} (${c.kind}, ${c.status})${c.goal ? `; goal ${c.goal}` : ''}${c.item ? `; item #${c.item}` : ''}`}</Text>
          <Button size="sm" onPress={() => { set(feedDetails, { ...read(feedDetails), [c.id]: !details[c.id] }); void interact(b.bot, c.id, 'click') }}>Details</Button>
          <Button size="sm" onPress={() => void interact(b.bot, c.id, 'helpful')}>Helpful</Button>
          <Button size="sm" onPress={() => void interact(b.bot, c.id, 'unhelpful')}>Not helpful</Button>
        </Row>
        {details[c.id] ? <Markdown content={c.text} /> : null}
      </Stack>)}
      {page.next_offset !== null ? <Button size="sm" onPress={() => void readFeed(b.bot, kind, page.next_offset!)}>Older cards</Button> : null}
    </Stack>
  </Collapsible>
}

function Awaiting({ b }: { b: BotView }) {
  const leads = b.leads ?? []
  const proposals = b.proposals ?? []
  const decisions = b.decisions ?? []
  const orphans = (b.goals ?? []).filter((g) => g.noItem)
  if (!leads.length && !proposals.length && !orphans.length && !decisions.length) return <Text muted size="sm">Nothing awaiting the owner.</Text>
  return (
    <List label={`Awaiting the owner (${b.awaiting})`}>
      {leads.map((l) => (
        <ListItem key={`lead:${l.id}`} icon="lightbulb" title={l.title} description={l.snoozed && l.snoozeUntil ? `Snoozed until ${new Date(l.snoozeUntil).toLocaleDateString()}. goals/LEADS.md` : `Lead to confirm, reject or defer${l.confidence ? `, ${l.confidence} confidence` : ''}. goals/LEADS.md`} />
      ))}
      {proposals.map((p) => (
        <ListItem key={`proposal:${p.path}`} icon="file-text" title={p.kind === 'skill' ? `Skill: ${p.title}` : `${p.kind === 'soul' ? 'SOUL.md' : 'USER-CORE.md'}: ${p.title}`} description={`Proposal${p.date ? ` from ${p.date}` : ''}. ${p.path}`} />
      ))}
      {orphans.map((g) => (
        <ListItem key={`goal:${g.slug}`} icon="flag" title={g.title} description={`Goal with no linked item. goals/${g.slug}/STATUS.md`} />
      ))}
      {decisions.map(d => (
        <ListItem key={`decision:${d.id}`} icon="file-text" title={d.title} description={`${d.kind}, ${d.status}${d.item ? `. Item #${d.item}` : '. Queued for daytime delivery'}. mind/inbox/${d.id}.md`} />
      ))}
    </List>
  )
}

function GoalTable({ goals, label = 'Goals' }: { goals: Goal[]; label?: string }) {
  return (
    <Table
      label={label}
      columns={[
        { key: 'goal', label: 'Goal' },
        { key: 'item', label: 'Item', width: 'xs' },
        { key: 'status', label: 'Status', width: 'sm' }
      ]}
      rows={goals.map((g) => ({
        key: g.slug,
        cells: { goal: `${g.title}${g.parent ? ` (child of ${g.parent})` : ''}${g.openChildren?.length ? `; remaining child work: ${g.openChildren.map(c => `${c.title} (${c.status})`).join(', ')}` : ''}`, item: g.item ? `#${g.item}` : 'none', status: `${g.completion ? 'completed' : g.status === 'paused' ? 'paused, cadence saved' : g.blocked ? `${g.status}, blocked` : g.checkin ? `${g.status}, check-ins on` : g.status}${g.muted ? ', notifications muted' : ''}` }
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
    <Stack>
      {current.length > 0 && <GoalTable goals={current} />}
      {completed.length > 0 && (
        <Collapsible title={`Completed goals (${completed.length})`} defaultOpen={false}>
          <GoalTable goals={completed} label="Completed goals" />
        </Collapsible>
      )}
    </Stack>
  )
}

function lastRunText(job: Job, run?: LastRunRef | null): string {
  const short = (text?: string) => String(text ?? '').trim().split(/\r?\n/, 1)[0].slice(0, 96)
  const history = job.historyError ? `; history unavailable: ${short(job.historyError)}` : ''
  if (job.health) {
    const retries = job.health.retries ? ` (${job.health.retries} tool retries)` : ''
    const at = job.health.finished ?? job.health.started
    const time = at === undefined ? null : new Date(at)
    const date = time ? [time.getFullYear(), time.getMonth() + 1, time.getDate()].map(n => String(n).padStart(2, '0')).join('-') : run?.date
    const reason = short(job.health.reason)
    return `${job.health.status}${date ? ` ${date}` : ''}${reason ? `: ${reason}` : ''}${retries}${history}`
  }
  if (run) return `${run.status} ${run.date} (report only)${history}`
  if (job.historyError) return `History unavailable: ${short(job.historyError)}`
  return job.ours ? 'none yet' : ''
}

async function showTask(bot: string, id: string): Promise<void> {
  try { set(taskViews, { ...read(taskViews), [`${bot}:${id}`]: await plugin.request('mind.task.details', { bot, id }) }) }
  catch (err) { set(notice, `Task details failed: ${message(err)}`) }
}
function TaskDetails({ b }: { b: BotView }) {
  return <Stack>{(b.jobs || []).filter(j => j.ours).map(j => {
    const detail = read(taskViews)[`${b.bot}:${j.id}`]
    return <Collapsible key={j.id} title={`Task details: ${j.name}`} defaultOpen={false} onChange={open => { if (open) void showTask(b.bot, j.id) }}>
      <Stack>
        <Text>{`Schedule: ${j.schedule || 'unavailable'}; next run: ${j.nextRun || 'unavailable'}`}</Text>
        {detail ? <Stack>
          <Text>{detail.scope}</Text>
          <Text>{`Local health: ${detail.health?.status || 'no local evidence'}${detail.health?.reason ? `: ${detail.health.reason}` : ''}`}</Text>
          <Text>{detail.historyLabel}</Text>
          {detail.historyError ? <Text>{detail.historyError}</Text> : null}
          {detail.history.map((r, i) => <Text key={r.id || String(i)}>{`${r.at || 'Undated'}: ${r.status || 'unknown'}${r.error ? `; ${r.error}` : ''}`}</Text>)}
          <Text>{`Delivery decisions (latest 20): ${detail.decisions.map(d => `${d.kind}: ${d.status}${d.item ? ` (item #${d.item})` : ''}`).join('; ') || 'none'}`}</Text>
          <Text>{`Existing action grants: ${detail.grants.map(g => `${g.kind}, ${g.repository}, issues ${g.issues.join(', ')}, ${g.used}/${g.max_actions}, expires ${g.expires_at}${g.revoked ? ', revoked' : ''}; approval item #${g.item}`).join('; ') || 'none'}`}</Text>
        </Stack> : <Text muted>Open to load bounded history and current local evidence.</Text>}
      </Stack>
    </Collapsible>
  })}</Stack>
}

function Jobs({ b }: { b: BotView }) {
  const jobs = b.jobs ?? []
  const runs = b.lastRuns ?? {}
  if (!jobs.length) return <Text muted size="sm">No automations mirrored in cron.d yet.</Text>
  return (
    <Stack><Table
      label="Jobs"
      columns={[
        { key: 'name', label: 'Job' },
        { key: 'state', label: 'State', width: 'xs' },
        { key: 'last', label: 'Last run', width: 'sm' }
      ]}
      rows={jobs.map((j) => {
        // The worker matches each job to its newest report by one shared key
        // (lib/reports.mjs); older overviews only had lastRuns by key.
        const run = j.lastRun ?? (j.key ? runs[j.key] : undefined)
        return {
          key: j.id,
          cells: { name: j.name, state: j.enabled ? 'on' : 'off', last: lastRunText(j, run) }
        }
      })}
    /><TaskDetails b={b} /></Stack>
  )
}

function BotSection({ b, open }: { b: BotView; open: boolean }) {
  const working = read(busy)
  if (!b.ok) {
    return (
      <Collapsible title={b.bot} description="not found" defaultOpen={open}>
        <Callout tone="warning" title={b.bot}>
          {b.error ?? 'Not available'}
        </Callout>
      </Collapsible>
    )
  }
  const state = [b.awaiting ? `${b.awaiting} awaiting` : 'nothing awaiting', b.paused ? 'paused' : null, b.enrolled ? null : 'not enrolled'].filter(Boolean).join(', ')
  return (
    <Collapsible title={b.bot} description={state} defaultOpen={open || b.awaiting > 0 || b.paused === true || !b.enrolled}>
      <Stack gap="sm">
        {!b.enrolled ? (
          <Callout tone="neutral" title="Not enrolled">
            Run "orca-goals: Enroll or reconcile bots" from the palette.
          </Callout>
        ) : null}
        {b.mirrorError ? (
          <Callout tone="warning" title="Mirrors not refreshed">
            {b.mirrorError}
          </Callout>
        ) : null}
        {b.jobModelWarning ? <Callout tone="warning" title="Job model update needs attention">{b.jobModelWarning} Retry Enroll or reconcile bots.</Callout> : null}
        {b.relationshipUpkeepWarning ? <Callout tone="warning" title="Relationship upkeep needs attention">{b.relationshipUpkeepWarning} Retry Enroll or reconcile bots. Other controls remain available.</Callout> : null}
        {b.memoryUpkeepWarning ? <Callout tone="warning" title="Memory upkeep needs attention">{b.memoryUpkeepWarning} Retry Enroll or reconcile bots. Other controls remain available.</Callout> : null}
        {b.deliveryJobMissing ? <Callout tone="warning" title="Decision delivery needs setup">Run Enroll or reconcile bots to add the daytime decision delivery job.</Callout> : null}
        {b.enrolled && (b.runtimeCompatible === false || b.runtimeError) ? (
          <Callout tone="warning" title="Runtime upgrade needed">
            {`Installed: ${b.version ?? 'missing'}. Plugin expects: ${b.expectedRuntime ?? 'unknown'}. ${b.runtimeError ?? ''} Run Enroll or reconcile bots before starting a job.`}
          </Callout>
        ) : null}
        <Row gap="xs" wrap>
          {b.paused ? <Badge tone="warning">Paused</Badge> : <Badge tone="success">Running</Badge>}
          {b.messagedToday ? <Badge tone="neutral">Messaged today</Badge> : null}
          {b.version ? <Badge tone="neutral">{`v${b.version}`}</Badge> : null}
        </Row>
        <Row gap="xs" wrap>
          <Button size="sm" icon="play" disabled={!b.enrolled || working !== null} onPress={() => runJob(b.bot, 'dream', 'Dream')}>
            Run Dream now
          </Button>
          <Button size="sm" icon="play" disabled={!b.enrolled || working !== null} onPress={() => runJob(b.bot, 'study', 'Study')}>
            Run Study now
          </Button>
          <Button size="sm" icon="play" disabled={!b.enrolled || working !== null} onPress={() => runJob(b.bot, 'skill-review', 'Skill review')}>
            Run Skill review now
          </Button>
          <Button size="sm" variant="outline" tone={b.paused ? 'accent' : 'neutral'} icon={b.paused ? 'play' : 'pause'} disabled={!b.enrolled || working !== null} onPress={() => pause(b.bot, !b.paused)}>
            {b.paused ? 'Resume' : 'Pause'}
          </Button>
        </Row>
        {b.ideasUpkeepWarning ? <Callout tone="warning" title="Ideas need attention">{b.ideasUpkeepWarning}</Callout> : null}
        {b.ordinaryDelivery ? <Text muted size="sm">{`Ordinary sends: ${b.ordinaryDelivery.sent}/${b.ordinaryDelivery.limit} today; waking window ${b.ordinaryDelivery.start}-${b.ordinaryDelivery.end} (${b.ordinaryDelivery.timezone}). Per bot on this host.`}</Text> : null}
        <Feed b={b} />
        <Awaiting b={b} />
        <Goals b={b} />
        <Jobs b={b} />
        <Collapsible title="Latest dream" description={b.dream ? (b.dream.date ?? 'undated') : 'none yet'} disabled={!b.dream}>
          {b.dream?.markdown ? <Markdown content={b.dream.markdown} /> : <Text muted>No dream yet.</Text>}
        </Collapsible>
        <Collapsible title="Studying" description={b.studying ? 'goals/STUDYING.md' : 'none yet'} disabled={!b.studying}>
          {b.studying ? <Markdown content={b.studying} /> : <Text muted>No STUDYING.md yet.</Text>}
        </Collapsible>
      </Stack>
    </Collapsible>
  )
}

const when = (ms: number | null) => (ms === null ? 'none' : new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))

function RemoteBotSection({ b, host, open }: { b: RemoteBot; host: string; open: boolean }) {
  const total = b.needsYouTotal ?? b.needsYou.length
  const count = `${total}${b.needsYouMore ? '+' : ''}`
  const state = [b.itemsError ? 'items unavailable' : total ? `${count} need you` : 'nothing needs you', b.jobsError ? 'jobs unavailable' : null, b.paused ? 'paused' : null, b.enrolled || b.jobsError ? null : 'no orca-goals jobs'].filter(Boolean).join(', ')
  return (
    <Collapsible title={b.bot} description={state} defaultOpen={open || total > 0 || Boolean(b.itemsError || b.jobsError)}>
      <Stack gap="sm">
        {b.jobsError ? <Callout tone="warning" title="Jobs unavailable">{`Could not read ${b.bot}'s orca-goals jobs: ${b.jobsError}`}</Callout> : !b.enrolled ? <Text muted size="sm">{`No orca-goals jobs for ${b.bot} on ${host}.`}</Text> : (
          <Table
            label="Jobs"
            columns={[
              { key: 'name', label: 'Job' },
              { key: 'state', label: 'State', width: 'xs' },
              { key: 'next', label: 'Next run', width: 'sm' },
              { key: 'last', label: 'Last run', width: 'sm' }
            ]}
            rows={b.jobs.map(j => ({
              key: j.id,
              cells: { name: j.name, state: j.enabled ? 'on' : 'off', next: j.enabled ? when(j.nextRun) : 'off', last: j.lastRun ? `${j.lastRun.status} ${when(j.lastRun.at)}${j.lastRun.error ? `: ${j.lastRun.error}` : ''}` : j.historyError ? `History unavailable: ${j.historyError}` : 'none yet' }
            }))}
          />
        )}
        {b.jobs.filter(j => j.lastRun?.summary).map(j => (
          <Collapsible key={`summary:${j.id}`} title={`Last ${j.name} run`} description={when(j.lastRun!.at)} defaultOpen={false}>
            <Text>{j.lastRun!.summary!}</Text>
          </Collapsible>
        ))}
        {b.itemsError ? <Callout tone="warning" title="Items unavailable">{`Could not read the items that need you: ${b.itemsError}`}</Callout> : b.needsYou.length ? (
          <List label={`Needs you (${count})`}>
            {b.needsYou.map(i => <ListItem key={`item:${i.number}`} icon="flag" title={i.title} description={`Item #${i.number}. Answer it in ${b.bot}'s chat.`} />)}
          </List>
        ) : <Text muted size="sm">No items need you.</Text>}
        {!b.itemsError && (b.needsYouMore || total > b.needsYou.length) ? <Text muted size="sm">{`Showing the newest ${b.needsYou.length} of ${count}. ${b.bot}'s chat has the rest.`}</Text> : null}
      </Stack>
    </Collapsible>
  )
}

function RemotePanel({ environment, name }: { environment: string; name: string }) {
  const r = own(read(remoteViews), environment)
  const err = own(read(remoteFailures), environment)
  const loading = own(read(remoteLoading), environment) === true
  return (
    <Stack gap="sm">
      <Text muted size="sm">{`Read through Orca from ${name}: each bot's orca-goals jobs, their newest runs and the items that need you. Dreams, leads, goals and proposals stay in the bot's files on ${name}; Orca offers no supported way to read them from here. Run now and Pause work only on the host where the bot lives.`}</Text>
      {err ? <Callout tone="danger" title={`Could not read ${name}`}>{err}</Callout> : null}
      {loading && !r ? <Spinner label={`Reading ${name}`} /> : null}
      {r && !r.bots.length ? <EmptyState icon="bot" title={`No bots on ${name}`} description="Orca lists no bots on this paired server." /> : null}
      {r ? r.bots.map(b => <RemoteBotSection key={b.bot} b={b} host={name} open={r.bots.length === 1} />) : null}
      {r ? <Text muted size="xs">Read <RelativeTime at={r.at} />.</Text> : null}
    </Stack>
  )
}

function HostPicker({ hosts, choice }: { hosts: Hosts | null; choice: string }) {
  if (!hosts || !hosts.paired.length) return null
  const label = (name: string, bots: string[], suffix = '', unknown = false) => `${name}${suffix}: ${bots.length ? `${bots.join(', ')}${unknown ? ', maybe more' : ''}` : unknown ? 'bots not listed' : 'no bots'}`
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
  const remote = choice === LOCAL ? null : hosts?.paired.find(h => h.environment === choice) ?? null
  const localName = hosts?.local.name ?? 'this host'
  const hostName = remote ? remote.name : localName
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{`Bots on ${hostName}`}</Heading>
        <Row gap="xs" align="center">
          {!remote && o ? <Badge tone={o.awaiting ? 'accent' : 'neutral'}>{`${o.awaiting} awaiting on ${localName}`}</Badge> : null}
          <IconButton icon="refresh" label="Refresh" tooltip={remote ? `Read ${remote.name} again` : 'Refresh files and cron.d mirrors'} onPress={() => (remote ? loadRemote(remote.environment) : Promise.all([load(true), loadHosts()]).then(() => undefined))} />
        </Row>
      </Row>
      <HostPicker hosts={hosts} choice={remote ? choice : LOCAL} />
      {read(hostsFailure) ? (
        <Callout tone="warning" title="Could not list paired hosts">
          <Stack gap="xs">
            <Text size="sm">{`${hosts ? 'The picker shows the last list read.' : 'The picker appears once paired hosts can be read.'} ${read(hostsFailure)}`}</Text>
            <Row><Button size="sm" icon="refresh" onPress={() => loadHosts()}>Retry</Button></Row>
          </Stack>
        </Callout>
      ) : null}
      <Text muted size="sm">{`The open chat may belong to a bot on another host. Orca does not tell plugins which chat is open, so this panel shows the host you pick${hosts?.paired.length ? ' above' : ''}, not the chat.`}</Text>
      {remote ? <RemotePanel environment={remote.environment} name={remote.name} /> : null}
      {!remote && err ? (
        <Callout tone="danger" title="Could not read the bots">
          {err}
        </Callout>
      ) : null}
      {!remote && note ? <Callout tone={note.startsWith('Failed') ? 'danger' : 'success'}>{note}</Callout> : null}
      {!remote && !o && !err ? <Spinner label="Reading bot homes" /> : null}
      {!remote && o && !o.bots.some((b) => b.enrolled) ? <EmptyState icon="bot" title={`No enrolled bots to show on ${localName}`} description="Choose local bot names in the orca-goals Bots setting, then run Enroll or reconcile bots." /> : null}
      {!remote && o ? o.bots.map((b) => <BotSection key={b.bot} b={b} open={o.bots.length === 1} />) : null}
      {!remote && o ? (
        <Text muted size="xs">
          Read <RelativeTime at={o.at} />. Approve leads and proposals in the bot's chat; Feed feedback is separate from approval.
        </Text>
      ) : null}
    </Stack>
  )
}
