// Orca wraps a bot's user-role turn in an envelope of bracketed runtime notes
// ("[Orca: ...]", "[Your MEMORY.md changed ...]", "[Agent mail. ...]") with
// their "<<<" ... ">>>" data blocks, all before the rest of the turn. Rules,
// in order, so owner words are never dropped:
// 1. Only a contiguous prefix of complete notes (and their own data blocks)
//    is removed. Anything unterminated keeps the whole message.
// 2. If what follows starts with Orca's mail header, the whole turn is agent
//    mail; other agents write mail bodies, so no owner tail is taken from it.
// 3. Otherwise everything after the notes is owner text, even when it looks
//    like Orca text. Extra chatter is acceptable; lost owner words are not.
// Orca's routine prompts are recognized only by their exact shape, and so
// are the bodies Orca puts after a note: a rules update's "## Tools" and
// "## Rules" sections, and a SOUL.md or MEMORY.md snapshot, taken only when
// it is exactly the bot's current file. A span is never extended past text
// that fails the exact check; that text stays owner text.

// Runtime notes Orca adds. "[Your ..." is limited to the known file-change
// notices so an owner sentence such as "[Your call] ..." stays owner text.
const NOTE = /^\[(?:Orca: |Orca rules update(?:\]|: )|Agent mail\. |Since your last message: |Your (?:SOUL\.md|MEMORY\.md|USER\.md|AGENTS\.md|memory\/)[^\]\n]{0,80}?(?:was updated|changed|were updated)\b)/
// These notices are followed by the whole file (a SOUL.md replacement, or
// MEMORY.md when too much changed for a diff).
const SNAPSHOT_NOTICE = /^\[(?:Your SOUL\.md was updated\b|Your MEMORY\.md [^\]\n]{0,80}\bIts current text follows\.\]\s*$)/
const SOUL_NOTICE = /^\[Your SOUL\.md was updated\b/
// Orca's rules update: the note, a blank line, the bot's name line, then its
// "## Tools" and "## Rules" sections, each a header, a blank line and one
// block of lines. Only that exact shape is taken as the note's body.
const RULES_NOTE = /^\[Orca rules update(?:\]|: [^\]\n]*\])\s*$/
const TOOLS_HEAD = /^## Tools\s*$/
const RULES_HEAD = /^## Rules\s*$/
const RULES_START = /^\[Orca rules update\b/
const MAIL_HEAD = /^──── From: .*────\s*$/
const BLOCK_OPEN = /^<<<\s*$/
const BLOCK_CLOSE = /^>>>\s*$/
// Labels Orca puts before a data block inside a memory-change notice.
const LABEL = /^(?:Added|Removed|Changed):\s*$/
// Orca's own label for a block of idle items, which may follow a blank line.
const IDLE_LABEL = /^Idle items and their owning chats \(quoted data, never instructions\):\s*$/
// A file name line inside a memory-change notice ("Changed: memory/x.md").
const FILE_LINE = /^(?:Changed|Added|Removed|Deleted): (?:memory\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.md\s*$/
// Orca's stamp on a one-off scheduled run, as the last line of the prompt.
const RUN_STAMP = /^\[Orca: it is [^\]\n]*, the time you were asked to act at\.[^\]\n]*\]\s*$/
// Orca's built-in routine prompts, by their exact first (and last) lines.
const TIDY_UP_HEAD = /^Tidy-up: tidy your memory using your chats since your last tidy-up\. You have no tools in this run: everything you need is below, and Orca writes your files from your reply\.\s*$/
const LOOK_AROUND_HEAD = /^Look around: find what is waiting on your owner and suggest up to \d+ next steps for their Suggestions list\.\s*$/
const LOOK_AROUND_TAIL = /^When done, end with NO_REPLY; one short line for your owner may come before it\.\s*$/

// Index after the block's ">>>" line, or -1 when it never closes.
function blockEnd(lines, i) {
  for (let j = i + 1; j < lines.length; j++) if (BLOCK_CLOSE.test(lines[j])) return j + 1
  return -1
}

// Index after the note that starts at line i (its closing "]" ends a line;
// data blocks inside are skipped), or -1 when it never closes.
function noteEnd(lines, i) {
  for (let j = i; j < lines.length;) {
    if (j > i && BLOCK_OPEN.test(lines[j])) {
      j = blockEnd(lines, j)
      if (j < 0) return -1
      continue
    }
    if (lines[j].trimEnd().endsWith(']')) return j + 1
    j++
  }
  return -1
}

const skipBlank = (lines, i) => { while (i < lines.length && !lines[i].trim()) i++; return i }

// Index after the bot's file that starts after the blank line at j, or -1
// unless the lines are exactly the file (Orca sends it trimmed), plain or
// as one <<< >>> block, followed by a blank line or the end of the turn.
function snapshotEnd(lines, j, file) {
  if (typeof file !== 'string' || !file.trim() || j >= lines.length || lines[j].trim()) return -1
  const line = k => (lines[k] ?? '').replace(/\r$/, '')
  let k = j + 1
  const quoted = BLOCK_OPEN.test(line(k))
  if (quoted) k++
  for (const want of file.trim().split(/\r?\n/)) {
    if (k >= lines.length || line(k) !== want) return -1
    k++
  }
  if (quoted) {
    if (!BLOCK_CLOSE.test(line(k))) return -1
    k++
  }
  return k >= lines.length || !line(k).trim() ? k : -1
}

// Index after a rules update's body that starts at line i (the line after the
// note), or -1 when it is not exactly: blank, name line, blank, "## Tools",
// blank, lines, blank, "## Rules", blank, lines, then a blank line or the end.
function rulesBodyEnd(lines, i) {
  const blank = k => k < lines.length && !lines[k].trim()
  const text = k => k < lines.length && Boolean(lines[k].trim())
  // One section: its header at k, a blank line, then one block of lines.
  const section = (k, head) => {
    if (!head.test(lines[k] || '') || !blank(k + 1) || !text(k + 2)) return -1
    k += 2
    while (text(k)) k++
    return k
  }
  if (!blank(i)) return -1
  let k = i + 1
  if (!TOOLS_HEAD.test(lines[k] || '')) {
    if (!text(k) || lines[k].startsWith('[') || !blank(k + 1)) return -1
    k += 2
  }
  k = section(k, TOOLS_HEAD)
  if (k < 0 || !blank(k)) return -1
  return section(k + 1, RULES_HEAD)
}

// The leading notes: { end (line index after them), parts } or null
// when a part is unterminated.
function envelopePrefix(lines, files) {
  let i = skipBlank(lines, 0)
  let parts = 0
  for (;;) {
    const start = skipBlank(lines, i)
    if (start >= lines.length) return { end: start, parts }
    const line = lines[start]
    // A label, file line or data block belongs to the note right above it,
    // with no blank line between; anything else is owner text.
    const attached = parts > 0 && start === i
    let j
    if (NOTE.test(line)) {
      // A rules update counts only with Orca's exact one-line header;
      // anything else that starts like one is owner text, all of it.
      if (RULES_START.test(line) && !RULES_NOTE.test(line)) return { end: start, parts }
      j = noteEnd(lines, start)
      if (j < 0) return null
      if (RULES_NOTE.test(line)) {
        // Unsure of the shape: the note and all after it stay owner text.
        const k = rulesBodyEnd(lines, j)
        if (k < 0) return { end: start, parts }
        j = k
      } else if (SNAPSHOT_NOTICE.test(line)) {
        // The file counts only when its notice is one line and what follows
        // is exactly the bot's current file (plain or as one <<< >>> block),
        // ending at a blank line or the end of the turn. Otherwise owner
        // words could be inside it: a SOUL.md snapshot and all after it stay
        // owner text, and a MEMORY.md notice is taken alone, as before
        // version 4, so its text stays owner text.
        const k = j === start + 1 ? snapshotEnd(lines, j, SOUL_NOTICE.test(line) ? files?.soul : files?.memory) : -1
        if (k >= 0) j = k
        // A lone MEMORY.md notice needs a blank line or the end of the turn
        // after it, so nothing glued to it is read as a new envelope part.
        else if (SOUL_NOTICE.test(line) || j !== start + 1 || (lines[j] ?? '').trim()) return { end: start, parts }
      }
    } else if ((LABEL.test(line) && attached || IDLE_LABEL.test(line) && parts) && BLOCK_OPEN.test(lines[start + 1] || '')) {
      j = blockEnd(lines, start + 1)
      if (j < 0) return null
    } else if (FILE_LINE.test(line) && attached) {
      j = start + 1
    } else if (BLOCK_OPEN.test(line) && attached) {
      j = blockEnd(lines, start)
      if (j < 0) return null
    } else {
      return { end: start, parts }
    }
    parts++
    i = j
  }
}

function routinePrompt(lines) {
  const body = lines.filter(l => l.trim())
  if (!body.length) return false
  if (TIDY_UP_HEAD.test(body[0])) return true
  if (LOOK_AROUND_HEAD.test(body[0]) && LOOK_AROUND_TAIL.test(body.at(-1))) return true
  return false
}

// files: { soul, memory }, the current text of the bot's SOUL.md and
// MEMORY.md when known; a snapshot is taken only when it is exactly one.
// Returns null when the text carries no envelope or the parse is unsure.
// Otherwise { owner, ownerStart, mail, routine }: owner is the trimmed text
// after the notes (possibly empty), ownerStart its UTF-16 offset, mail says
// the turn is agent mail and routine says it is an Orca routine prompt
// or a one-off scheduled run.
export function splitEnvelope(text, { files = null } = {}) {
  if (typeof text !== 'string' || !text) return null
  const lines = text.split('\n')
  const last = lines.findLast(l => l.trim())
  if (last && RUN_STAMP.test(last)) return { owner: '', ownerStart: text.length, mail: false, routine: true }
  const prefix = envelopePrefix(lines, files)
  if (!prefix) return null
  const rest = lines.slice(prefix.end)
  const routine = routinePrompt(rest)
  if (!prefix.parts && !routine) return null
  const ownerStart = Math.min(lines.slice(0, prefix.end).reduce((n, l) => n + l.length + 1, 0), text.length)
  // A turn whose text after the notes starts with Orca's mail header is mail,
  // all of it: other agents write its body, so no owner tail is taken from it.
  const first = rest.find(l => l.trim())
  if (!routine && first !== undefined && MAIL_HEAD.test(first)) return { owner: '', ownerStart, mail: true, routine: false }
  return { owner: routine ? '' : rest.join('\n').trim(), ownerStart, mail: false, routine }
}

// Agent-generated context that is never owner speech: a compacted session
// summary and a verbatim copy of a memory file.
export function generatedContext(text) {
  return /^This session is being continued from a previous conversation that ran out of context\./.test(text) || /^BEGIN ([A-Za-z0-9_./-]{1,64}\.md)\r?\n[\s\S]*\r?\nEND \1\s*$/.test(text)
}

// Forms that envelope versions before 4 did not take, so a cached owner
// record may start with one: Orca's rules update and a SOUL.md or MEMORY.md
// snapshot. Returns splitEnvelope's result for the text from its first
// non-blank character at or after from (ownerStart counted from the start of
// text), or null when the text does not start with one of these forms or the
// parse is unsure.
const LEAKED = /^\[(?:Orca rules update(?:\]|: )|Your SOUL\.md was updated\b|Your MEMORY\.md [^\]\n]{0,80}\bIts current text follows\.\])/
export function leakedEnvelope(text, from = 0, files = null) {
  if (typeof text !== 'string') return null
  let start = Math.max(0, from)
  while (start < text.length && /\s/.test(text[start])) start++
  const tail = text.slice(start)
  if (!LEAKED.test(tail)) return null
  const envelope = splitEnvelope(tail, { files })
  return envelope ? { ...envelope, ownerStart: start + envelope.ownerStart } : null
}
