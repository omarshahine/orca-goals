// Bot names as Orca accepts them, and the one place that parses, compares and
// lists them. Orca allows any trimmed name of up to 64 characters without
// control characters, so a name can hold spaces, apostrophes, commas and
// non-ASCII letters. A name is a label: it is passed to commands as one argv
// item and is never used as a path.

export const MAX_BOT_NAME = 64

export function isBotName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= MAX_BOT_NAME && name === name.trim() && !/\p{Cc}/u.test(name)
}

export function checkBotName(name) {
  if (!isBotName(name)) throw new Error(`bad bot name: ${typeof name === 'string' ? JSON.stringify(name) : String(name)}`)
  return name
}

// Names compare without regard to case or Unicode composition, as a setting
// typed by hand may differ from bot.json in either.
const fold = name => String(name).normalize('NFC').toLowerCase()
export function sameBotName(a, b) {
  return fold(a) === fold(b)
}

// The names that were valid before 1.2.15. Their home was the lowercased name.
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
export function plainBotFolder(name) {
  return PLAIN_NAME.test(name) ? name.toLowerCase() : null
}

// The folder name Orca gives a new bot's home: letters without their accents,
// lowercased, every other run of characters as one hyphen, 40 characters at
// most. Orca adds -2, -3... when the folder is taken, and a renamed bot keeps
// its folder, so this is where to look first, not proof of the home (botHome
// in paths.mjs confirms it against bot.json).
const RESERVED_FOLDER = /^(con|prn|aux|nul|com\d|lpt\d)$/
export function botFolder(name) {
  const slug = String(name).normalize('NFKD').toLowerCase()
    .replace(/(\p{M}+)|[^a-z0-9]+/gu, (_, marks) => (marks ? '' : '-'))
    .replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
  if (!slug) return 'bot'
  return RESERVED_FOLDER.test(slug) ? `${slug}-bot` : slug
}

// A bot list setting: names separated by commas. A name that holds a comma or
// a double quote is written in double quotes, with "" for a quote inside:
//   Helper Bot, "Bot, the second", Plainbot
// Empty entries (",,", a trailing comma) are skipped. A list that is not a
// string, holds a nonempty entry that is not a bot name (a control
// character, more than 64 characters), or whose quoting is broken (an
// unquoted entry holding a double quote, as from a missing closing quote),
// throws: guessing could select a fragment of one name as another bot, or
// read a typo as removing a bot. null and undefined are an empty list.
const ENTRY = /\s*(?:"((?:[^"]|"")*)"\s*(?=,|$)|([^,]*))(?:,|$)/y
export function parseBotList(value) {
  if (value === null || value === undefined) return []
  if (typeof value !== 'string') throw new Error(`bad bot list: a ${Array.isArray(value) ? 'list' : typeof value}, not text`)
  const names = []
  ENTRY.lastIndex = 0
  while (ENTRY.lastIndex < value.length) {
    const m = ENTRY.exec(value)
    if (!m) break
    if (m[2] !== undefined && m[2].includes('"')) throw new Error(`bad bot list: unbalanced double quote in ${JSON.stringify(m[2].trim())}; write a name that holds a comma or a quote as "Name, with ""quotes"""`)
    const name = (m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]).trim()
    if (name === '') continue
    if (!isBotName(name)) throw new Error(`bad bot list: ${JSON.stringify(name.length > 70 ? `${name.slice(0, 64)}...` : name)} is not a bot name (at most ${MAX_BOT_NAME} characters, no control characters)`)
    names.push(name)
  }
  return names
}

export function formatBotList(names) {
  return names.map(name => (/[",]/.test(name) ? `"${name.replace(/"/g, '""')}"` : name)).join(',')
}

// The --bot argument of orca-goals' own scripts (precheck, MCP server,
// delivery). A name that starts with a hyphen is joined with =, so the
// argument parser cannot read it as an option.
export function botArgs(name) {
  return name.startsWith('-') ? [`--bot=${name}`] : ['--bot', name]
}

// The --bot selector for Orca's own CLI: the bot's ID from its bot.json,
// never the configured name. Orca matches a name by its own rules (first
// case-insensitive match), which may pick another bot than the home this
// plugin resolved.
// The bot ID an installed command (precheck, MCP server, delivery) was
// written for, so it refuses to run once its name resolves to another home.
export function botIdArgs(id) {
  return typeof id === 'string' && id ? [`--bot-id=${id}`] : []
}

export function orcaBotArgs(id) {
  if (typeof id !== 'string' || !id) throw new Error('bot identity unavailable: bot.json has no id')
  return botArgs(id)
}
