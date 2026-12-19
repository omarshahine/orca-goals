// cron.d mirrors (R16, R23): one read-only YAML file per automation of the bot.
import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDirIn, readText, removeInHome, toYaml, writeInHome } from './files.mjs'

const HEADER = '# Read-only mirror written by orca-goals from `orca automations list`.\n# Do not edit. Change the automation in Orca; this file is rewritten.\n'

function schedule(a) {
  if (a.once) return { once_by: a.once.by ? new Date(a.once.by).toISOString() : null }
  if (a.on?.length) return { events: a.on.map(rule => [`${rule.source}.${rule.event}`, rule.subject || rule.in?.join(',')].filter(Boolean).join(' ')).join(', ') }
  return { rrule: a.rrule ?? null }
}

export function mirrorDoc(a) {
  return (
    HEADER +
    toYaml({
      id: a.id,
      name: a.name,
      enabled: a.enabled !== false,
      ...schedule(a),
      timezone: a.timezone ?? null,
      runs_in: a.bot?.runsIn ?? null,
      results_to: a.bot?.resultsTo ?? null,
      precheck: a.precheck ?? null,
      item: a.item ?? a.bot?.item ?? null,
      model: a.model ?? null,
      effort: a.effort ?? null,
      next_run: a.nextRunAt ? new Date(a.nextRunAt).toISOString() : null,
    })
  )
}

function safeId(id) {
  return /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : null
}

function goalSlug(a, goalItems, goalNames) {
  const slug = /^orca-goals: goal-(?:checkin|event|followup) ([a-z0-9][a-z0-9-]{0,63})$/.exec(a.name || '')?.[1]
  if (slug) return goalNames.includes(slug) ? slug : null
  const item = a.item ?? a.bot?.item
  return item == null ? null : goalItems[String(item)] ?? null
}

// Goal-linked automations are mirrored into goals/<slug>/crons/ too.
// goalItems maps an item number to a goal slug.
export function writeMirrors(home, botId, automations, { goalItems = {}, goalNames = Object.values(goalItems), env = process.env } = {}) {
  const mine = automations.filter((a) => a.bot && a.bot.botId === botId && safeId(a.id))
  const dir = ensureDirIn(home, 'cron.d', env)
  const keep = new Set()
  const keepGoal = new Map()
  for (const a of mine) {
    const file = `${a.id}.yaml`
    keep.add(file)
    writeInHome(home, `cron.d/${file}`, mirrorDoc(a), env)
    const slug = goalSlug(a, goalItems, goalNames)
    if (slug && /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
      writeInHome(home, `goals/${slug}/crons/${file}`, mirrorDoc(a), env)
      if (!keepGoal.has(slug)) keepGoal.set(slug, new Set())
      keepGoal.get(slug).add(file)
    }
  }
  const removed = []
  for (const f of safeList(dir)) {
    if (f.endsWith('.yaml') && !keep.has(f)) {
      unlinkSync(join(dir, f))
      removed.push(f)
    }
  }
  // A goal's crons/ keeps only the mirrors of automations still linked to it.
  for (const slug of safeList(join(home, 'goals'))) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) continue
    const crons = join(home, 'goals', slug, 'crons')
    for (const f of safeList(crons)) {
      if (f.endsWith('.yaml') && !keepGoal.get(slug)?.has(f)) {
        // Through the guard: a link in place of crons/ is refused, never followed.
        try {
          removeInHome(home, `goals/${slug}/crons/${f}`, env)
          removed.push(`goals/${slug}/crons/${f}`)
        } catch {}
      }
    }
  }
  return { written: [...keep].sort(), removed }
}

// The mirror files writeMirrors would change, ignoring next-run times, which
// move after every run: { write: new or outdated files, remove: files with no
// automation }, as paths in the bot home. Read-only: reconcile previews use it
// to name the files the mirrors step writes.
export function mirrorChanges(home, botId, automations, { goalItems = {}, goalNames = Object.values(goalItems) } = {}) {
  const sansNextRun = text => text == null ? null : text.split('\n').filter(line => !line.startsWith('next_run:')).join('\n')
  const expected = new Map()
  for (const a of automations.filter((a) => a.bot && a.bot.botId === botId && safeId(a.id))) {
    expected.set(`cron.d/${a.id}.yaml`, mirrorDoc(a))
    const slug = goalSlug(a, goalItems, goalNames)
    if (slug && /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) expected.set(`goals/${slug}/crons/${a.id}.yaml`, mirrorDoc(a))
  }
  const present = safeList(join(home, 'cron.d')).filter(f => f.endsWith('.yaml')).map(f => `cron.d/${f}`)
  for (const slug of safeList(join(home, 'goals'))) {
    if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) present.push(...safeList(join(home, 'goals', slug, 'crons')).filter(f => f.endsWith('.yaml')).map(f => `goals/${slug}/crons/${f}`))
  }
  const write = [...expected].filter(([rel, doc]) => sansNextRun(readText(join(home, rel), null)) !== sansNextRun(doc)).map(([rel]) => rel).sort()
  const remove = present.filter(rel => !expected.has(rel)).sort()
  return { write, remove }
}

// Whether writeMirrors would change nothing but next-run times.
export function mirrorsCurrent(home, botId, automations, options = {}) {
  const { write, remove } = mirrorChanges(home, botId, automations, options)
  return !write.length && !remove.length
}

function safeList(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
