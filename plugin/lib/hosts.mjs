// Hosts for the panel's host picker. Orca's plugin API does not say which
// bot chat is open (issue 1), so the panel names the host it reads and lets
// the owner pick a paired Orca server. A paired server's bots are read only
// through Orca's own CLI with --environment: its bot list, its orca-goals
// automations with their newest run, and its items that need the owner. The
// bot homes on that server (dreams, leads, goals, proposals) are never read
// from here: Orca offers no supported call for them, and files are not
// scraped over ssh.

export const JOB_PREFIX = 'orca-goals: '
const SUMMARY_LIMIT = 1200
const ITEM_LIMIT = 20

const text = (value, limit) => {
  const s = typeof value === 'string' ? value.trim() : ''
  return s.length > limit ? `${s.slice(0, limit - 1)}…` : s
}

// `orca bot list` names a paired server's bots with `server: { name, on }`;
// `on` is the selector --environment takes. Bots without `server` live here.
export function hostsFrom(botList, localName) {
  const bots = Array.isArray(botList?.bots) ? botList.bots : []
  const paired = new Map()
  const local = []
  for (const b of bots) {
    if (!b || typeof b.name !== 'string') continue
    const server = b.server && typeof b.server === 'object' ? b.server : null
    if (!server) { local.push(b.name); continue }
    const environment = typeof server.on === 'string' && server.on ? server.on : typeof server.name === 'string' ? server.name : null
    if (!environment) continue
    const host = paired.get(environment) || { environment, name: typeof server.name === 'string' && server.name ? server.name : environment, bots: [], reachable: true }
    host.bots.push(b.name)
    paired.set(environment, host)
  }
  for (const u of Array.isArray(botList?.unreachable) ? botList.unreachable : []) {
    const environment = typeof u === 'string' ? u : u?.on || u?.name
    if (typeof environment !== 'string' || !environment) continue
    const host = paired.get(environment) || { environment, name: typeof u?.name === 'string' ? u.name : environment, bots: [] }
    host.reachable = false
    if (typeof u?.error === 'string') host.error = text(u.error, 200)
    paired.set(environment, host)
  }
  return {
    local: { name: typeof localName === 'string' && localName.trim() ? localName.trim() : 'this computer', bots: local.sort() },
    paired: [...paired.values()].map(h => ({ ...h, bots: h.bots.sort() })).sort((a, b) => a.name.localeCompare(b.name)),
  }
}

const runOf = (rows) => {
  const r = (Array.isArray(rows) ? rows : rows?.runs || [])[0]
  if (!r || typeof r !== 'object') return null
  const at = [r.finishedAt, r.completedAt, r.startedAt, r.scheduledFor, r.createdAt].find(v => typeof v === 'number') ?? null
  return { status: typeof r.status === 'string' ? r.status : 'unknown', at, summary: text(r.outputSnapshot?.content, SUMMARY_LIMIT) || null, error: text(r.error, 200) || null }
}

// One paired server's orca-goals view, read-only. `call(args)` runs one orca
// CLI command with --json and resolves its result (lib/orca.mjs call).
export async function readRemoteHost(call, host) {
  const env = ['--environment', host.environment]
  const listed = (await call(['bot', 'list', ...env])).bots || []
  // The server's own bots are the ones it lists without a further server.
  const bots = listed.filter(b => b && typeof b.name === 'string' && !b.server)
  const automations = await call(['automations', 'list', ...env]).then(r => (Array.isArray(r) ? r : r.automations || []))
  const views = await Promise.all(bots.map(async b => {
    const jobs = automations
      .filter(a => typeof a?.name === 'string' && a.name.startsWith(JOB_PREFIX) && a.bot?.botId === b.id)
      .sort((x, y) => x.name.localeCompare(y.name))
    const view = { bot: b.name, agent: typeof b.agent === 'string' ? b.agent : null, paused: b.paused === true, enrolled: jobs.length > 0, jobs: [], needsYou: [] }
    view.jobs = await Promise.all(jobs.map(async a => {
      const job = { id: a.id, name: a.name.slice(JOB_PREFIX.length), enabled: a.enabled !== false, nextRun: typeof a.nextRunAt === 'number' ? a.nextRunAt : null, lastRun: null }
      try { job.lastRun = runOf(await call(['automations', 'runs', '--id', a.id, '--limit', '1', ...env])) }
      catch (err) { job.historyError = text(err?.message, 200) }
      return job
    }))
    try {
      const r = await call(['bot', 'item', 'list', '--bot', b.name, '--status', 'needs-you', '--limit', String(ITEM_LIMIT), ...env])
      view.needsYou = (r.items || []).filter(i => typeof i?.number === 'number').map(i => ({ number: i.number, title: text(i.title, 200) }))
    } catch (err) { view.itemsError = text(err?.message, 200) }
    return view
  }))
  return { environment: host.environment, name: host.name, bots: views.sort((a, b) => a.bot.localeCompare(b.bot)), at: Date.now() }
}
