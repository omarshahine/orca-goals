import { existsSync } from 'node:fs'
import { validAutomations } from './knowledge/validate.mjs'
import { createHash } from 'node:crypto'
import { orcaBotArgs } from './bot-names.mjs'
import { SYSTEM_JOBS, UPKEEP_JOBS, checkinName } from './jobs.mjs'
import { botIdIn, jobName } from './paths.mjs'
import { readState } from './state.mjs'
import { listGoals } from './tools/goals.mjs'
import { redact, redactHashes, scrubContext } from './privacy.mjs'
import { requireOwnerVoice } from './suggestion-state.mjs'

const time = value => typeof value === 'number' ? value : Date.parse(value)
const maintenance = new Set([...SYSTEM_JOBS, ...UPKEEP_JOBS].map(jobName))
const cutoffDays = 30
const maxPages = 100 // Guard against a broken host issuing new cursors forever.
const unavailable = source => new Error(`The current ${source} list could not be fully read. Hold suggestions and retry next run.`)

// --all is ordered by last change. Once it reaches the cutoff, separately
// fetch open work so a long-running item cannot age out of the check.
async function readItems(orca, botId, now) {
  const cutoff = now.getTime() - cutoffDays * 86400000
  const items = new Map()
  for (const all of [true, false]) {
    const seen = new Set()
    let cursor
    do {
      const page = await orca.call(['bot', 'item', 'list', ...orcaBotArgs(botId), ...(all ? ['--all'] : []), '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])])
      if (!Array.isArray(page.items)) throw unavailable('item')
      for (const item of page.items) {
        const number = Number(item.number ?? item.id)
        if (!Number.isInteger(number) || !item.status || typeof item.title !== 'string') throw unavailable('item')
        if (item.status === 'canceled') continue
        if (item.status === 'done') {
          const at = time(item.closedAt ?? item.updatedAt ?? item.updated_at)
          if (!Number.isFinite(at) || at < cutoff || at > now.getTime()) continue
        }
        items.set(number, { ...item, number })
      }
      cursor = page.nextCursor
      if (!cursor) return [...items.values()]
      const last = page.items.at(-1)
      if (all && time(last?.updatedAt ?? last?.updated_at) < cutoff) break
      if (seen.size >= maxPages - 1 || typeof cursor !== 'string' || !page.items.length || seen.has(cursor)) throw unavailable('item')
      seen.add(cursor)
    } while (cursor)
  }
}

export async function existingWork({ home, env, orca, now }) {
  const botId = botIdIn(home)
  let automations
  try {
    const raw = orca.automationsRaw ? await orca.automationsRaw() : await orca.listAutomations()
    const response = Array.isArray(raw) ? { automations: raw } : raw
    if (!validAutomations(response, botId).ok) throw unavailable('automation')
    automations = response.automations.filter(a => a.bot?.botId === botId)
    if (automations.some(a => typeof a.name !== 'string' || !a.name.trim())) throw unavailable('automation')
  } catch { throw unavailable('automation') }
  let items
  try { items = await readItems(orca, botId, now) }
  catch { throw unavailable('item') }
  const state = readState(home, env)
  const privacy = scrubContext(home, state.coverage?.scrubHashes || [], env)
  const clean = value => redact(redactHashes(String(value || ''), privacy.rules, true, privacy.fingerprint), [], true).replace(/\s+/g, ' ').trim()
  const records = []
  for (const a of automations) {
    if (maintenance.has(a.name)) continue
    const name = clean(a.name)
    records.push({ source: `automation:${a.id}`, reason: `Automation “${name}” (${a.id}) already covers this work${a.enabled === false ? ' (paused)' : ''}.`, text: name, detail: clean(a.prompt), paused: a.enabled === false, cadence: a.rrule || null })
  }
  const own = new Set([...Object.values(state.inbox || {}), ...Object.values(state.goalSetups || {})].map(e => Number(e.item)))
  for (const item of items) {
    if (own.has(item.number)) continue
    const done = item.status === 'done'
    records.push({ source: `item:${item.number}`, reason: `Item #${item.number} ${done ? 'recently completed' : 'already tracks'} “${clean(item.title)}”.`, text: clean(item.title), detail: clean(item.description), done })
  }
  for (const goal of listGoals(home, env)) {
    if (!['active', 'paused'].includes(goal.status)) continue
    const plan = state.goals?.[goal.slug]?.standingPlan
    records.push({ source: `goal:${goal.slug}`, reason: `Goal “${clean(goal.title)}” (${goal.status}) already tracks this work.`, text: clean(goal.title), detail: clean([plan?.action, plan?.scope, goal.outcome].join(' ')) })
  }
  return records
}

// A prior add may have succeeded without returning its item number. The
// delivery link is stable across retries, including before the state commit.
export async function excludeReviewItem(records, orca, botId, link) {
  if (!existsSync(link) || !records.some(r => r.source.startsWith('item:'))) return records
  try {
    const page = await orca.call(['bot', 'item', 'list', ...orcaBotArgs(botId), '--all', '--link', link, '--limit', '100'])
    if (!Array.isArray(page.items) || page.nextCursor || page.items.length > 1) throw unavailable('item')
    const item = page.items[0]
    return item ? records.filter(r => r.source !== `item:${item.number ?? item.id}`) : records
  } catch { throw unavailable('item') }
}

// A parent describes the objective, not independent evidence that the
// proposed step is already under way.
export function excludeParent(records, state, slug) {
  if (!slug) return records
  const item = state.goals?.[slug]?.item
  return records.filter(r => r.source !== `goal:${slug}` && r.source !== `item:${item}` &&
    !(r.source.startsWith('automation:') && r.text === checkinName(slug)))
}

export function workSummary(records) {
  const rows = prefix => records.filter(r => !r.done && r.source.startsWith(prefix)).slice(0, 12)
    .map(r => ({ source: r.source, title: r.text.slice(0, 120), ...(prefix === 'automation:' ? { prompt: r.detail.slice(0, 180), paused: r.paused } : {}) }))
  return { automations: rows('automation:'), open_items: rows('item:'), goals: rows('goal:') }
}

const stop = new Set('a an the your our my you we are to for in on with of and or as every each weekly daily monthly regularly please keep set up add create build implement schedule automated automation'.split(' '))
function terms(value) {
  const words = value.normalize('NFKC').toLowerCase().replace(/\[[^\]]*\]/g, '').replace(/\b(?:each|every) (?:day|week|month)\b/g, '').match(/[\p{L}\p{N}]+/gu) || []
  return [...new Set(words.filter(w => !stop.has(w)).map(w => {
    if (/^(?:current|latest|updated?|updates|updating|upgrades?|upgrading)$/.test(w)) return 'update'
    if (/^(?:monitor|watch|check)(?:ing|s)?$/.test(w)) return 'check'
    return w.length > 3 ? w.replace(/s$/, '') : w
  }))]
}

function replies(evidence) {
  const results = []
  const dateOf = line => line.match(/\d{4}-\d{2}-\d{2}/)?.[0] || ''
  const requestDate = evidence.filter(line => /\b(?:you|owner|request|requested|asked)\b/i.test(line)).map(dateOf).sort().at(-1) || ''
  for (const [index, line] of evidence.entries()) {
    const date = dateOf(line)
    const text = line.replace(/\[[^\]]*\]/g, '').trim()
    if (!/\b(?:bot|assistant)\b/i.test(text) && !/^I (?:have |already )?(?:set up|scheduled|completed)\b/i.test(text)) continue
    if (date && date < requestDate || /\?|\b(?:not|never|failed|unable|could|would|will|can|if|pending|requested|asked|plan|cancelled|canceled|removed)\b|n['’]t\b/i.test(text)) continue
    if (!/\b(?:set (?:it |this |that )?up|scheduled|completed|done|automated|already running|created (?:an? |the )?automation)\b/i.test(text)) continue
    results.push({ source: `evidence:${index + 1}`, reason: `Bot reply in evidence #${index + 1} reports setup or completion.`, text, detail: '' })
  }
  return results
}

export const reviewSchema = {
  type: 'object', description: 'When coverage_review is returned, compare intent, scope and timing. Use covered only when existing work includes the entire request. A narrower match is partial even if every requested word occurs in it. Retry with its fingerprint, verdict and matched source. Include only the missing action in gap.', properties: { fingerprint: { type: 'string' }, verdict: { enum: ['covered', 'partial', 'unrelated'], type: 'string' }, source: { type: 'string' }, gap: { type: 'string', maxLength: 120 } },
  required: ['fingerprint', 'verdict'],
}

// Strong matches also work in the model-free delivery command. For ambiguous
// overlap, bind the calling model's judgment to this exact proposal and scan.
export function checkCoverage(records, subject, evidence, review, detail = '', saved = null) {
  const cadence = text => {
    const unit = /\b(?:each|every) (day|week|month)\b/i.exec(text)?.[1].toLowerCase()
    return unit ? { day: 'daily', week: 'weekly', month: 'monthly' }[unit] : /\b(?:FREQ=)?(daily|weekly|monthly)\b/i.exec(text)?.[1].toLowerCase()
  }
  const requested = cadence(detail) || cadence(subject)
  const wanted = terms(subject)
  const scope = terms(detail)
  const candidates = []
  for (const record of [...records, ...replies(evidence)]) {
    const have = new Set(terms(record.text + ' ' + record.detail))
    const hits = wanted.filter(w => have.has(w))
    const reply = record.source.startsWith('evidence:')
    const direct = reply && !/\b(?:only|except|partially|but|for|limited to)\b/i.test(record.text) && /\b(?:it|this|that) (?:is |was |has been )?(?:already )?(?:set up|scheduled|done|automated)|\bset (?:it|this|that) up\b/i.test(record.text)
    const exact = subject.trim().toLowerCase() === record.text.toLowerCase()
    if (!exact && !hits.length && !reply && !scope.some(w => have.has(w))) continue
    // A qualifier can narrow either side. “Track spending on groceries”
    // contains every word of “Track spending” but covers just one category.
    // Include prompts and descriptions even when the titles are identical.
    // Plans have separate action and scope fields that need model judgment.
    const allRequested = hits.length > 0 && hits.length === wanted.length
    const equivalent = !detail && (exact || wanted.length >= 2) &&
      hits.length === wanted.length && have.size === wanted.length
    const limited = /\b(?:not|only|except|never|without|partially|but|skip|exclude|failed|cancelled|canceled)\b/i.test(record.text + ' ' + record.detail)
    const scheduled = cadence(record.cadence) || cadence(record.text + ' ' + record.detail)
    const differentCadence = requested && scheduled && requested !== scheduled
    const oneOff = record.done && !scheduled && (requested || /\b(?:keep|every|recurring|regularly)\b/i.test(subject) || !exact)
    if (!oneOff && !limited && !differentCadence && (direct || equivalent)) return { status: 'covered', reason: record.reason, source: record.source }
    const distinctive = hits.some(w => w.length >= 5 && !['update', 'check', 'review', 'example'].includes(w))
    if (reply || exact || allRequested || hits.length >= 2 || distinctive || scope.filter(w => have.has(w)).length >= 2) candidates.push(record)
  }
  if (!candidates.length) return null
  const fingerprint = createHash('sha256').update(JSON.stringify([subject, detail, evidence, candidates])).digest('hex')
  if (review?.fingerprint !== fingerprint && saved?.gap && saved.fingerprint === fingerprint) review = { ...saved, verdict: 'partial' }
  if (review?.fingerprint === fingerprint) {
    if (review.verdict === 'unrelated') return null
    const match = candidates.find(r => r.source === review.source)
    if (match && review.verdict === 'covered') return { status: 'covered', reason: match.reason, source: match.source }
    if (match && review.verdict === 'partial' && typeof review.gap === 'string' && review.gap.trim() && review.gap.length <= 120 && !/[\r\n]/.test(review.gap)) {
      requireOwnerVoice(review.gap, 'gap')
      return { status: 'partial', reason: match.reason, source: match.source, gap: review.gap.trim(), fingerprint }
    }
  }
  return { status: 'review', coverage_review: { fingerprint, subject, detail, evidence, candidates: candidates.slice(0, 12).map(r => ({ ...r, detail: r.detail.slice(0, 600) })) } }
}
