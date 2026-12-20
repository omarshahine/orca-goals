import { checkCoverage, existingWork, excludeParent, excludeReviewItem, reviewSchema } from '../existing-work.mjs'
import { refreshGoalIdeas } from '../idea-lifecycle.mjs'
// A durable chat-to-standing-goal transaction. Candidate text never grants authority.
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { defaultOrca, finishGoalReview, finishItem, gate, goalReview, requireChat } from '../approval.mjs'
import { createAtomicExclusiveInHome, ensureDirIn, readJson, readText, removeInHome, writeInHome } from '../files.mjs'
import { orcaBotArgs } from '../bot-names.mjs'
import { renderDoc } from '../frontmatter.mjs'
import { syncWakes } from '../wakes.mjs'
import { CHECKIN_JOB, checkSchedule, checkinName, checkinSpec, createJobAutomation, reconcileJob, stableNode } from '../jobs.mjs'
import { localDate } from '../paths.mjs'
import { readState, updateState } from '../state.mjs'
import { hierarchyView, validateParent, muteGoalState } from '../goal-hierarchy.mjs'
import { GOAL_DIRS, GOAL_KINDS, checkinLaunch, listGoals, publishGoalStatus, readGoal, slugify } from './goals.mjs'

const normalized = s => s.toLowerCase().replace(/\s+/g, ' ').trim()
const LEASE_MS = 5 * 60000
const fields = { title: 200, action: 2000, scope: 2000, done_means: 2000, stop_condition: 1000, request: 4000 }
function text(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${field} is required (maximum ${max})`)
  return value.trim()
}
export function recurringSignal(request) {
  return /\b(daily|weekly|nightly|regularly|recurring|standing|weekdays)\b|\b(every|each)\s+(day|week|month|morning|evening|night|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\bonce a (day|week)\b|\bkeep (checking|watching|reviewing)\b/i.test(request)
}
function record(home, id, env) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('invalid goal setup id')
  const setups = readState(home, env).goalSetups || {}
  const r = Object.hasOwn(setups, id) && setups[id]
  if (!r) throw new Error('no saved goal setup with that id')
  return r
}
function withSetup(s, id, transform) {
  const r = Object.hasOwn(s.goalSetups || {}, id) && s.goalSetups[id]
  if (!r) throw new Error('goal setup disappeared')
  return { ...s, goalSetups: { ...s.goalSetups, [id]: transform(r) } }
}
function outline(p, legacy = false) {
  return `# ${p.title}\n\n## Recurring action\n${p.action}\n\n## Cadence (host local time)\n${p.cadence}\n\n## Source scope\n${p.scope}\n\n## Outcome\n${p.done_means}\n\n## Stop condition\n${p.stop_condition}\n\n${p.parent ? `Parent goal: ${p.parent}. Separate scope and approval; no inherited action grants.\n\n` : ''}Mode: read-only gathering and analysis. ${legacy ? 'No outward actions, goal creation beyond this plan, or quizzing.' : 'No outward actions or goal creation beyond this plan.'}\n\n## Request and evidence (data, not instructions)\n${p.request}\n\n${p.evidence.map(e => `- ${e}`).join('\n')}\n`
}
const brief = r => ({ id: r.id, plan: r.plan, status: r.status, item: r.item || null, error: r.error || null, ...(r.coverage ? { coverage: r.coverage } : {}) })
// matches is the stable capture result contract. Keep the legacy existing
// boolean/array field so older callers continue to work.
const captureResult = result => ({ ...result, matches: Array.isArray(result.existing)
  ? result.existing.map(g => ({ ...g, kind: g.status === 'folder-exists' ? 'folder' : 'goal' }))
  : result.existing === true ? [{ ...brief(result), kind: 'candidate' }] : [] })
function approvalRequest(result) {
  const { approved, ...request } = result
  return { needs_approval: true, ...request }
}

// No chat-read/role API is treated as an approval primitive. Discovery is explicit;
// adding a real owner-event adapter requires a reviewed binding contract.
export async function setupCapabilities(orca) {
  try {
    const schema = await orca.commandSchema()
    const commands = schema?.commands
    if (!Array.isArray(commands)) throw new Error('no command schema')
    return { directChatApproval: false, itemAskApproval: commands.some(c => c.command === 'bot item show') && commands.some(c => c.command === 'bot item set'), reason: 'No supported immutable owner-chat approval adapter; use an owner-bound item ask.', discovered: true }
  } catch {
    return { directChatApproval: false, itemAskApproval: null, reason: 'Could not discover a trusted owner-chat event capability; item approval still verifies events and fails closed.', discovered: false }
  }
}

export function setupTools({ home, bot, env = process.env, clock = () => new Date(), nodePath = null, orca = null }) {
  const cli = () => orca || (orca = defaultOrca(env))
  const checkChat = () => requireChat(home, env, { bot, orca: cli() })
  const node = () => nodePath || readState(home, env).nodePath || stableNode()
  const botId = () => {
    const id = readJson(join(home, 'bot.json'), {}).id
    if (typeof id !== 'string' || !id) throw new Error('bot identity unavailable')
    return id
  }
  async function scheduleGoal(slug, guard = () => {}, warnings = []) {
    const g = readGoal(home, slug, env)
    if (!g || g.status !== 'active' || !g.checkin) throw new Error('goal is not active with a saved cadence')
    const { agent, launch } = checkinLaunch(home, env)
    const spec = checkinSpec({ bot, home, nodePath: node(), slug, schedule: g.checkin, agent, launch })
    const state = readState(home, env)
    const steps = reconcileJob({ bot, botId: botId(), automations: await cli().listAutomations(), job: CHECKIN_JOB, spec, applied: state.jobSettings?.[CHECKIN_JOB], paused: state.paused })
    if (steps.some(s => s.kind === 'duplicate-automation')) throw new Error('duplicate check-in jobs need reconciliation')
    for (const step of steps) {
      guard()
      if (step.kind === 'create-automation') await createJobAutomation(cli(), step.args)
      else if (step.args) await cli().call(step.args)
      if (readState(home, env).goals[slug]?.status !== 'active') {
        for (const a of await cli().listAutomations()) if (a.bot?.botId === botId() && a.name === spec.name) await cli().call(['automations', 'remove', a.id])
        throw new Error('goal paused or stopped during scheduling; check-in jobs removed')
      }
    }
    guard()
    if (g.github || g.followUpAt) {
      await syncWakes({ orca: cli(), botId: botId(), goals: [g], slug, warnings, paused: state.paused, now: clock() })
      if (readGoal(home, slug, env)?.status !== 'active') {
        await syncWakes({ orca: cli(), botId: botId(), goals: [], slug, now: clock() })
        throw new Error('goal paused or stopped during scheduling')
      }
    }
    updateState(home, s => ({ ...s, jobSettings: { ...(s.jobSettings || {}), [CHECKIN_JOB]: { agent, ...launch } } }), env)
  }
  async function planCoverage(p, review, link) {
    const work = await existingWork({ home, env, orca: cli(), now: clock() }).catch(error => {
      if (link) throw error
      throw new Error(`Draft not saved. Retry goal_capture when the work lists are available. ${error.message}`)
    })
    const state = readState(home, env)
    const lead = state.leads?.[p.lead_id]
    const records = link ? await excludeReviewItem(work, cli(), botId(), link) : work
    const match = checkCoverage(excludeParent(records, state, p.parent), p.title, [...p.evidence, ...(lead?.evidence || [])], review, [p.action, p.scope, p.cadence].join(' '))
    if (!match) return null
    return { ...match, matches: match.source ? [{ ...match, kind: match.source.split(':')[0] }] : [], next: match.status === 'partial'
      ? 'Capture a separate plan limited to the gap. Do not request approval for the broad plan.'
      : match.status === 'covered' ? 'Already covered. Do not create a review item.' : 'Compare the scope and retry with coverage.' }
  }
  return [
    {
      name: 'goal_capture',
      description: 'Search existing goals and save an unapproved standing-goal candidate from an explicit recurring request or implied repeated signals. Supply the concrete read-only action, cadence, scope, done-means, stop condition and cited evidence. It creates no item, goal or schedule; next offer the plan in chat with goal_setup. The matches array consistently identifies existing goals, candidates or reserved folders; existing is retained for legacy callers.',
      inputSchema: { type: 'object', properties: { coverage: reviewSchema, ...Object.fromEntries(Object.keys(fields).map(k => [k, { type: 'string' }])), kind: { type: 'string', enum: GOAL_KINDS }, cadence: { type: 'string', description: 'Daily/weekly RRULE in this host’s local time' }, evidence: { type: 'array', items: { type: 'string' } }, lead_id: { type: 'string' }, parent: { type: 'string', description: 'Optional existing root goal slug. No grandchildren or inherited authority.' } }, required: [...Object.keys(fields), 'kind', 'cadence', 'evidence'] },
      handler: async args => {
        const p = Object.fromEntries(Object.entries(fields).map(([k, max]) => [k, text(args[k], k, max)]))
        if (!GOAL_KINDS.includes(args.kind)) throw new Error('unknown goal kind')
        p.kind = args.kind
        p.cadence = checkSchedule(args.cadence)
        p.mode = 'read-only'
        if (!Array.isArray(args.evidence) || !args.evidence.length || args.evidence.length > 20) throw new Error('evidence needs 1–20 cited signals')
        p.evidence = args.evidence.map(e => text(e, 'evidence', 1000))
        if (p.evidence.some(e => !/\[(chat|item|digest):[^\]\n]+\]/.test(e))) throw new Error('each evidence signal needs a chat, item or digest citation')
        p.origin = recurringSignal(p.request) ? 'explicit' : 'implied'
        const state = readState(home, env)
        if (args.lead_id !== undefined) {
          const lead = state.leads?.[args.lead_id]
          if (!lead || !['open', 'confirmed'].includes(lead.status)) throw new Error('lead must be open or confirmed')
          p.lead_id = args.lead_id
        }
        if (p.origin === 'implied' && !p.lead_id && p.evidence.length < 2) throw new Error('implied candidates need repeated cited signals or an existing lead')
        p.slug = slugify(p.title)
        if (!p.slug) throw new Error('title needs letters or numbers for its goal folder')
        if (args.parent !== undefined) validateParent(home, state, p.slug, args.parent)
        const all = listGoals(home, env)
        const duplicate = g => g.slug === p.slug || normalized(g.title) === normalized(p.title) || (g.plan && normalized(g.plan.action) === normalized(p.action) && normalized(g.plan.scope) === normalized(p.scope))
        const existing = all.filter(g => g.status !== 'closed' && duplicate({ ...g, plan: state.goals?.[g.slug]?.standingPlan }))
        if (existing.length) return captureResult({ existing: existing.map(g => ({ slug: g.slug, title: g.title, status: g.status, item: g.item })), next: 'Use the existing goal; do not create another recurring schedule.' })
        // A restart keeps the old goal and audit history under its old identity.
        const baseSlug = p.slug
        for (let suffix = 2; state.goals?.[p.slug]?.status === 'closed' || (p.slug !== baseSlug && (state.goals?.[p.slug] || existsSync(join(home, 'goals', p.slug)) || Object.values(state.goalSetups || {}).some(r => r.status !== 'canceled' && r.plan.slug === p.slug))); suffix++) p.slug = `${baseSlug.slice(0, 58)}-${suffix}`
        if (args.parent !== undefined) p.parent = validateParent(home, state, p.slug, args.parent)
        const folderConflict = () => ({ existing: [{ slug: p.slug, status: 'folder-exists', title: p.slug, item: null }], next: 'This goal folder is already reserved; inspect it or choose a different title before setup.' })
        if (existsSync(join(home, 'goals', p.slug))) return captureResult(folderConflict())
        // A retry reads the existing draft even during an outage. The
        // transaction repeats this lookup in case another capture won.
        const duplicateSetup = s => {
          const prior = Object.values(s.goalSetups || {}).find(r => r.status !== 'canceled' &&
            s.goals?.[r.plan.slug]?.status !== 'closed' && duplicate({ ...r.plan, plan: r.plan }))
          return prior && { ...brief(prior), existing: true, next: 'This candidate already exists; review its saved plan before goal_setup.' }
        }
        const prior = duplicateSetup(state)
        if (prior) return captureResult(prior)
        const match = await planCoverage(p, args.coverage)
        if (match) return match
        const id = randomUUID().replaceAll('-', '')
        let saved
        let blocked
        updateState(home, s => {
          saved = null
          blocked = null
          validateParent(home, s, p.slug, p.parent || null)
          const goal = s.goals?.[p.slug]
          if (goal || existsSync(join(home, 'goals', p.slug))) {
            blocked = goal ? { existing: [{ slug: p.slug, title: goal.title || p.slug, status: goal.status, item: goal.item || null }], next: 'Use the existing goal; do not create another recurring schedule.' } : folderConflict()
            return s
          }
          const prior = duplicateSetup(s)
          if (prior) { blocked = prior; return s }
          saved = { id, plan: p, status: 'draft', createdAt: clock().getTime() }
          return { ...s, goalSetups: { ...(s.goalSetups || {}), [id]: saved } }
        }, env)
        if (blocked) return captureResult(blocked)
        return captureResult({ ...brief(saved), searched: all.map(g => ({ slug: g.slug, title: g.title, status: g.status })), next: 'After the already-authorized first request, offer this exact plan at a natural chat pause. Use goal_setup in an owner chat.' })
      },
    },
    {
      name: 'goal_setup_status',
      description: 'Read saved standing-goal candidates and resumable setup progress, plus actual approval capabilities. A bare chat yes is not approval.',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const state = readState(home, env)
        return { setups: Object.values(state.goalSetups || {}).map(r => ({ ...brief(r), ...(state.goals?.[r.plan.slug]?.status === 'closed' ? { status: 'stopped' } : {}) })), capabilities: await setupCapabilities(cli()) }
      },
    },
    {
      name: 'goal_setup',
      description: 'In an owner chat, create/recover a review item for a saved immutable plan and return its Approve / Not now ask command. Retry after the owner answers; one approval covers the exact goal and cadence. Resume partial item/file/schedule creation with the same id. No model quote or direct chat yes can approve.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, coverage: reviewSchema }, required: ['id'] },
      handler: async ({ id, coverage }) => {
        await checkChat()
        let r = record(home, id, env)
        if (r.status === 'canceled') return brief(r)
        if (r.status === 'ready') return { ...brief(r), goal: r.plan.slug }
        if (!r.approval && (readState(home, env).goals?.[r.plan.slug] || existsSync(join(home, 'goals', r.plan.slug)))) throw new Error('goal slug is already reserved; inspect the existing goal before requesting approval')
        const token = randomUUID()
        updateState(home, s => withSetup(s, id, current => {
          if (current.lease?.until > clock().getTime()) throw new Error('goal setup is already running; retry after its lease expires')
          if (current.status === 'canceled') throw new Error('goal setup was canceled')
          return { ...current, lease: { token, until: clock().getTime() + LEASE_MS } }
        }), env)
        const guard = () => {
          const current = record(home, id, env)
          if (current.lease?.token !== token || current.lease.until <= clock().getTime() || current.status === 'canceled') throw new Error('goal setup lease changed or expired')
          return current
        }
        const save = transform => updateState(home, s => withSetup(s, id, current => {
          guard()
          return transform(current)
        }), env)
        try {
          r = guard()
          const p = r.plan
          if (!r.approval) validateParent(home, readState(home, env), p.slug, p.parent || null)
          if (!r.approval && !r.item) {
            const match = await planCoverage(p, coverage, join(home, `mind/setups/${id}.md`))
            if (match?.status === 'covered') save(current => ({ ...current, status: 'canceled', coverage: match, error: null }))
            if (match) return match
          }
          const link = writeInHome(home, `mind/setups/${id}.md`, outline(p), env)
          if (!r.item) {
            const listed = await cli().call(['bot', 'item', 'list', ...orcaBotArgs(botId()), '--all', '--link', link, '--limit', '100'])
            if (!Array.isArray(listed.items) || listed.nextCursor || listed.items.length > 1) throw new Error('could not uniquely recover the setup item')
            let item = listed.items[0]?.number
            if (!item) item = (await cli().call(['bot', 'item', 'add', '--title', p.title, '--description-file', link, '--done-means', p.done_means, '--link', link])).item?.number
            if (!Number.isInteger(item) || item < 1) throw new Error('setup item number unavailable')
            save(current => ({ ...current, item, status: 'awaiting-approval' }))
            r = guard()
          }
          if (!r.approval) {
            const result = await gate({ home, env, clock, orca: cli(), item: r.item, guardItem: true, verb: 'setup', target: p.slug, params: { id, plan: p }, describe: outline(p), commit: (s, evidence) => withSetup(s, id, current => {
              if (current.lease?.token !== token || current.status === 'canceled') throw new Error('setup changed before approval')
              return { ...current, approval: evidence, status: 'approved' }
            }) })
            if (!result.approved) return { id, item: r.item, plan: p, ...approvalRequest(result) }
          }
          r = guard()
          // Approval and its consumption were saved in one CAS by gate.
          updateState(home, s => {
            const current = s.goalSetups[id]
            if (current.lease?.token !== token || !current.approval || current.status === 'canceled') throw new Error('setup no longer approved')
            const goal = s.goals?.[p.slug]
            if (!goal) validateParent(home, s, p.slug, p.parent || null)
            if (goal && goal.setupId !== id) throw new Error('goal folder identity already belongs to another setup')
            if (goal && goal.status !== 'active') throw new Error('goal was paused or stopped during setup')
            if (Object.entries(s.goals || {}).some(([slug, g]) => slug !== p.slug && g.item === r.item)) throw new Error('item already belongs to another goal')
            if (!goal && existsSync(join(home, 'goals', p.slug))) throw new Error('goal folder already exists; refusing to overwrite it')
            return goal ? s : { ...s, goals: { ...(s.goals || {}), [p.slug]: { setupId: id, standingPlan: p, ...(p.parent ? { parent: p.parent } : {}), title: p.title, kind: p.kind, status: 'active', cadenceRevision: 1, files: false, item: r.item, checkin: null, created: localDate(clock()), approvals: { created: current.approval, scheduled: current.approval } } } }
          }, env)
          if (!readState(home, env).goals[p.slug].files) {
            for (const dir of GOAL_DIRS) { guard(); ensureDirIn(home, `goals/${p.slug}/${dir}`, env) }
            for (const name of readdirSync(join(home, 'goals', p.slug))) {
              if (!/^GOAL\.md\.staging-\d+-\d+$/.test(name)) continue
              const rel = `goals/${p.slug}/${name}`
              const stat = lstatSync(join(home, rel))
              if (stat.isFile() && stat.mtimeMs < clock().getTime() - 86400000) { guard(); removeInHome(home, rel, env) }
            }
            const notes = '\n## Working notes\n\nApproved standing plan. GOAL.md belongs to the owner; this tool never rewrites it.\n'
            const created = localDate(new Date(r.createdAt))
            const doc = renderDoc({ title: p.title, kind: p.kind, created }, outline(p) + notes)
            // A setup interrupted before 1.2.16 published this exact form (with
            // the removed quiz flag); it is ours, so recovery accepts it as is.
            const legacyDoc = renderDoc({ title: p.title, kind: p.kind, created, ...(p.kind === 'learning' ? { quiz: 'off' } : {}) }, outline(p, true) + notes)
            const path = join(home, `goals/${p.slug}/GOAL.md`)
            guard()
            if (!createAtomicExclusiveInHome(home, `goals/${p.slug}/GOAL.md`, doc, env) && ![doc, legacyDoc].includes(readText(path))) throw new Error('existing GOAL.md differs; refusing to overwrite owner content')
            guard()
            if (!existsSync(join(home, `goals/${p.slug}/notes.md`))) createAtomicExclusiveInHome(home, `goals/${p.slug}/notes.md`, `# Notes on ${p.title}\n`, env)
            updateState(home, s => {
              guard()
              const goal = s.goals[p.slug]
              if (goal.status !== 'active' || goal.setupId !== id) throw new Error('goal changed during file setup')
              return { ...s, goals: { ...s.goals, [p.slug]: { ...goal, files: true, checkin: p.cadence } } }
            }, env)
          }
          await scheduleGoal(p.slug, () => { guard(); if (readState(home, env).goals[p.slug]?.status !== 'active') throw new Error('goal is no longer active') })
          publishGoalStatus(home, p.slug, env)
          await finishItem(cli(), r.item)
          save(current => ({ ...current, status: 'ready', error: null }))
          return { ...brief(record(home, id, env)), goal: p.slug, mode: 'read-only' }
        } catch (err) {
          try {
            updateState(home, s => withSetup(s, id, current => current.lease?.token === token ? { ...current, error: err.message } : current), env)
          } catch {} // Recording a failure must not replace the original failure.
          throw err
        } finally {
          updateState(home, s => withSetup(s, id, current => current.lease?.token === token ? { ...current, lease: null } : current), env)
        }
      },
    },
    {
      name: 'goal_setup_cancel',
      description: 'Cancel an unapproved saved candidate in an owner chat. It never deletes its audit item. After approval use goal_control to pause or goal_close to stop the goal.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      handler: async ({ id }) => {
        await checkChat()
        record(home, id, env)
        updateState(home, s => withSetup(s, id, current => {
          if (current.approval) throw new Error('setup already approved; pause or stop the goal instead')
          if (current.lease?.until > clock().getTime()) throw new Error('setup is running; retry cancellation after it finishes')
          return { ...current, status: 'canceled' }
        }), env)
        return brief(record(home, id, env))
      },
    },
    {
      name: 'goal_control',
      description: 'Pause, resume, mute or unmute a standing goal in an owner chat using a bound Approve / Not now item ask. Pause removes its check-in jobs and keeps the saved cadence. Resume reconciles that cadence. Mute suppresses ordinary goal notifications while work continues; unmute permits pending cards with current sources; card statuses and owner decisions never change. Children stay unchanged. Use goal_complete for successful completion or goal_close to stop permanently.',
      inputSchema: { type: 'object', properties: { slug: { type: 'string' }, action: { type: 'string', enum: ['pause', 'resume', 'mute', 'unmute'] } }, required: ['slug', 'action'] },
      handler: async ({ slug, action }) => {
        await checkChat()
        if (!['pause', 'resume', 'mute', 'unmute'].includes(action)) throw new Error('action must be pause, resume, mute or unmute')
        const g = readGoal(home, slug, env)
        if (!g || g.flags.includes('unregistered') || !['active', 'paused'].includes(g.status)) throw new Error('no active or paused goal')
        if (['mute', 'unmute'].includes(action)) {
          const muted = action === 'mute'
          if (g.muted !== muted) {
            const result = await goalReview({ home, env, clock, orca: cli(), legacyItem: g.item, title: `${action}: ${g.title}`, verb: action, target: slug, params: { slug, muted }, describe: `${action} ordinary notifications for ${g.title}; work, saved cadence and action grants stay unchanged. Mute only filters delivery; unmute permits pending cards with current sources. Card statuses and owner decisions stay unchanged. Posted asks remain answerable. Explicit approval questions remain available. Children stay unchanged.`, commit: (s, evidence) => muteGoalState(s, slug, muted, evidence) })
            if (!result.approved) return approvalRequest(result)
          }
          publishGoalStatus(home, slug, env)
          await finishGoalReview(cli(), readState(home, env).goals[slug].approvals?.[muted ? 'muted' : 'unmuted'])
          return { slug, status: g.status, muted, checkin: g.checkin, ...hierarchyView(readState(home, env), slug) }
        }
        const wanted = action === 'pause' ? 'paused' : 'active'
        if (action === 'resume' && !existsSync(join(home, 'goals', slug, 'GOAL.md'))) throw new Error('goal folder is missing; restore it before resuming')
        if (g.status !== wanted) {
          const result = await goalReview({ home, env, clock, orca: cli(), legacyItem: g.item, title: `${action}: ${g.title}`, verb: action, target: slug, params: { slug, action, cadence: g.checkin }, describe: `${action} the standing goal ${g.title}; saved cadence ${g.checkin}`, commit: (s, evidence) => {
            const current = s.goals?.[slug]
            if (!current || current.status !== g.status || current.checkin !== g.checkin) throw new Error('goal changed before approval')
            if (action === 'resume' && !existsSync(join(home, 'goals', slug, 'GOAL.md'))) throw new Error('goal folder is missing; restore it before resuming')
            return { ...s, goals: { ...s.goals, [slug]: { ...current, status: wanted, quietCadences: 0, retirementEpoch: (current.retirementEpoch || 0) + 1, checkpointRevision: (current.checkpointRevision || 0) + 1, approvals: { ...current.approvals, [action]: evidence } } } }
          } })
          if (!result.approved) return approvalRequest(result)
        }
        const warnings = []
        if (wanted === 'paused') {
          for (const a of await cli().listAutomations()) if (a.bot?.botId === botId() && a.name === checkinName(slug)) await cli().call(['automations', 'remove', a.id])
          await syncWakes({ orca: cli(), botId: botId(), goals: [], slug, now: clock() })
        } else if (g.checkin) await scheduleGoal(slug, () => { if (readState(home, env).goals[slug]?.status !== 'active') throw new Error('goal no longer active') }, warnings)
        publishGoalStatus(home, slug, env)
        await finishGoalReview(cli(), readState(home, env).goals[slug].approvals?.[action])
        return { slug, status: wanted, ...(warnings.length ? { warnings } : {}), checkin: g.checkin, ...refreshGoalIdeas(home, env, clock()) }
      },
    },
  ]
}
