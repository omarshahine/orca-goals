// Knowledge module entry (docs/design/knowledge.md). PR-A: the per-bot flag,
// the authority spike and knowledge_status. No store, no SQLite, no capture.
//
// Everything here takes a host adapter instead of importing orca-goals
// internals. host.mjs is the only file in this folder that imports from the
// rest of the plugin; a standalone plugin would replace just that file.
//
// Host adapter contract:
//   enabled()            -> boolean, the per-bot flag; read once per launch
//   storePath()          -> this bot's Knowledge folder, relative to the bot home
//   storeExists()        -> boolean, read-only check
//   facts()              -> Promise<facts> for authority.mjs (cached per process)
//   clock()              -> Date
import { authoritySummary, decide } from './authority.mjs'
import { KNOWLEDGE_SCHEMA, LIMITS, PolicyError } from './policy.mjs'

export const MILESTONE = 'M0'
export const TOOL_NAMES = ['knowledge_status']

// The per-bot flag from the owner's knowledgeBots setting: comma-separated bot
// names, compared like bot folders (case-insensitive). undefined means the
// setting was not supplied or is not a string, so the recorded flag stays.
export function flagFromSetting(bot, value) {
  // The manifest declares a string. Anything else is unreadable, not a choice.
  if (typeof value !== 'string') return undefined
  return value.split(',').map(name => name.trim().toLowerCase()).filter(name => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)).includes(String(bot).toLowerCase())
}

const STATUS_SCHEMA = { type: 'object', properties: {}, additionalProperties: false }

function noArgs(args) {
  if (args === undefined || args === null) return
  if (typeof args !== 'object' || Array.isArray(args)) throw new PolicyError('knowledge_status takes no arguments')
  const keys = Object.keys(args)
  if (keys.length) throw new PolicyError(`knowledge_status takes no arguments; refused: ${keys.join(', ')}`)
}

export async function knowledgeStatus(host) {
  const facts = await host.facts()
  // The status decision comes first. A denied caller learns only that it was
  // refused: no store path, limits, session or run metadata.
  const gate = decide(facts, { operation: 'status' }, host.clock())
  if (!gate.allowed) return { schema: KNOWLEDGE_SCHEMA, enabled: true, denied: true, reason: gate.reason }
  const authority = authoritySummary(facts, host.clock())
  const warnings = []
  if (!authority.audience.verified) warnings.push('Orca does not report a trusted conversation audience; content tools stay closed without an owner-approved session or run receipt.')
  if (authority.run.state === 'unknown') warnings.push(`Automation run binding unknown: ${authority.run.reason || 'run history unavailable'}.`)
  const out = {
    schema: KNOWLEDGE_SCHEMA,
    enabled: true,
    milestone: MILESTONE,
    store: { path: host.storePath(), relative_to: 'bot home', exists: host.storeExists(), note: 'Nothing is written in this milestone; the local evidence vault arrives in PR-B.' },
    storage: { sqlite: 'not loaded', note: 'Ranked search and its SQLite adapter arrive in PR-C and load only when Knowledge is on.' },
    tools: TOOL_NAMES,
    limits: { ...LIMITS },
    authority,
    warnings,
  }
  const bytes = Buffer.byteLength(JSON.stringify(out, null, 2))
  if (bytes > LIMITS.responseBytes) throw new Error(`knowledge_status response is ${bytes} bytes, over the ${LIMITS.responseBytes}-byte limit`)
  return out
}

// The tools for one bot. An empty list when the flag is off: nothing registers
// and nothing touches the disk.
export function knowledgeTools(host) {
  if (!host.enabled()) return []
  return [{
    name: 'knowledge_status',
    description: 'Knowledge for this bot: whether it is on, where its local store lives, its limits, and which callers may read or write content. Returns no stored content.',
    inputSchema: STATUS_SCHEMA,
    handler: async (args) => {
      noArgs(args)
      return knowledgeStatus(host)
    },
  }]
}
