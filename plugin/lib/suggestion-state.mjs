import { validationError } from './validation.mjs'
import { readText } from './files.mjs'
import { join } from 'node:path'
import { orcaBotArgs } from './bot-names.mjs'

const DAY = 86400000
const recentDays = 30
const thirdPerson = /\bthe\s+owner(?:\s+(?:is|was|has|had|wants?|wanted|asked|asks?|prefers?|preferred|said|says?|needs?|needed|plans?|planned|requested|requests?|raised|suggested|decided|agreed)|['’]s\s+(?:goals?|priorit(?:y|ies)|objectives?|preferences?|plans?|requests?))\b/iu

// Require a clause ending or a clear complement after the recipient.
const ownerAsRecipient = /\b(?:tell|remind|inform|notify|ask|show|help)\s+the\s+owner(?=\s*(?:$|[,.:;!?]|\n)|\s+(?:about|to|that|how|what|when|where|why|whether|if|the|a|an|this|these|their|your)\b)/iu

export function usesOwnerVoice(text) {
  const plain = String(text).normalize('NFKC').replace(/[*_~`]/g, '')
  return thirdPerson.test(plain) || ownerAsRecipient.test(plain)
}

export function requireOwnerVoice(text, field) {
  if (usesOwnerVoice(text.replace(/\[[a-z]+:[^\]\n]+\]/gi, ''))) {
    throw validationError(`${field}: address the reader as “you” or use an action title. Rewrite “the owner”.`)
  }
}

export function suggestionKey(entry) {
  if (entry.source?.key?.startsWith('skills/')) return entry.source.key
  if (entry.kind === 'idea' && entry.source?.kind === 'idea') return `idea:${entry.source.family || entry.source.id}`
  if (entry.kind === 'lead' && entry.source?.kind === 'lead') return `lead:${entry.source.id}`
  if (['idea', 'lead'].includes(entry.kind)) return `${entry.kind}:${normalize(entry.subject)}`
  return null
}

export function citedSources(lines) {
  const sources = {}
  for (const line of lines) {
    for (const [citation] of line.matchAll(/\[(?:chat|item|memory|digest|journal|run|report):[^\]\n]+\]/gi)) {
      const date = citation.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] || (/^\s*(?:[-*]\s+)?(\d{4}-\d{2}-\d{2})\b/.exec(line)?.[1] || '')
      const timestamp = Date.parse(date)
      sources[citation.toLowerCase()] = Number.isFinite(timestamp) ? timestamp : null
    }
  }
  return sources
}

export function hasNewEvidence(retired, lines, now) {
  if (!retired) return true
  return Object.entries(citedSources(lines)).some(([citation, at]) =>
    !Object.hasOwn(retired.sources, citation) && at > (retired.latestSource ?? retired.at) && at <= now.getTime())
}

export function retirementEvidence(lines, at) {
  const sources = citedSources(lines)
  const dates = Object.values(sources).filter(date => date !== null && date <= at)
  return { sources, latestSource: dates.length ? Math.max(...dates) : null, at }
}

function normalize(text) {
  return String(text || '').normalize('NFKC').toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

function action(text) {
  return normalize(text).replace(/^(?:the owner wants to|you want to|you could|you should|please|consider) /, '')
}

// Match complete actions, not individual terms. Only explicit rule and work
// statements qualify. A mention, request, negation, or failed attempt is not progress.
function matchingStatement(line, target) {
  const value = normalize(line).replace(/^\d{4} \d{2} \d{2} /, '')
  const rule = /^(?:rule|policy|always|the owner requires|you require) (.+)$/.exec(value)
  if (rule && action(rule[1]) === target) return true
  // Preserve any leading "never" so a prohibition cannot match the opposite action.
  if (value.startsWith('never ') && value === target) return true
  const work = /^(?:i |we )?(?:completed|implemented|fixed|shipped|merged|in progress|working on) (.+)$/.exec(value)
  if (work && sameAction(work[1], target)) return true
  const ending = /^(.+?) (?:is |was )?(?:done|completed|implemented|in progress|already recorded)$/.exec(value)
  return Boolean(ending && action(ending[1]) === target)
}

function sameAction(left, right) {
  const reported = action(left)
  const proposed = action(right)
  return reported === proposed || reported === proposed.replace(/^(?:add|build|create|implement|set up|ship) /, '')
}

function timestamp(value) {
  return typeof value === 'number' ? value : Date.parse(value)
}

export async function suggestionConflict({ home, state, entry, now, workEvidence, readItems }) {
  const key = suggestionKey(entry)
  const skill = key?.startsWith('skills/') ? key.slice(7) : null
  const description = skill && entry.body.split('\n').find(line => line.trim() && !line.startsWith('#'))
  const proposalTitle = entry.source?.kind === 'proposal' ? /^# (.+)$/m.exec(entry.body)?.[1] : null
  const targets = (skill ? [skill, `create skill ${skill}`, description] : [proposalTitle || entry.subject]).filter(Boolean).map(action).filter(Boolean)
  const matches = text => targets.includes(action(text))
  const matchesStatement = text => String(text || '').split(/\n|[.!?](?=\s|$)/).some(line => targets.some(target => matchingStatement(line, target)))
  const cutoff = now.getTime() - recentDays * DAY
  if (skill && state.proposals?.[key]?.payloadHash) {
    const draft = readText(join(home, 'proposals/skills', skill, 'SKILL.md'), null)
    if (draft !== null && draft === readText(join(home, 'skills', skill, 'SKILL.md'), null)) return 'The proposed skill is already installed.'
  }
  if (matchesStatement(readText(join(home, 'MEMORY.md'), ''))) return 'This work or rule is already recorded in MEMORY.md.'
  if (workEvidence.some(work => work.date && timestamp(work.date) >= cutoff &&
      timestamp(work.date) <= now.getTime() && ['bot-outcome', 'reported-outcome'].includes(work.provenance) &&
      matchesStatement(work.summary))) return 'Recent work records already show this work done or under way.'

  const inboxItems = new Set(Object.values(state.inbox || {}).map(card => Number(card.item)))
  for (const item of await readItems()) {
    const number = Number(item.number ?? item.id)
    if (!Number.isInteger(number) || inboxItems.has(number) || !matches(item.title)) continue
    if (item.status === 'done') {
      const at = timestamp(item.closedAt ?? item.updatedAt ?? item.updated_at)
      if (at >= cutoff && at <= now.getTime()) return `Item #${number} recently completed this work.`
    } else if (item.status !== 'canceled') return `Item #${number} already tracks this work.`
  }
  return null
}

export async function readSuggestionItems(orca, botId, now) {
  const items = []
  let warning = null
  let failed = false
  const cutoff = now.getTime() - recentDays * DAY
  for (const args of [[], ['--status', 'done']]) {
    const cursors = new Set()
    let cursor = null
    do {
      let page
      try {
        page = await orca.call(['bot', 'item', 'list', ...orcaBotArgs(botId), ...args, '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])])
        if (!Array.isArray(page.items)) throw new Error('unreadable item list')
      } catch {
        failed = true
        warning = 'The current item list could not be fully read. Delivery continued without item matching.'
        break
      }
      items.push(...page.items)
      cursor = page.nextCursor
      const last = page.items.at(-1)
      if (args.length && timestamp(last?.updatedAt ?? last?.updated_at) < cutoff) break
      if (cursor && (cursors.has(cursor) || cursors.size >= 9)) {
        warning ||= 'The current item list exceeded the scan limit. Delivery continued using the available evidence.'
        break
      }
      cursors.add(cursor)
    } while (cursor)
  }
  return { items: failed ? [] : items, warning }
}
