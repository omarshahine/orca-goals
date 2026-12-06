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
// Orca's routine prompts are recognized only by their exact shape.

// Runtime notes Orca adds. "[Your ..." is limited to the known file-change
// notices so an owner sentence such as "[Your call] ..." stays owner text.
const NOTE = /^\[(?:Orca: |Agent mail\. |Since your last message: |Your (?:SOUL\.md|MEMORY\.md|USER\.md|AGENTS\.md|memory\/)[^\]\n]{0,80}?(?:was updated|changed|were updated)\b)/
// This notice is followed by the whole new file, up to the next note.
const SOUL_NOTICE = /^\[Your SOUL\.md was updated\b/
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

// The leading notes: { end (line index after them), parts } or null
// when a part is unterminated.
function envelopePrefix(lines) {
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
      j = noteEnd(lines, start)
      if (j < 0) return null
      if (SOUL_NOTICE.test(line)) {
        // The new file runs to the next note after a blank line.
        let k = j
        while (k < lines.length && !(NOTE.test(lines[k]) && k > 0 && !lines[k - 1].trim())) k++
        if (k >= lines.length) return parts ? { end: start, parts } : null
        j = k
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

// Returns null when the text carries no envelope or the parse is unsure.
// Otherwise { owner, ownerStart, mail, routine }: owner is the trimmed text
// after the notes (possibly empty), ownerStart its UTF-16 offset, mail says
// the turn is agent mail and routine says it is an Orca routine prompt
// or a one-off scheduled run.
export function splitEnvelope(text) {
  if (typeof text !== 'string' || !text) return null
  const lines = text.split('\n')
  const last = lines.findLast(l => l.trim())
  if (last && RUN_STAMP.test(last)) return { owner: '', ownerStart: text.length, mail: false, routine: true }
  const prefix = envelopePrefix(lines)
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
