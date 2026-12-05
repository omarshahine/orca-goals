import { readJobs } from './overview.mjs'
import { jobHealth } from './health.mjs'
import { readState } from './state.mjs'
const text = value => typeof value === 'string' ? value.slice(0, 512) : null
export async function taskDetails(home, id, { env = process.env, history, now = Date.now() } = {}) {
  const job = readJobs(home).find(j => j.id === id && j.ours)
  if (!job) throw new Error('no plugin task with that id on this bot')
  let rows = null, historyError = null
  try { rows = history ? await history(id) : null }
  catch (err) { historyError = String(err.message).slice(0, 512) }
  const supported = Array.isArray(rows)
  const runs = (supported ? rows : []).slice(0, 20).map(r => ({ id: text(r.id), status: text(r.status), at: r.startedAt ?? r.createdAt ?? null, finishedAt: r.finishedAt ?? null, error: text(r.error) }))
  const state = readState(home, env), slug = job.key?.startsWith('goal-checkin ') ? job.key.slice(13) : null
  const grants = slug ? Object.values(state.actionGrants || {}).filter(g => g.slug === slug).sort((a, b) => Number(Boolean(a.revoked)) - Number(Boolean(b.revoked)) || (Date.parse(b.expires_at) || 0) - (Date.parse(a.expires_at) || 0) || String(a.id).localeCompare(String(b.id))).slice(0, 20).map(g => ({ id: g.id, kind: g.kind, repository: g.repository, issues: g.issues, account: g.account, expires_at: g.expires_at, used: g.used, max_actions: g.max_actions, revoked: g.revoked || null, item: g.item })) : []
  const decisions = Object.values(state.inbox || {}).filter(d => !slug || d.goal === slug).sort((a, b) => b.createdAt - a.createdAt).slice(0, 20).map(d => ({ id: d.id, kind: d.kind, status: d.status, item: d.item || null }))
  return { job, health: jobHealth(home, job.key, supported ? rows[0] || null : null, env, now), history: runs, historyAvailable: supported, historyLabel: supported ? 'Newest available Orca runs (up to 20)' : 'Orca history unavailable; local contract evidence only', historyError, decisions, grants, scope: 'This bot on this host. Read-only details; no approval or action is granted.' }
}
