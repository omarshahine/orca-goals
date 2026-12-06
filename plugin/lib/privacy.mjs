// Deterministic local redaction. Never persist the original matched values.
import { readdirSync, readFileSync, openSync, writeFileSync, closeSync, linkSync, unlinkSync, constants } from 'node:fs'
import { join } from 'node:path'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readText, writeInHome, ensureDirIn, parentIdentity } from './files.mjs'
import { resolveWritable } from './guard.mjs'
import { retryTransient } from './platform.mjs'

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
export const SCRUB_KEY_PATH = 'mind/privacy/scrub.key'

function localScrubKey(home, env, requireExisting) {
  let path = resolveWritable(home, SCRUB_KEY_PATH, env)
  try {
    const key = retryTransient(() => readFileSync(path))
    if (key.length !== 32) throw new Error('Invalid local scrub key')
    return key
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    if (requireExisting) throw new Error('Local scrub key is missing; restore it before reading or writing scrubbed coverage')
  }
  const dir = ensureDirIn(home, 'mind/privacy', env)
  path = resolveWritable(home, SCRUB_KEY_PATH, env)
  const identity = parentIdentity(home, SCRUB_KEY_PATH, env)
  const tmp = join(dir, `.scrub-key-${process.pid}-${randomBytes(12).toString('hex')}`)
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
  try {
    try { writeFileSync(fd, randomBytes(32)) } finally { closeSync(fd) }
    resolveWritable(home, SCRUB_KEY_PATH, env)
    if (parentIdentity(home, SCRUB_KEY_PATH, env) !== identity) throw new Error('Privacy directory changed during key publication')
    try { retryTransient(() => linkSync(tmp, path)) } catch (err) { if (err.code !== 'EEXIST') throw err }
  } finally { retryTransient(() => unlinkSync(tmp)) }
  const key = retryTransient(() => readFileSync(resolveWritable(home, SCRUB_KEY_PATH, env)))
  if (key.length !== 32) throw new Error('Invalid local scrub key')
  return key
}

export function scrubContext(home, rules = [], env = process.env, values = []) {
  if (!rules.length && !values.length) return { rules: [], fingerprint: null }
  const key = localScrubKey(home, env, rules.some(r => r?.algorithm === 'hmac-sha256'))
  const sign = (value, input) => createHmac('sha256', key).update(`orca-goals-scrub-v1\0${input}\0`).update(value).digest('hex')
  const migrated = rules.map(rule => {
    if (rule?.algorithm === 'hmac-sha256') {
      if (!['text', 'sha256'].includes(rule.input)) throw new Error('Invalid scrub fingerprint format')
      return { ...rule }
    }
    if (rule?.algorithm !== undefined) throw new Error('Unsupported scrub fingerprint format')
    const hash = typeof rule === 'string' ? rule : rule.hash
    return { algorithm: 'hmac-sha256', input: 'sha256', hash: sign(hash, 'sha256'), ...(typeof rule !== 'string' && rule.length ? { length: rule.length } : {}) }
  })
  for (const value of values) {
    const known = migrated.find(r => r.hash === sign(r.input === 'sha256' ? scrubHash(value) : value, r.input))
    if (known) known.length = value.length
    else migrated.push({ algorithm: 'hmac-sha256', input: 'text', hash: sign(value, 'text'), length: value.length })
  }
  const unique = new Map()
  for (const rule of migrated) {
    const id = `${rule.input}:${rule.hash}`
    if (rule.length || !unique.has(id)) unique.set(id, rule)
  }
  return {
    rules: [...unique.values()],
    fingerprint: (value, rule) => sign(rule.input === 'sha256' ? scrubHash(value) : value, rule.input),
  }
}

export function redactHashes(text, hashes = [], preserveLength = false, fingerprint = null) {
  text = String(text)
  if (!hashes.length) return redact(text, [], preserveLength)
  if (hashes.some(r => r?.algorithm === 'hmac-sha256') && !fingerprint) throw new Error('A local scrub key is required')
  const rules = hashes.map(r => typeof r === 'string' ? { hash: r } : r)
  const lengths = [...new Set(rules.filter(r => r.length).map(r => r.length))].sort((a, b) => b - a)
  const unknown = rules.filter(r => !r.length)
  const tokenMatches = []
  const embeddedMatches = []
  // Keep URLs, emails and punctuation-bearing IDs whole. Other words split
  // at punctuation boundaries, so a bare hash never requires substring scans.
  const tokens = /https?:\/\/[^\s<>"'`(),;]+|[\p{L}\p{N}_+.-]+@[\p{L}\p{N}.-]+|[\p{L}\p{N}_]+(?:[-.][\p{L}\p{N}_]+)*/gu
  if (unknown.length) for (const token of text.matchAll(tokens)) {
    const hashesByFormat = new Map()
    if (unknown.some(r => {
      const format = `${r.algorithm || 'sha256'}:${r.input || ''}`
      if (!hashesByFormat.has(format)) hashesByFormat.set(format, r.algorithm === 'hmac-sha256' ? fingerprint(token[0], r) : scrubHash(token[0]))
      return hashesByFormat.get(format) === r.hash
    })) tokenMatches.push({ from: token.index, to: token.index + token[0].length })
  }
  for (let start = 0; start < text.length; start++) {
    for (const length of lengths) {
      if (start + length > text.length) continue
      const value = text.slice(start, start + length)
      const found = rules.some(r => r.length === length && (r.algorithm === 'hmac-sha256' ? fingerprint(value, r) : scrubHash(value)) === r.hash)
      if (!found) continue
      embeddedMatches.push({ from: start, to: start + length })
      break
    }
  }
  const merged = []
  let tokenIndex = 0, embeddedIndex = 0
  while (tokenIndex < tokenMatches.length || embeddedIndex < embeddedMatches.length) {
    const token = tokenMatches[tokenIndex], embedded = embeddedMatches[embeddedIndex]
    const range = !embedded || token && token.from <= embedded.from ? tokenMatches[tokenIndex++] : embeddedMatches[embeddedIndex++]
    const last = merged.at(-1)
    if (last && range.from <= last.to) last.to = Math.max(last.to, range.to)
    else merged.push({ ...range })
  }
  let out = '', cursor = 0
  for (const range of merged) {
    out += text.slice(cursor, range.from) + (preserveLength ? '*'.repeat(range.to - range.from) : '[REDACTED]')
    cursor = range.to
  }
  return redact(out + text.slice(cursor), [], preserveLength)
}

// Owner scrub requests can be supplied locally without placing their values in
// command arguments. Only plugin-generated digest files are rewritten.
export function scrubDigests(home, env = process.env, literals = [], hashes = [], owned = {}, { preview = false, explicit = literals.length > 0, changes = [] } = {}) {
  const context = scrubContext(home, hashes, env)
  let changed = 0
  let names = []
  try { names = readdirSync(join(home, 'mind/digest')) } catch { return 0 }
  for (const name of names) {
    if (!/^(?:\d{4}-\d{2}-\d{2}(?:-[a-z-]+)?|backfill-(?:dream|study|skill-review|memory-upkeep|relationships|ideas))\.md$/.test(name)) continue
    const rel = `mind/digest/${name}`
    const before = readText(join(home, rel), '')
    if (!/^# (?:Chat digest|Consumed chat digest)/.test(before)) continue
    // Routine upkeep may only rewrite the exact published digest. An explicit
    // owner scrub authorizes targeted redaction of older generated digests too.
    if (!explicit && owned[rel] !== scrubHash(before)) continue
    const after = redactHashes(redact(before, literals, true), context.rules, true, context.fingerprint)
    if (after !== before) {
      if (!preview) writeInHome(home, rel, after, env)
      changes.push({ rel, beforeHash: scrubHash(before), hash: scrubHash(after), ranges: maskRanges(before, after) })
      changed++
    }
  }
  return changed
}

// Preview contains offsets and hashes only, never the matched text.
export function maskRanges(before, after) {
  const ranges = []
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) {
    const last = ranges.at(-1)
    if (last?.to === i) last.to++
    else ranges.push({ from: i, to: i + 1 })
  }
  return ranges
}
