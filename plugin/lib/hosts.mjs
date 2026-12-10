// Hosts for the panel's host picker. Orca's plugin API does not say which
// bot chat is open (issue 1), so the panel names the host it reads and lets
// the owner pick a paired Orca server. A paired server's bots are read only
// through Orca's own CLI with --environment: its bot list, its orca-goals
// automations with their newest run, and its items that need the owner. The
// bot homes on that server (dreams, leads, goals, proposals) are never read
// from here: Orca offers no supported call for them, and files are not
// scraped over ssh.
import { orcaBotArgs } from './bot-names.mjs'

export const JOB_PREFIX = 'orca-goals: '
const SUMMARY_LIMIT = 1200
const ITEM_LIMIT = 20
// One refresh shares this many Orca CLI processes across all bots and jobs,
// and each call gets its own deadline, so a server with many bots and goal
// jobs never starts a burst of processes or waits on one stuck call.
export const REMOTE_CONCURRENCY = 4
export const REMOTE_CALL_TIMEOUT_MS = 30000

// A whole remote read must answer before the panel's 120 s request deadline,
// so it stops waiting at this budget and returns what has arrived.
export const REMOTE_BUDGET_MS = 90000

const timeoutError = message => Object.assign(new Error(`timeout: ${message}`), { code: 'timeout' })

// The worker makes one of these and shares it across every remote refresh,
// so overlapping refreshes never add processes beyond `concurrency`. A call
// may carry a deadline: if its turn comes after that, it is skipped without
// starting a process, so a superseded or over-budget read leaves no backlog.
export function limitCalls(call, { concurrency = REMOTE_CONCURRENCY, timeoutMs = REMOTE_CALL_TIMEOUT_MS } = {}) {
  let active = 0
  const waiting = []
  const release = () => {
    const next = waiting.shift()
    if (next) next()
    else active--
  }
  return async (args, { deadline = null } = {}) => {
    if (active >= concurrency) await new Promise((resolve, reject) => {
      let timer
      const ready = () => { clearTimeout(timer); resolve() }
      waiting.push(ready)
      if (deadline !== null) timer = setTimeout(() => {
        const pos = waiting.indexOf(ready)
        if (pos !== -1) waiting.splice(pos, 1)
        reject(timeoutError('not read within the refresh budget'))
      }, Math.max(0, deadline - Date.now()))
    })
    else active++
    let timer
    let running
    try {
      if (deadline !== null && Date.now() >= deadline) throw timeoutError('not read within the refresh budget')
      running = Promise.resolve().then(() => call(args))
      // A deadline ends the caller's wait, not the CLI process. The shared
      // slot remains occupied until that process resolves or rejects.
      running.then(release, release)
      return await Promise.race([
        running,
        new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError(`orca ${args.slice(0, 2).join(' ')} exceeded its read budget`)), Math.max(0, Math.min(timeoutMs, deadline === null ? Infinity : deadline - Date.now()))) }),
      ])
    } finally {
      clearTimeout(timer)
      if (!running) release()
    }
  }
}

const text = (value, limit) => {
  const s = typeof value === 'string' ? value.trim() : ''
  return s.length > limit ? `${s.slice(0, limit - 1)}…` : s
}

// Paired servers come from `orca environment list` (this computer's saved
// pairings, with stable ids), so a reachable server with no bots still shows.
// `orca bot list` adds each server's bots (`server: { name, on }`, where `on`
// is the server's name or id) and lists unreachable servers; a server it
// names that is not saved still shows, keyed by `on`. Bots without `server`
// live on this computer. `environment` is the --environment selector: the
// saved id when there is one.
export function hostsFrom(botList, localName, environments = null) {
  const bots = Array.isArray(botList?.bots) ? botList.bots : []
  const paired = new Map()
  // Ids are unique; a display name can belong to more than one pairing.
  // A row that names an ambiguous name is not given to any of them: the
  // read by stable id then shows that server's own bots and reachability.
  const ids = new Map()
  const names = new Map()
  const AMBIGUOUS = Symbol('ambiguous')
  const ambiguousNames = new Set()
  const saved = Array.isArray(environments?.environments) ? environments.environments : Array.isArray(environments) ? environments : []
  for (const e of saved) {
    const id = typeof e?.id === 'string' && e.id ? e.id : null
    const name = typeof e?.name === 'string' && e.name ? e.name : id
    if (!id && !name) continue
    const host = { environment: id || name, name, bots: [], reachable: true }
    paired.set(host.environment, host)
    if (id) ids.set(id, host)
    if (name) names.set(name, names.has(name) ? AMBIGUOUS : host)
  }
  const hostFor = (on, name) => {
    if (ids.has(on)) return ids.get(on)
    for (const key of [on, name]) {
      if (!key || !names.has(key)) continue
      const match = names.get(key)
      if (match === AMBIGUOUS) { ambiguousNames.add(key); return null }
      return match
    }
    // A server Orca names that is not a saved pairing here.
    const host = { environment: on, name: name || on, bots: [], reachable: true }
    paired.set(on, host)
    ids.set(on, host)
    return host
  }
  const local = []
  for (const b of bots) {
    if (!b || typeof b.name !== 'string') continue
    const server = b.server && typeof b.server === 'object' ? b.server : null
    if (!server) { local.push(b.name); continue }
    const serverName = typeof server.name === 'string' && server.name ? server.name : null
    const on = typeof server.on === 'string' && server.on ? server.on : serverName
    if (!on) continue
    hostFor(on, serverName)?.bots.push(b.name)
  }
  for (const u of Array.isArray(botList?.unreachable) ? botList.unreachable : []) {
    const name = typeof u?.name === 'string' && u.name ? u.name : null
    const on = typeof u === 'string' ? u : (typeof u?.on === 'string' && u.on) || name
    if (typeof on !== 'string' || !on) continue
    const host = hostFor(on, name)
    if (!host) continue
    host.reachable = false
    if (typeof u?.error === 'string') host.error = text(u.error, 200)
  }
  return {
    local: { name: typeof localName === 'string' && localName.trim() ? localName.trim() : 'this computer', bots: local.sort() },
    paired: [...paired.values()].map(h => {
      const shared = names.get(h.name) === AMBIGUOUS
      const out = { ...h, bots: [...h.bots].sort() }
      // Two pairings with one display name get a short id suffix, and when
      // Orca named bots or an outage only by that shared name, the list for
      // each is unknown rather than empty.
      if (shared) out.name = `${h.name} (${h.environment.slice(0, 8)})`
      if (shared && ambiguousNames.has(h.name)) out.botsUnknown = true
      return out
    }).sort((a, b) => a.name.localeCompare(b.name)),
  }
}

const runOf = (rows) => {
  const r = (Array.isArray(rows) ? rows : rows?.runs || [])[0]
  if (!r || typeof r !== 'object') return null
  const at = [r.finishedAt, r.completedAt, r.startedAt, r.scheduledFor, r.createdAt].find(v => typeof v === 'number') ?? null
  return { status: typeof r.status === 'string' ? r.status : 'unknown', at, summary: text(r.outputSnapshot?.content, SUMMARY_LIMIT) || null, error: text(r.error, 200) || null }
}

// One paired server's orca-goals view, read-only. `call(args, { deadline })`
// runs one orca CLI command with --json and resolves its result; the worker
// passes its shared limitCalls pool. Jobs and items are read independently:
// a failure in one never hides the other. After `budgetMs` the read returns
// what has arrived and marks each section still pending as timed out.
export async function readRemoteHost(call, host, { budgetMs = REMOTE_BUDGET_MS } = {}) {
  const deadline = Date.now() + budgetMs
  const run = args => call(args, { deadline })
  const env = ['--environment', host.environment]
  const pendingNote = 'timeout: not read within the refresh budget'
  let budgetTimer
  const budget = new Promise(resolve => { budgetTimer = setTimeout(resolve, Math.max(0, deadline - Date.now())) })
  try {
    const late = Symbol('late')
    const listed = await Promise.race([run(['bot', 'list', ...env]), budget.then(() => late)])
    if (listed === late) throw timeoutError(`${host.name} did not list its bots in time`)
    // The server's own bots are the ones it lists without a further server.
    const bots = (listed?.bots || []).filter(b => b && typeof b.name === 'string' && !b.server)
    const views = bots.map(b => ({ id: b.id, view: { bot: b.name, agent: typeof b.agent === 'string' ? b.agent : null, paused: b.paused === true, enrolled: false, jobs: [], jobsError: pendingNote, needsYou: [], needsYouTotal: 0, needsYouMore: false, itemsError: pendingNote } }))
    // Discover jobs ahead of the per-bot inbox backlog.
    const automationList = run(['automations', 'list', ...env])
    automationList.catch(() => {})

    const items = views.map(async ({ id, view }) => {
      try {
        // One extra row shows whether the list goes past what the panel shows.
        // Orca matches a name by its own rules, so a row without an ID has
        // no inbox query that is sure to be this bot's.
        if (typeof id !== 'string' || !id) throw new Error('the bot list gave no ID for this bot')
        const r = await run(['bot', 'item', 'list', ...orcaBotArgs(id), '--status', 'needs-you', '--limit', String(ITEM_LIMIT + 1), ...env])
        // A success without an item list is an unreadable inbox, not an empty one.
        if (!Array.isArray(r?.items)) throw new Error('unexpected answer from orca bot item list: no items')
        const rows = r.items.filter(i => typeof i?.number === 'number').map(i => ({ number: i.number, title: text(i.title, 200) }))
        view.needsYou = rows.slice(0, ITEM_LIMIT)
        // Orca's per-status counts give the exact total when it sends them;
        // otherwise the panel can only say "20+".
        const total = r.counts?.needs_you
        if (Number.isInteger(total) && total >= view.needsYou.length) view.needsYouTotal = total
        else {
          view.needsYouTotal = view.needsYou.length
          view.needsYouMore = rows.length > ITEM_LIMIT || typeof r.nextCursor === 'string'
        }
        delete view.itemsError
      } catch (err) { view.itemsError = text(err?.message, 200) || 'unavailable' }
    })

    const jobs = (async () => {
      let automations
      try { automations = await automationList.then(r => (Array.isArray(r) ? r : r.automations || [])) }
      catch (err) {
        for (const { view } of views) view.jobsError = text(err?.message, 200) || 'unavailable'
        return
      }
      await Promise.all(views.map(async ({ id, view }) => {
        const mine = automations
          .filter(a => typeof a?.name === 'string' && a.name.startsWith(JOB_PREFIX) && a.bot?.botId === id)
          .sort((x, y) => x.name.localeCompare(y.name))
        view.enrolled = mine.length > 0
        view.jobs = mine.map(a => ({ id: a.id, name: a.name.slice(JOB_PREFIX.length), enabled: a.enabled !== false, nextRun: typeof a.nextRunAt === 'number' ? a.nextRunAt : null, lastRun: null, historyError: pendingNote }))
        delete view.jobsError
        await Promise.all(mine.map(async (a, i) => {
          const job = view.jobs[i]
          try { job.lastRun = runOf(await run(['automations', 'runs', '--id', a.id, '--limit', '1', ...env])); delete job.historyError }
          catch (err) { job.historyError = text(err?.message, 200) || 'unavailable' }
        }))
      }))
    })()

    await Promise.race([Promise.all([jobs, ...items]), budget])
    // A copy: calls still in flight after the budget must not change the answer.
    return structuredClone({ environment: host.environment, name: host.name, bots: views.map(v => v.view).sort((a, b) => a.bot.localeCompare(b.bot)), at: Date.now() })
  } finally { clearTimeout(budgetTimer) }
}
