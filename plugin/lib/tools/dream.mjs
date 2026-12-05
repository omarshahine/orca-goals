// Dreaming tools (R3, R5, R6, R7, R22, R29): user_update, dream_write and
// run_report. Each tool enforces its own rule. proposal_write lives in
// proposals.mjs.
import { existsSync, readdirSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { createExclusiveInHome, removeInHome, writeInHome } from '../files.mjs'
import { resolveWritable } from '../guard.mjs'
import { botCommandLine, botShell, displayCommand } from '../platform.mjs'
import { localDate } from '../paths.mjs'
import { parseReportName, reportBase } from '../reports.mjs'
import { updateState } from '../state.mjs'
import { completionCheck, healthKey, pruneClosedGoalHealth } from '../health.mjs'

export const DREAM_SECTIONS = ['Portrait of the owner', 'How to work with the owner', 'Current frictions', 'Relationship guidance', 'Interactions to repair']
export const CITATION = /\[(chat|item|memory|digest|journal|run):[^\]\s][^\]]*\]/
const DATE = /\b\d{4}-\d{2}-\d{2}\b/
const NONE = /^\s*(?:[-*]|\d+\.)\s*(none|none yet|nothing new)\.?\s*$/i
const HEADING = /^#{1,6}\s+\S/
const COMMENT = /^\s*<!--.*-->\s*$/
export const MESSAGE_KINDS = ['lead', 'proposal', 'repair']
export const JOB_NAMES = ['dream', 'study', 'goal-checkin', 'skill-review']

function str(v, name, max = 200000) {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} is required`)
  if (v.length > max) throw new Error(`${name} is too long`)
  return v
}

function today(now) {
  return localDate(now)
}

function checkDate(date, now) {
  if (date === undefined) return today(now)
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date must be YYYY-MM-DD')
  if (date > today(now)) throw new Error('date is in the future')
  return date
}

// Split markdown into "## " sections. Returns Map(lowercased heading -> lines).
export function sections(md) {
  const map = new Map()
  let cur = null
  for (const line of md.split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) {
      cur = h[1].toLowerCase()
      map.set(cur, [])
    } else if (cur) {
      map.get(cur).push(line)
    }
  }
  return map
}

// Fixed framing lines USER.md may carry without a citation. They are the
// starter's own words, so a bot cannot slip a claim in as "framing".
export const USER_FRAMING = [
  'Shared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.',
  'The nightly Dream refreshes this file. Every claim has a date and a source.',
  // Exact historical starter wording. Keep accepting existing portraits;
  // this exception does not allow arbitrary owner names or uncited claims.
  'Shared core: `~/.orca-goals/USER-CORE.md`. Only \u004f\u006d\u0061\u0072 edits it. This file never contradicts it.',
]

// Every line with content is a claim and must cite its evidence: bullets,
// paragraphs, continuation lines and lines in any section. Only headings,
// blank lines, HTML comments, "- None." and the allowed framing lines pass
// without one.
export function uncitedClaims(lines, { needDate = false, allowed = [] } = {}) {
  return lines.filter((l) => {
    const t = l.trim()
    if (!t || HEADING.test(t) || COMMENT.test(t) || NONE.test(t) || allowed.includes(t)) return false
    return !CITATION.test(l) || (needDate && !DATE.test(l))
  })
}

export function validateDream(md) {
  const secs = sections(md)
  const missing = DREAM_SECTIONS.filter((s) => !secs.has(s.toLowerCase()))
  if (missing.length) throw new Error(`dream is missing sections: ${missing.join(', ')}`)
  const bad = uncitedClaims(md.split('\n'))
  if (bad.length) throw new Error(`every claim needs a citation like [chat:<id> YYYY-MM-DD], [item:<n>] or [memory:<file>]. Uncited: ${bad.slice(0, 3).join(' | ')}`)
}

export function validateUser(md) {
  if (!/^#\s+\S/m.test(md)) throw new Error('USER.md needs a top heading')
  if (!md.includes('USER-CORE.md')) throw new Error('USER.md must link to ~/.orca-goals/USER-CORE.md (R29)')
  const bad = uncitedClaims(md.split('\n'), { needDate: true, allowed: USER_FRAMING })
  if (bad.length) throw new Error(`each claim needs a date and a source citation. Uncited: ${bad.slice(0, 3).join(' | ')}`)
}

export function dreamTools({ bot, home, env = process.env, clock = () => new Date(), session = {} }) {
  const user_update = {
    name: 'user_update',
    description: 'Replace USER.md, your portrait of the owner. Every claim line needs a date and a source citation. It must link to ~/.orca-goals/USER-CORE.md and never contradict it.',
    inputSchema: { type: 'object', properties: { markdown: { type: 'string' } }, required: ['markdown'] },
    handler: ({ markdown }) => {
      const md = str(markdown, 'markdown')
      validateUser(md)
      writeInHome(home, 'USER.md', md.endsWith('\n') ? md : md + '\n', env)
      return { written: 'USER.md' }
    },
  }

  const dream_write = {
    name: 'dream_write',
    description: `Write tonight's alignment dream to dreams/alignment/YYYY-MM-DD.md and replace latest.md. It needs these five "## " sections: ${DREAM_SECTIONS.join(', ')}. Every bullet cites its evidence, for example [chat:<id> 2026-11-30], [item:12] or [memory:memory/topic.md]. Use "- None." for an empty section.`,
    inputSchema: { type: 'object', properties: { markdown: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD, default today' } }, required: ['markdown'] },
    handler: ({ markdown, date }) => {
      const md = str(markdown, 'markdown')
      const d = checkDate(date, clock())
      validateDream(md)
      const body = md.endsWith('\n') ? md : md + '\n'
      writeInHome(home, `dreams/alignment/${d}.md`, body, env)
      writeInHome(home, 'dreams/alignment/latest.md', `<!-- orca-goals: copy of ${d}.md -->\n${body}`, env)
      return { written: [`dreams/alignment/${d}.md`, 'dreams/alignment/latest.md'] }
    },
  }

  const run_report = {
    name: 'run_report',
    description: 'Finish a background run. Records what you did, proposed `orca bot memory forget` lines (never edit MEMORY.md yourself), and asks whether you may send today\'s one Home Chat message. Answer "send" means send exactly the returned command once; "hold" means do not message.',
    inputSchema: {
      type: 'object',
      properties: {
        job: { type: 'string', enum: JOB_NAMES },
        goal: { type: 'string', description: 'goal slug (goal-checkin only)' },
        status: { type: 'string', enum: ['ok', 'blocked', 'failed'] },
        summary: { type: 'string' },
        no_change: { type: 'boolean', description: 'Explicitly confirm required artifacts need no update after reviewing the evidence.' },
        forget: { type: 'array', items: { type: 'string' }, description: 'exact MEMORY.md fact text that looks stale or wrong' },
        message: { type: 'object', properties: { kind: { type: 'string', enum: MESSAGE_KINDS }, subject: { type: 'string' }, body: { type: 'string' } } },
      },
      required: ['job', 'status', 'summary'],
    },
    handler: ({ job, goal, status, summary, forget, message, no_change = false }) => {
      if (!JOB_NAMES.includes(job)) throw new Error(`unknown job: ${job}`)
      if (job === 'goal-checkin' && (typeof goal !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(goal))) throw new Error('goal-checkin reports need the goal slug')
      if (!['ok', 'blocked', 'failed'].includes(status)) throw new Error('status must be ok, blocked or failed')
      str(summary, 'summary', 20000)
      if (typeof no_change !== 'boolean') throw new Error('no_change must be boolean')
      const verified = status === 'ok' && completionCheck(home, job, goal, no_change, env)
      const now = clock()
      const d = today(now)
      const forgets = (Array.isArray(forget) ? forget : []).filter((f) => typeof f === 'string' && f.trim()).map((f) => displayCommand(['bot', 'memory', 'forget', '--fact', f.trim(), '--bot', bot]))
      const shell = botShell()

      let decision = 'none'
      let send = null
      if (message) {
        if (!MESSAGE_KINDS.includes(message.kind)) throw new Error(`message.kind must be one of ${MESSAGE_KINDS.join(', ')}`)
        str(message.subject, 'message.subject', 200)
        str(message.body, 'message.body', 4000)
        const hour = now.getHours()
        // The day's one message is reserved by exclusively creating a per-day
        // file (O_EXCL), so only one process can ever win it.
        if (hour < 8 || hour >= 20 || !createExclusiveInHome(home, `mind/messages/${d}.sent`, `${now.toISOString()} ${message.kind}\n`, env)) {
          decision = 'hold'
        } else {
          decision = 'send'
          const to = ['orchestration', 'send', '--to', `bot:${bot}`, '--type', 'status', '--subject', message.subject]
          if (shell === 'powershell') {
            // PowerShell cannot pass every body to a native program intact
            // (quotes, line breaks), so the body goes in a file the CLI reads.
            // If that file cannot be written, give the day's send back, so a
            // retry can still send (otherwise every retry would hold).
            let bodyFile
            try {
              bodyFile = writeInHome(home, `mind/messages/${d}-body.md`, message.body, env)
            } catch (err) {
              removeInHome(home, `mind/messages/${d}.sent`, env)
              throw err
            }
            send = botCommandLine([...to, '--body-file', bodyFile], shell)
          } else {
            send = botCommandLine([...to, '--body', message.body], shell)
          }
        }
      }

      updateState(
        home,
        (s) => {
          const next = { ...s, watermarks: { ...s.watermarks }, pendingActivity: { ...s.pendingActivity } }
          if (status === 'ok' && next.pendingActivity[job]) {
            next.watermarks[job] = Math.max(next.watermarks[job] || 0, next.pendingActivity[job])
            delete next.pendingActivity[job]
            // Which chats at the watermark's edge this run already read
            // (precheck's pendingRead), so the next digest skips them.
            const pr = (s.pendingRead || {})[job] || null
            next.readAt = { ...(s.readAt || {}), [job]: pr }
            next.pendingRead = { ...(s.pendingRead || {}) }
            delete next.pendingRead[job]
          }
          if (decision === 'send') next.lastMessageDate = d
          return next
        },
        env,
      )

      const lines = [`# ${job}${job === 'goal-checkin' ? ` ${goal}` : ''} run ${d}`, '', `- status: ${status}`, `- finished: ${now.toISOString()}`, `- message: ${decision}${message ? ` (${message.kind}: ${message.subject})` : ''}`, '', '## Summary', '', summary.trim(), '']
      if (forgets.length) lines.push('## Proposed MEMORY.md removals (the owner runs these, or says no)', '', ...forgets.map((f) => `- \`${f}\``), '')
      if (decision === 'hold') lines.push('## Held message', '', `${message.subject}: ${message.body}`, '')
      const base = reportBase(d, job, job === 'goal-checkin' ? goal : null)
      let rel = `${base}.md`
      // Continue the day's counter across both name formats: the old
      // "<base>-<n>.md" and the current "<base>~<n>.md". Starting at ~2 next to
      // an existing dream-2.md would tie with it in the panel.
      const dir = resolveWritable(home, dirname(rel), env)
      const want = parseReportName(basename(rel))
      let top = 0
      let names = []
      try {
        names = readdirSync(dir)
      } catch {}
      for (const f of names) {
        const r = parseReportName(f)
        if (r && r.date === want.date && r.key === want.key) top = Math.max(top, r.n)
      }
      if (top > 0) rel = `${base}~${top + 1}.md`
      for (let i = top + 2; existsSync(resolveWritable(home, rel, env)); i++) rel = `${base}~${i}.md`
      writeInHome(home, rel, lines.join('\n'), env)
      updateState(home, s => {
        const key = healthKey(job, goal)
        const healthStatus = status !== 'ok' ? status : verified || (no_change ? 'no_change' : 'unverified')
        return pruneClosedGoalHealth({ ...s, health: { ...(s.health || {}), [key]: { ...(s.health?.[key] || { started: now.getTime() }), finished: now.getTime(), status: healthStatus, reason: summary.trim(), report: rel, retries: session.toolErrors || 0 } } })
      }, env)
      return { report: rel, message: decision, ...(send ? { command: send, shell } : {}), forget: forgets }
    },
  }

  return [user_update, dream_write, run_report]
}

