// Deterministic local redaction. Never persist the original matched values.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readText, writeInHome } from './files.mjs'

export function redact(text, literals = [], preserveLength = false) {
  const hide = value => preserveLength ? '*'.repeat(value.length) : '[REDACTED]'
  let out = String(text)
  for (const value of literals) if (typeof value === 'string' && value.length >= 4) out = out.split(value).join(hide(value))
  return out
    .replace(/https?:\/\/[^\s<>"')]+/gi, value => {
      try {
        const url = new URL(value)
        if (url.username || url.password || /(?:token|key|secret|password|signature|sig|auth|code)=/i.test(url.search) || /(?:webhooks?|hooks|services)\//i.test(url.pathname)) return hide(value)
      } catch {}
      return value
    })
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[A-Z0-9]{16})\b/g, hide)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, hide)
    .replace(/\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi, (_, prefix, value) => prefix + hide(value))
    .replace(/\b((?:api[_ -]?key|(?:(?:access|refresh|auth|webhook)[_ -]?)?token|secret|password|license(?:[_ -]?(?:key|code))?)["']?\s*[:=]\s*)(["']?[^\s,"';]{8,}["']?)/gi, (_, prefix, value) => prefix + hide(value))
    .replace(/\b[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){3,7}\b/g, hide)
}

export const scrubHash = value => createHash('sha256').update(value).digest('hex')
export function redactHashes(text, hashes = [], preserveLength = false) {
  text = String(text)
  const denied = new Set(hashes.filter(h => typeof h === 'string'))
  const rules = hashes.filter(h => h && typeof h === 'object' && Number.isInteger(h.length) && h.length >= 4)
  let out = '', cursor = 0
  for (const match of text.matchAll(/[^\s<>"'`(),;]+/g)) {
    if (match.index < cursor) continue
    const rule = rules.find(r => scrubHash(text.slice(match.index, match.index + r.length)) === r.hash)
    const length = rule?.length || (denied.has(scrubHash(match[0])) ? match[0].length : 0)
    if (!length) continue
    out += text.slice(cursor, match.index) + (preserveLength ? '*'.repeat(length) : '[REDACTED]')
    cursor = match.index + length
  }
  return redact(out + text.slice(cursor), [], preserveLength)
}

// Explicitly quoted owner requests are exact removals, not model inference.
export function requestedScrubs(messages) {
  const values = []
  for (const m of messages) if (m.role === 'user' && (/\b(?:scrub|redact|forget)\b/i.test(m.text) || /\bremove\b/i.test(m.text) && /\b(?:digest|cache|chat|history|secret|token|key|license)\b/i.test(m.text))) {
    for (const match of m.text.matchAll(/[`"']([^`"'\n]{4,2048})[`"']/g)) values.push(match[1])
  }
  return values
}

// Owner scrub requests can be supplied locally without placing their values in
// command arguments. Only plugin-generated digest files are rewritten.
export function scrubDigests(home, env = process.env, literals = [], hashes = [], owned = {}) {
  let changed = 0
  let names = []
  try { names = readdirSync(join(home, 'mind/digest')) } catch { return 0 }
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}(?:-[a-z-]+)?\.md$/.test(name)) continue
    const rel = `mind/digest/${name}`
    const before = readText(join(home, rel), '')
    if (!/^# (?:Chat digest|Consumed chat digest)/.test(before)) continue
    // Routine upkeep may only rewrite the exact published digest. An explicit
    // owner scrub authorizes targeted redaction of older generated digests too.
    if (!literals.length && owned[rel] !== scrubHash(before)) continue
    const after = redactHashes(redact(before, literals), hashes)
    if (after !== before) { writeInHome(home, rel, after, env); changed++ }
  }
  return changed
}
