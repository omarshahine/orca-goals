// Validators for host responses the authority code relies on (the worker's
// settings.get check lives in lib/settings-reply.mjs, outside this module). Each returns
// { ok: true, value } with a fully valid, typed value, or { ok: false, reason }.
// Callers treat invalid as unknown. Nothing here fills in a default: a missing
// field is invalid, never empty, false or "no match".
//
// Pure domain code: no imports outside lib/knowledge.

const invalid = reason => ({ ok: false, reason })
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = v => typeof v === 'string' && v.length > 0

// One page of `orca automations runs --id <id> --limit <n> [--cursor <c>] --json`:
// { runs: [...], nextCursor: string | null }. Every row needs an id, its
// automation, a status, a trigger and a chatSessionId that is a string or null.
// Null means the run started no chat (a skipped precheck); a missing
// chatSessionId cannot rule this session out, so the page is invalid.
export function validRunsPage(raw, automationId) {
  if (!plain(raw)) return invalid('run history is not an object')
  if (!Array.isArray(raw.runs)) return invalid('run history has no runs list')
  if (!(raw.nextCursor === null || str(raw.nextCursor))) return invalid('run history has no readable nextCursor')
  const runs = []
  for (const row of raw.runs) {
    if (!plain(row)) return invalid('a run row is not an object')
    if (!str(row.id) || row.automationId !== automationId || !str(row.status) || !str(row.trigger)) return invalid('a run row lacks its id, automation, status or trigger')
    if (!(row.chatSessionId === null || str(row.chatSessionId))) return invalid('a run row has no readable chatSessionId')
    runs.push({ id: row.id, automationId: row.automationId, status: row.status, trigger: row.trigger, chatSessionId: row.chatSessionId })
  }
  return { ok: true, value: { runs, nextCursor: raw.nextCursor } }
}

// `orca automations list --json`: { automations: [...] }. Each row needs an id;
// its name is kept when it is a string (null otherwise), to recognize this
// bot's own orca-goals jobs.
// bot is absent or null for an automation that belongs to no bot; when present
// it must carry a botId, or ownership cannot be told and the list is invalid.
// The value is this bot's automations.
export function validAutomations(raw, botId) {
  if (!str(botId)) return invalid('no bot id to match')
  if (!plain(raw) || !Array.isArray(raw.automations)) return invalid('automation list has no automations array')
  const mine = []
  for (const row of raw.automations) {
    if (!plain(row) || !str(row.id)) return invalid('an automation row has no id')
    if (row.bot === undefined || row.bot === null) continue
    if (!plain(row.bot) || !str(row.bot.botId)) return invalid('an automation row has an unreadable bot')
    if (row.bot.botId === botId) mine.push({ id: row.id, name: typeof row.name === 'string' ? row.name : null })
  }
  return { ok: true, value: mine }
}

// `orca bot chats --bot <name> --json`: { chats: [...] }. Each chat needs an id,
// a title string and a closed boolean.
export function validChats(raw) {
  if (!plain(raw) || !Array.isArray(raw.chats)) return invalid('chat list has no chats array')
  const chats = []
  for (const row of raw.chats) {
    if (!plain(row) || !str(row.id) || typeof row.title !== 'string' || typeof row.closed !== 'boolean') return invalid('a chat row lacks its id, title or closed flag')
    chats.push({ id: row.id, title: row.title, closed: row.closed })
  }
  return { ok: true, value: chats }
}
