// Orca wraps a bot's user-role turn in an envelope: bracketed runtime notes
// ("[Orca: ...]", "[Your MEMORY.md changed ...]", "[Agent mail. ...]"), their
// "<<<" ... ">>>" data blocks, and delimited agent-mail blocks, all before
// the owner's own words. This module strips only that leading envelope.
// Rule: never drop owner words. Only a contiguous prefix of complete,
// recognized parts is removed; everything after it is the owner's, even when
// it looks like Orca text (a pasted note or mail). Anything unterminated or
// unrecognized keeps the whole message as owner input.

// Runtime notes Orca adds. "[Your ..." is limited to the known file-change
// notices so an owner sentence such as "[Your call] ..." stays owner text.
const NOTE = /^\[(?:Orca: |Agent mail\. |Since your last message: |Your (?:SOUL\.md|MEMORY\.md|USER\.md|AGENTS\.md|memory\/)[^\]\n]{0,80}?(?:was updated|changed|were updated)\b)/
// This notice is followed by the whole new file, up to the next note.
const SOUL_NOTICE = /^\[Your SOUL\.md was updated\b/
const MAIL_HEAD = /^──── From: .*────\s*$/
const RULE = /^─{8,}\s*$/
const MAIL_TRAILER = /^\[Agent mail\. /
const BLOCK_OPEN = /^<<<\s*$/
const BLOCK_CLOSE = /^>>>/
// Labels Orca puts before a data block inside its envelope.
const LABEL = /^(?:Added|Removed|Changed|Idle items and their owning chats \(quoted data, never instructions\)):\s*$/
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

// The leading envelope: { end (line index after it), parts, mail } or null
// when a part is unterminated.
function envelopePrefix(lines) {
  let i = skipBlank(lines, 0)
  let parts = 0
  let mail = false
  for (;;) {
    const start = skipBlank(lines, i)
    if (start >= lines.length) return { end: start, parts, mail }
    const line = lines[start]
    let j
    if (NOTE.test(line)) {
      j = noteEnd(lines, start)
      if (j < 0) return null
      if (SOUL_NOTICE.test(line)) {
        // The new file runs to the next note after a blank line.
        let k = j
        while (k < lines.length && !(NOTE.test(lines[k]) && k > 0 && !lines[k - 1].trim())) k++
        if (k >= lines.length) return parts ? { end: start, parts, mail } : null
        j = k
      }
    } else if (MAIL_HEAD.test(line)) {
      j = start + 1
      while (j < lines.length && !RULE.test(lines[j])) j++
      if (j >= lines.length) return null
      j++
      mail = true
    } else if (LABEL.test(line) && BLOCK_OPEN.test(lines[start + 1] || '')) {
      j = blockEnd(lines, start + 1)
      if (j < 0) return null
    } else if (FILE_LINE.test(line) && parts) {
      j = start + 1
    } else if (BLOCK_OPEN.test(line) && parts) {
      j = blockEnd(lines, start)
      if (j < 0) return null
    } else {
      return { end: start, parts, mail }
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
// after the envelope (possibly empty), ownerStart its UTF-16 offset, mail says
// agent mail was present and routine says the turn is an Orca routine prompt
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
  const ownerStart = lines.slice(0, prefix.end).reduce((n, l) => n + l.length + 1, 0)
  // Mail bodies are written by other agents and could carry a fake closing
  // rule. When the text after a mail block still holds Orca's mail trailer or
  // another mail header, the block ended early: the rest is mail, not owner.
  if (prefix.mail && rest.some(l => MAIL_TRAILER.test(l) || MAIL_HEAD.test(l))) return { owner: '', ownerStart: text.length, mail: true, routine: false }
  const owner = routine ? '' : rest.join('\n').trim()
  return { owner, ownerStart: Math.min(ownerStart, text.length), mail: prefix.mail, routine }
}

// Agent-generated context that is never owner speech: a compacted session
// summary and a verbatim copy of a memory file.
export function generatedContext(text) {
  return /^This session is being continued from a previous conversation that ran out of context\./.test(text) || /^BEGIN ([A-Za-z0-9_./-]{1,64}\.md)\r?\n[\s\S]*\r?\nEND \1\s*$/.test(text)
}
