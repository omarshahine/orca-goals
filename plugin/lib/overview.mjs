import { deliveryCount, deliveryPolicy } from './delivery-policy.mjs'
import { feedPage } from './feed.mjs'
// What the panel and status bar show (R27, R28). Reads a bot home and never
// writes it. Goals and leads come from the bot's own state and files, never
// from Orca's private items store.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readJson, readText } from './files.mjs'
import { botHome, localDate } from './paths.mjs'
import { keyFromAutomationName, parseReportName } from './reports.mjs'
import { readState } from './state.mjs'
import { listGoals } from './tools/goals.mjs'
import { pendingProposals } from './tools/proposals.mjs'
import { readLeads } from './tools/study.mjs'
import { jobHealth } from './health.mjs'

const MAX_DOC = 12 * 1024

function list(dir) {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}

function cap(text) {
  if (text == null) return null
  return text.length > MAX_DOC ? text.slice(0, MAX_DOC) + '\n\n[cut; open the file for the rest]\n' : text
}

// Leads come from the bot's versioned state (U9, lib/tools/study.mjs), the
// record LEADS.md is projected from. An open lead still waits for the owner.
export function readPanelLeads(home, env = process.env, now = new Date()) {
  const state = readState(home, env)
  return readLeads(home, env).map((l) => ({ closedGoal: l.releasedFromGoal || (l.goal && state.goals?.[l.goal]?.status === 'closed' ? l.goal : null), id: l.id, title: l.statement, status: l.status, confidence: l.confidence, open: l.status === 'open', snoozeUntil: l.snoozeUntil || null, snoozed: l.snoozeUntil > now.getTime() }))
}

// Goals: the state record joined with the owner's GOAL.md (U8, lib/tools/goals.mjs).
// item is the linked Orca item number; a goal with no item is flagged (R13).
export function readGoals(home, env = process.env) {
  return listGoals(home, env).map((g) => ({
    slug: g.slug,
    title: g.title,
    status: g.status,
    kind: g.kind,
    item: g.item ? String(g.item) : null,
    itemStatus: null,
    checkpoint: g.checkpoint,
    checkin: g.checkin,
    blocked: g.blocked,
    parent: g.parent,
    completion: g.completion,
    muted: g.muted,
    openChildren: g.openChildren,
    noItem: g.flags.includes('no-item'),
  }))
}

export function parseMirror(text) {
  const out = {}
  for (const line of (text || '').split('\n')) {
    const kv = /^([a-z_]+):\s+(.*)$/.exec(line)
    if (!kv) continue
    try {
      out[kv[1]] = JSON.parse(kv[2])
    } catch {
      out[kv[1]] = kv[2]
    }
  }
  return out
}

export function readJobs(home) {
  const dir = join(home, 'cron.d')
  return list(dir)
    .filter((f) => f.endsWith('.yaml'))
    .map((f) => parseMirror(readText(join(dir, f), '')))
    .filter((m) => typeof m.id === 'string')
    .map((m) => ({ id: m.id, name: m.name ?? m.id, key: keyFromAutomationName(m.name), enabled: m.enabled !== false, schedule: m.rrule ?? (m.once_by ? `once by ${m.once_by}` : null), nextRun: m.next_run ?? null, ours: typeof m.name === 'string' && m.name.startsWith('orca-goals:') }))
}

// Newest run report per job, keyed by reportKey (lib/reports.mjs): "dream",
// "goal-checkin learn-swift-6". Files: mind/reports/YYYY-MM-DD-<job>[--<goal>][~n].md.
export function lastRuns(home) {
  const dir = join(home, 'mind', 'reports')
  const best = {}
  for (const f of list(dir)) {
    const r = parseReportName(f)
    if (!r) continue
    // One order for both counter formats: by date, then counter, and on a tie
    // the current "~n" name over the legacy "-n" one (written later).
    const rank = `${r.date}-${String(r.n).padStart(4, '0')}-${/~\d+\.md$/.test(f) ? 1 : 0}`
    if (best[r.key] && best[r.key].rank >= rank) continue
    const status = /^- status:\s*(\w+)/m.exec(readText(join(dir, f), '') || '')
    best[r.key] = { rank, date: r.date, status: status ? status[1] : 'unknown', file: `mind/reports/${f}` }
  }
  return Object.fromEntries(Object.entries(best).map(([key, { rank, ...r }]) => [key, r]))
}

// Each job row carries its own newest report, looked up by the same key.
export function jobsWithRuns(home, env = process.env) {
  const runs = lastRuns(home)
  return readJobs(home).map((j) => ({ ...j, health: j.ours ? jobHealth(home, j.key, null, env) : null, lastRun: j.key && Object.hasOwn(runs, j.key) ? runs[j.key] : null }))
}

export function botOverview(bot, { env = process.env, now = new Date(), expectedRuntime = null } = {}) {
  let home
  try {
    home = botHome(bot, env)
  } catch (err) {
    return { bot, ok: false, error: err.message, awaiting: 0 }
  }
  const botJson = readJson(join(home, 'bot.json'), null)
  if (!botJson) return { bot, ok: false, error: 'no bot home on this host', awaiting: 0 }
  const enrolled = existsSync(join(home, 'mind', 'VERSION'))
  let state = { paused: false, lastMessageDate: null }
  try {
    if (existsSync(join(home, 'mind', 'state'))) state = readState(home, env)
  } catch {}
  const latest = readText(join(home, 'dreams', 'alignment', 'latest.md'), null)
  const dreamDate = latest ? (/copy of (\d{4}-\d{2}-\d{2})\.md/.exec(latest) || [])[1] || null : null
  let leads = []
  let goals = []
  try {
    leads = readPanelLeads(home, env, now).filter((l) => l.open)
    goals = readGoals(home, env).filter((g) => (['active', 'paused'].includes(g.status) || g.completion || g.openChildren?.length))
  } catch {}
  const proposals = pendingProposals(home)
  const decisions = Object.values(state.inbox || {}).filter(e => ['pending', 'delivered'].includes(e.status) && !['lead', 'proposal'].includes(e.source?.kind))
    .map(e => ({ id: e.id, kind: e.kind, title: e.subject, status: e.ideaHeld ? 'held' : e.status, item: e.item || null, snoozeUntil: e.snoozeUntil || null }))
  const awaiting = leads.filter(l => !l.snoozed).length + proposals.length + goals.filter((g) => g.noItem).length + decisions.filter(e => e.status === 'pending' && (!e.snoozeUntil || e.snoozeUntil <= now.getTime())).length
  return {
    bot,
    ok: true,
    enrolled,
    paused: state.paused === true,
    version: (readText(join(home, 'mind', 'VERSION'), '') || '').trim() || null,
    expectedRuntime,
    jobModelWarning: state.jobModelWarning || null,
    memoryUpkeepWarning: state.memoryUpkeepError || null,
    feed: feedPage(home, {}, env, now),
    ideasUpkeepWarning: state.ideasUpkeepError || null,
    relationshipUpkeepWarning: state.relationshipUpkeepError || null,
    deliveryJobMissing: enrolled && !jobsWithRuns(home, env).some(j => j.key === 'inbox-delivery'),
    runtimeCompatible: enrolled && expectedRuntime ? readText(join(home, 'mind/VERSION'), '').trim() === expectedRuntime : null,
    dream: latest ? { date: dreamDate, markdown: cap(latest.replace(/^<!--.*-->\n/, '')) } : null,
    studying: cap(readText(join(home, 'goals', 'STUDYING.md'), null)),
    leads,
    goals,
    proposals,
    decisions,
    jobs: jobsWithRuns(home, env),
    lastRuns: lastRuns(home),
    messagedToday: deliveryCount(home, state, now) > 0,
    ordinaryDelivery: { ...deliveryPolicy(state), sent: deliveryCount(home, state, now) },
    awaiting,
  }
}

export function overview(bots, opts = {}) {
  const list = bots.map((b) => botOverview(b, opts))
  return { bots: list, awaiting: list.reduce((n, b) => n + (b.awaiting || 0), 0), at: (opts.now || new Date()).getTime() }
}

// The status bar item for an overview (R28).
export function statusFor(o) {
  const n = o.awaiting
  const per = o.bots.filter((b) => b.awaiting).map((b) => `${b.bot}: ${b.awaiting}`)
  return {
    id: 'awaiting',
    text: n ? `Mind ${n}` : 'Mind',
    tone: n ? 'accent' : 'neutral',
    tooltip: n ? `orca-goals: ${n} awaiting you on this host (${per.join(', ')})` : 'orca-goals: nothing awaiting you on this host',
  }
}
