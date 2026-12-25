// Deterministic local redaction. Never persist the original matched values.
import { readdirSync, readFileSync, openSync, writeFileSync, closeSync, linkSync, unlinkSync, constants } from 'node:fs'
import { join } from 'node:path'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readText, readJson, writeInHome, ensureDirIn, parentIdentity } from './files.mjs'
import { resolveWritable } from './guard.mjs'
import { retryTransient } from './platform.mjs'

// Bump whenever built-in redaction patterns change so retained sources rescrub.
export const REDACT_VERSION = 4

// Credential-bearing query names vary by provider, casing and separator.
// Normalize before matching so prefixes/suffixes cannot hide a credential.
// Known ordinary query fields are explicitly preserved for readable URLs.
function credentialQueryKey(key) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  return !['postcode', 'barcode', 'keyword', 'keywords', 'keys', 'sortkey', 'author', 'authority', 'signup', 'codec', 'countrycode', 'currencycode'].includes(normalized) && /token|secret|signature|password|key|credential|^(?:sig|auth|code)|(?:sig|auth|code)$/.test(normalized)
}

const ORCA_PAIRING_LINK = /orca:\/\/pair(?=$|[/?#\s<>"'`()])/gi
const PAIRING_LINK_STOP = /[\s<>"'`]/

function* pairingLinkRanges(text) {
  const pattern = new RegExp(ORCA_PAIRING_LINK)
  let match
  while ((match = pattern.exec(text))) {
    const from = match.index
    const markdown = text.slice(Math.max(0, from - 2), from) === ']('
    let depth = 0
    let to = pattern.lastIndex
    for (; to < text.length && !PAIRING_LINK_STOP.test(text[to]); to++) {
      if (!markdown) continue
      // A balanced pair belongs to the destination. The first unmatched
      // closing parenthesis ends the surrounding Markdown link.
      if (text[to] === '(') depth++
      if (text[to] === ')') {
        if (depth === 0) break
        depth--
      }
    }
    pattern.lastIndex = to
    yield { from, to }
  }
}

export function redact(text, literals = [], preserveLength = false) {
  const hide = value => preserveLength ? '*'.repeat(value.length) : '[REDACTED]'
  text = String(text)
  let out = '', cursor = 0
  for (const { from, to } of pairingLinkRanges(text)) {
    out += text.slice(cursor, from) + hide(text.slice(from, to))
    cursor = to
  }
  out += text.slice(cursor)
  for (const value of literals) if (typeof value === 'string' && value.length >= 4) out = out.split(value).join(hide(value))
  return out
    .replace(/https?:\/\/[^\s<>"')]+/gi, value => {
      try {
        const url = new URL(value)
        if (url.username || url.password || [...url.searchParams.keys()].some(credentialQueryKey) || /(?:webhooks?|hooks)\//i.test(url.pathname) || url.hostname === 'hooks.slack.com' && /^\/services\//.test(url.pathname)) return hide(value)
      } catch {}
      return value
    })
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[A-Z0-9]{16})\b/g, hide)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, hide)
    .replace(/\b((?:authorization\s*:\s*)?bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi, (_, prefix, value) => !/^bearer\s+$/.test(prefix) || /[0-9._~+\/-]/.test(value) ? prefix + hide(value) : prefix + value)
    .replace(/\b((?:api[_ -]?key|(?:(?:access|refresh|auth|webhook)[_ -]?)?token|secret|password|license(?:[_ -]?(?:key|code))?)["']?\s*[:=]\s*)(["']?[^\s,"';]{8,}["']?)/gi, (_, prefix, value) => prefix + hide(value))
    .replace(/(?<![A-Z0-9-])[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){3,7}(?![A-Z0-9-])/g, value => /^[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}$/.test(value) ? value : hide(value))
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

const UNICODE_TOKEN_WORD = /[\p{L}\p{N}]/u
const URL_TOKEN_STOP = /[\s<>"'`(),;]/u
// Bits: identifier word, email local-part, email domain.
function tokenClass(code) {
  if (code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122) return 7
  if (code === 95) return 3
  if (code === 43) return 2
  if (code === 45 || code === 46) return 6
  return code > 127 && UNICODE_TOKEN_WORD.test(String.fromCodePoint(code)) ? 7 : 0
}
const tokenWidth = code => code > 0xffff ? 2 : 1
function urlAt(text, at) {
  if (text.charCodeAt(at) !== 104) return false
  const prefix = text.startsWith('https://', at) ? 8 : text.startsWith('http://', at) ? 7 : 0
  return prefix > 0 && at + prefix < text.length && !URL_TOKEN_STOP.test(text[at + prefix])
}
function urlEnd(text, at) {
  while (at < text.length && !URL_TOKEN_STOP.test(text[at])) at++
  return at
}

// An email candidate run is inspected once, then either emitted as an email
// or partitioned once into identifiers. Failed candidates never restart a
// suffix scan. The token shapes match the former URL/email/identifier regex.
function* wholeTokens(text) {
  let at = 0
  while (at < text.length) {
    if (urlAt(text, at)) {
      const to = urlEnd(text, at)
      yield { from: at, to }
      at = to
      continue
    }
    let code = text.codePointAt(at)
    if (!(tokenClass(code) & 2)) { at += tokenWidth(code); continue }
    const from = at
    let end = at
    while (end < text.length && tokenClass(code = text.codePointAt(end)) & 2) end += tokenWidth(code)
    if (text[end] === '@' && tokenClass(text.codePointAt(end + 1)) & 4) {
      let to = end + 1
      while (to < text.length && tokenClass(code = text.codePointAt(to)) & 4) to += tokenWidth(code)
      yield { from, to }
      at = to
      continue
    }
    let cursor = from
    let consumedUrl = false
    while (cursor < end) {
      if (urlAt(text, cursor)) {
        const to = urlEnd(text, cursor)
        yield { from: cursor, to }
        at = to
        consumedUrl = true
        break
      }
      code = text.codePointAt(cursor)
      if (!(tokenClass(code) & 1)) { cursor += tokenWidth(code); continue }
      const start = cursor
      while (cursor < end && tokenClass(code = text.codePointAt(cursor)) & 1) cursor += tokenWidth(code)
      while ((text[cursor] === '-' || text[cursor] === '.') && tokenClass(text.codePointAt(cursor + 1)) & 1) {
        cursor++
        while (cursor < end && tokenClass(code = text.codePointAt(cursor)) & 1) cursor += tokenWidth(code)
      }
      yield { from: start, to: cursor }
    }
    if (!consumedUrl) at = end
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
  const tokenResults = new Map()
  if (unknown.length) for (const token of wholeTokens(text)) {
    const value = text.slice(token.from, token.to)
    let found = tokenResults.get(value)
    if (found === undefined) {
      const hashesByFormat = new Map()
      found = unknown.some(r => {
        const format = `${r.algorithm || 'sha256'}:${r.input || ''}`
        if (!hashesByFormat.has(format)) hashesByFormat.set(format, r.algorithm === 'hmac-sha256' ? fingerprint(value, r) : scrubHash(value))
        return hashesByFormat.get(format) === r.hash
      })
      // Invocation-local only: repeated short tokens avoid repeated crypto,
      // without retaining plaintext between scans or growing an unbounded map.
      if (tokenResults.size >= 1024) tokenResults.delete(tokenResults.keys().next().value)
      tokenResults.set(value, found)
    }
    if (found) tokenMatches.push(token)
  }
  // Find pairing links in the original text. A scrub rule matching just the
  // scheme must not hide the prefix from built-in redaction and leave the link.
  const links = pairingLinkRanges(text)
  let link = links.next().value
  for (let start = 0; start < text.length; start++) {
    if (link?.from === start) {
      embeddedMatches.push(link)
      link = links.next().value
    }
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
    const recoveryRel = `mind/privacy/digest-scrubs/${scrubHash(rel)}.json`
    const recovery = readJson(resolveWritable(home, recoveryRel, env), null)
    // A prior file write may have succeeded while its state commit failed.
    // Only exact recorded bytes may repair ownership on the next pass.
    const recovered = recovery?.rel === rel && recovery.beforeHash === owned[rel] && recovery.hash === scrubHash(before)
    if (!preview && (recovered || recovery?.rel === rel && recovery.hash === owned[rel] && recovery.hash === scrubHash(before))) changes.push(recovery)
    if (!/^# (?:Chat digest|Consumed chat digest)/.test(before)) continue
    // Routine upkeep may only rewrite the exact published digest. An explicit
    // owner scrub authorizes targeted redaction of older generated digests too.
    if (!explicit && !recovered && owned[rel] !== scrubHash(before)) continue
    const after = redactHashes(redact(before, literals, true), context.rules, true, context.fingerprint)
    if (after !== before) {
      const change = { rel, beforeHash: scrubHash(before), hash: scrubHash(after), ranges: maskRanges(before, after) }
      if (!preview) {
        writeInHome(home, recoveryRel, JSON.stringify(recovered ? { ...change, beforeHash: recovery.beforeHash, ranges: [...(recovery.ranges || []), ...change.ranges] } : change) + '\n', env)
        writeInHome(home, rel, after, env)
      }
      changes.push(change)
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
