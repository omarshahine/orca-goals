// Orca wraps a bot's user-role turn in an envelope: bracketed runtime notes
// ("[Orca: ...]", "[Your MEMORY.md changed ...]", "[Agent mail. ...]"), their
// "<<<" ... ">>>" data blocks, and delimited agent-mail blocks. The owner's
// own words, when there are any, come after the last of these. This module
// separates the envelope from the owner's text so the digest keeps the owner
// and drops the runtime chatter. Unrecognized shapes fail open: the message
// stays owner input.

// Runtime notes Orca adds. "[Your ..." is limited to the known file-change
// notices so an owner sentence such as "[Your call] ..." stays owner text.
const NOTE = /^\[(?:Orca: |Agent mail\. |Since your last message: |Your (?:SOUL\.md|MEMORY\.md|USER\.md|AGENTS\.md|memory\/)[^\]\n]{0,80}?(?:was updated|changed|were updated)\b)/
const MAIL_HEAD = /^──── From: .*────\s*$/
const RULE = /^─{8,}\s*$/
const BLOCK_OPEN = /^<<<\s*$/
const BLOCK_CLOSE = /^>>>/
const LABEL = /^[A-Z][A-Za-z ]{0,30}:\s*$/
// Orca's stamp on a scheduled routine run ("the time you were asked to act at").
const RUN_STAMP = /^\[Orca: it is [^\]\n]*the time you were asked to act at\b/
// Orca's built-in routines (Look around, Tidy-up) end their prompt this way.
const ROUTINE_TAIL = /\bend with NO_REPLY\b/

function skipBlock(lines, i) {
  let j = i + 1
  while (j < lines.length && !BLOCK_CLOSE.test(lines[j])) j++
  return Math.min(j + 1, lines.length)
}

// Returns null when the text carries no envelope. Otherwise
// { owner, mail, routine }: owner is the text after the last envelope part
// (trimmed, possibly empty), mail says agent mail was present and routine
// says the turn is an Orca routine or scheduled run prompt.
export function splitEnvelope(text) {
  if (typeof text !== 'string' || !text) return null
  const lines = text.split('\n')
  // A one-off scheduled prompt carries Orca's run stamp as its last line.
  const last = lines.findLast(l => l.trim())
  if (last && RUN_STAMP.test(last) && last.trimEnd().endsWith(']')) return { owner: '', mail: false, routine: true }
  let parts = 0
  let mail = false
  let routine = false
  let after = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (NOTE.test(line)) {
      let j = i
      let closed = false
      while (j < lines.length) {
        if (j > i && BLOCK_OPEN.test(lines[j])) { j = skipBlock(lines, j); continue }
        if (lines[j].trimEnd().endsWith(']')) { closed = true; j++; break }
        j++
      }
      // An unclosed note is not a recognized envelope part: keep the text.
      if (!closed) { if (!parts) return null; i++; continue }
      if (RUN_STAMP.test(line)) routine = true
      // Data blocks (optionally labelled, such as "Added:") belong to the note.
      for (;;) {
        let k = j
        while (k < lines.length && !lines[k].trim()) k++
        if (k < lines.length && LABEL.test(lines[k]) && k + 1 < lines.length && BLOCK_OPEN.test(lines[k + 1])) k++
        if (k < lines.length && BLOCK_OPEN.test(lines[k])) { j = skipBlock(lines, k); continue }
        break
      }
      parts++
      i = after = j
      continue
    }
    if (MAIL_HEAD.test(line)) {
      let j = i + 1
      while (j < lines.length && !RULE.test(lines[j])) j++
      mail = true
      parts++
      i = after = Math.min(j + 1, lines.length)
      continue
    }
    // Orca puts the envelope first. Text before it means the owner wrote
    // (or pasted) a note-like line, so the whole message stays theirs.
    if (!parts && line.trim()) return null
    i++
  }
  if (!parts) return null
  const owner = lines.slice(after).join('\n').trim()
  if (ROUTINE_TAIL.test(owner)) routine = true
  return { owner: routine ? '' : owner, mail, routine }
}

// Agent-generated context that is never owner speech: a compacted session
// summary and a verbatim copy of a memory file.
export function generatedContext(text) {
  return /^This session is being continued from a previous conversation that ran out of context\./.test(text) || /^BEGIN ([A-Za-z0-9_./-]{1,64}\.md)\r?\n[\s\S]*\r?\nEND \1\s*$/.test(text)
}
