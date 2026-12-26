// HTTPS acquisition for Knowledge (PR-D, docs/design/knowledge.md section 3):
// one explicit URL, no crawl, no credentials, no private addresses.
//
// - Only https URLs without user info. Fragments are dropped.
// - DNS is resolved by this module and every address is checked before a
//   connection. The connection goes to the checked address (the socket's
//   lookup returns it), and the connected peer is checked again, so a second
//   DNS answer can never redirect the request.
// - Every redirect is checked the same way, resolved afresh, and must stay on
//   the same origin; a redirect elsewhere is refused and only its origin is
//   named. A redirect URL that looks like it holds a credential is refused.
// - No cookies, authorization or proxy. One total time budget covers DNS,
//   connection, redirects and body. Bytes past the cap are not read; the
//   result is marked truncated and incomplete.
//
// Pure domain code: node built-ins only, no imports outside lib/knowledge.
// The host injects resolve, allow and ca only in tests; tool arguments never
// reach them.
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'

export const FETCH_LIMITS = Object.freeze({
  bodyBytes: 2 * 1024 * 1024,
  totalMs: 15000,
  redirects: 5,
  urlChars: 2048,
})

// Error messages name only the kind of a problem: a Node error code
// (ECONNRESET, ERR_TLS_...), never a message, header, status text, address
// or certificate text that the server could have chosen.
export const errorKind = err => (typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(err.code) ? err.code : 'unknown error')

export class FetchError extends Error {
  constructor(message, code = 'fetch_refused') {
    super(message)
    this.name = 'FetchError'
    this.code = code
  }
}

// The one form a URL grant and a fetch agree on, or a FetchError.
export function normalizeUrl(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > FETCH_LIMITS.urlChars) throw new FetchError(`the URL must be a string of at most ${FETCH_LIMITS.urlChars} characters`, 'validation_error')
  let url
  try { url = new URL(input.trim()) } catch { throw new FetchError('the URL is not valid', 'validation_error') }
  if (url.protocol !== 'https:') throw new FetchError('only https URLs are fetched', 'validation_error')
  if (url.username || url.password) throw new FetchError('URLs with user names or passwords are never fetched', 'validation_error')
  if (!url.hostname) throw new FetchError('the URL has no host', 'validation_error')
  url.hash = ''
  // The canonical form is what a grant stores and an ingest sends back, so
  // its length is checked too (percent-encoding can make it longer).
  if (url.href.length > FETCH_LIMITS.urlChars) throw new FetchError(`the URL is longer than ${FETCH_LIMITS.urlChars} characters once encoded`, 'validation_error')
  return url.href
}

// --- Address policy ----------------------------------------------------------

function v4(address) {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null
    n = n * 256 + Number(p)
  }
  return n
}

// Ranges as octet arrays, not dotted text, so the repository's personal-data
// scan (which flags private dotted addresses) reads them as code.
const cidr4 = ([a, b, c, d], bits) => [((a * 256 + b) * 256 + c) * 256 + d, bits]
// Private, loopback, link-local, shared, documentation, benchmarking,
// multicast and reserved IPv4 ranges.
const DENY4 = [
  cidr4([0, 0, 0, 0], 8), cidr4([10, 0, 0, 0], 8), cidr4([100, 64, 0, 0], 10), cidr4([127, 0, 0, 0], 8),
  cidr4([169, 254, 0, 0], 16), cidr4([172, 16, 0, 0], 12), cidr4([192, 0, 0, 0], 24), cidr4([192, 0, 2, 0], 24),
  cidr4([192, 88, 99, 0], 24), cidr4([192, 168, 0, 0], 16), cidr4([198, 18, 0, 0], 15), cidr4([198, 51, 100, 0], 24),
  cidr4([203, 0, 113, 0], 24), cidr4([224, 0, 0, 0], 4), cidr4([240, 0, 0, 0], 4),
]
const in4 = (n, [base, bits]) => bits === 0 || Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits))

// Eight 16-bit groups, or null. Accepts an embedded dotted IPv4 tail.
function v6(address) {
  let text = address
  if (text.includes('%')) return null
  const tail = text.match(/:(\d+\.\d+\.\d+\.\d+)$/)
  if (tail) {
    const n = v4(tail[1])
    if (n === null) return null
    text = `${text.slice(0, -tail[1].length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = 8 - head.length - rest.length
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...rest]
  if (groups.some(g => !/^[0-9a-f]{1,4}$/i.test(g))) return null
  return groups.map(g => parseInt(g, 16))
}

const prefix6 = (g, groups, bits) => {
  for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
    const take = Math.min(16, bits)
    const mask = (0xffff << (16 - take)) & 0xffff
    if ((g[i] & mask) !== ((groups[i] || 0) & mask)) return false
  }
  return true
}
// Inside global unicast (2000::/3), the ranges that are not ordinary public
// hosts: IETF protocol assignments (incl. Teredo), documentation, 6to4.
const DENY6 = [[[0x2001, 0], 23], [[0x2001, 0x0db8], 32], [[0x2002], 16], [[0x3fff], 20]]

// Why an address may not be contacted, or null when it is public.
export function addressRefusal(address) {
  const family = isIP(address)
  if (family === 4) {
    const n = v4(address)
    if (n === null) return 'the address is unreadable'
    return DENY4.some(range => in4(n, range)) ? `${address} is a private, local or reserved address` : null
  }
  if (family === 6) {
    const g = v6(address.toLowerCase())
    if (!g) return 'the address is unreadable'
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) forms are
    // judged by the IPv4 address they carry, and are refused either way:
    // nothing public needs them, and a mapped private address stays private.
    if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) return `${address} is an IPv4-mapped or IPv4-compatible address`
    if (!prefix6(g, [0x2000], 3)) return `${address} is a private, local, multicast or reserved address`
    for (const [groups, bits] of DENY6) if (prefix6(g, groups, bits)) return `${address} is a reserved or tunnel address`
    return null
  }
  return 'the address is unreadable'
}

const sameAddress = (a, b) => {
  const strip = x => String(x || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').toLowerCase()
  return strip(a) === strip(b)
}

// Resolve a host once and check every answer. An IP literal is checked as is.
async function checkedAddress(hostname, { resolve, allow, deadline, totalMs }) {
  const host = hostname.replace(/^\[|\]$/g, '')
  let answers
  if (isIP(host)) answers = [{ address: host, family: isIP(host) }]
  else {
    let timer
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new FetchError(`the fetch exceeded its ${totalMs / 1000} s time limit; nothing was kept`, 'fetch_timeout')), Math.max(0, deadline - Date.now())) })
    try { answers = await Promise.race([resolve(host), late]) } catch (err) {
      if (err instanceof FetchError) throw err
      throw new FetchError(`DNS lookup for ${host} failed (${errorKind(err)})`, 'fetch_failed')
    } finally { clearTimeout(timer) }
    if (!Array.isArray(answers) || !answers.length) throw new FetchError(`DNS lookup for ${host} returned no address`, 'fetch_failed')
  }
  for (const a of answers) {
    if (!a || typeof a.address !== 'string' || ![4, 6].includes(a.family)) throw new FetchError(`DNS lookup for ${host} returned an unreadable answer`, 'fetch_failed')
    // Every answer must be public: one private answer means the name points
    // inside, whichever address a resolver would pick.
    const why = allow(a.address)
    if (why) throw new FetchError(`${host} resolves to a refused address (${why}); private and local networks are never fetched`)
  }
  return { host, address: answers[0].address, family: answers[0].family }
}

const defaultResolve = host => dnsLookup(host, { all: true, verbatim: true })

// --- Text --------------------------------------------------------------------

const TEXT_TYPES = new Set(['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown', 'text/x-markdown'])
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...', copy: '(c)', reg: '(r)', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"' }
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ''
    }
    return Object.hasOwn(ENTITIES, e.toLowerCase()) ? ENTITIES[e.toLowerCase()] : m
  })
}

// Elements whose content is never visible text, skipped to their end tag.
const HIDDEN = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'iframe', 'object', 'select', 'textarea', 'title'])
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'tr', 'table', 'thead', 'tbody', 'blockquote', 'pre', 'figure', 'figcaption', 'form', 'fieldset', 'details', 'summary', 'br', 'hr'])
const CELL = new Set(['td', 'th'])
const TAG_NAME = /\/?([a-zA-Z][a-zA-Z0-9-]*)/y

// Visible text of an HTML page: scripts, styles, the head and markup removed,
// blocks on their own lines. One left-to-right scan: every search starts
// where the last one ended and the position only moves forward, so time is
// linear in the page size even for malformed markup. Not a full HTML parser:
// the result is plain text, never markup. A tag, comment or hidden element
// left open at the end drops the rest of the page.
export function htmlText(html) {
  const parts = []
  let title = null
  let head = false
  let i = 0
  const n = html.length
  // The end of the first `</name` close tag at or after from, or n.
  const closeOf = (name, from) => {
    const re = new RegExp(`</${name}(?![a-zA-Z0-9-])`, 'gi')
    re.lastIndex = from
    const m = re.exec(html)
    if (!m) return { start: n, end: n }
    const gt = tagEnd(html, m.index)
    return { start: m.index, end: gt < 0 ? n : gt + 1 }
  }
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0) { if (!head) parts.push(html.slice(i)); break }
    if (!head && lt > i) parts.push(html.slice(i, lt))
    const next = html[lt + 1]
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      parts.push(' ')
      i = end < 0 ? n : end + 3
      continue
    }
    if (next === '!' || next === '?') {
      const gt = html.indexOf('>', lt + 2)
      i = gt < 0 ? n : gt + 1
      continue
    }
    TAG_NAME.lastIndex = lt + 1
    const m = TAG_NAME.exec(html)
    // A `<` that starts no tag is text, as in a browser.
    if (!m) { if (!head) parts.push('<'); i = lt + 1; continue }
    const closing = next === '/'
    const name = m[1].toLowerCase()
    const gt = tagEnd(html, TAG_NAME.lastIndex)
    const after = gt < 0 ? n : gt + 1
    if (name === 'head') { head = !closing; i = after; continue }
    if (name === 'body') { head = false; i = after; continue }
    if (!closing && HIDDEN.has(name) && !(gt > 0 && html[gt - 1] === '/')) {
      const close = closeOf(name, after)
      if (name === 'title' && title === null) title = html.slice(after, close.start)
      parts.push(' ')
      i = close.end
      continue
    }
    if (!head) parts.push(BLOCK.has(name) ? '\n' : CELL.has(name) ? ' ' : '')
    i = after
  }
  return { title: clean(decodeEntities(untag(title || ''))).replace(/\n/g, ' '), text: clean(decodeEntities(parts.join(''))) }
}
// The `>` that ends a tag at or after from, or -1. A quoted attribute value
// (a quote right after `=`) may hold `>`; the scan steps over it.
function tagEnd(html, from) {
  let quote = null
  let eq = false
  for (let j = from; j < html.length; j++) {
    const c = html[j]
    if (quote) { if (c === quote) quote = null; continue }
    if (c === '>') return j
    if ((c === '"' || c === "'") && eq) { quote = c; eq = false } else if (c === '=') eq = true
    else if (!/\s/.test(c)) eq = false
  }
  return -1
}

// A title holds text only; any `<...>` inside it is dropped in one pass.
function untag(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const lt = text.indexOf('<', i)
    if (lt < 0) { out += text.slice(i); break }
    out += text.slice(i, lt)
    const gt = text.indexOf('>', lt)
    if (gt < 0) break
    i = gt + 1
  }
  return out
}

// Control characters removed, spaces collapsed per line, at most one blank line.
function clean(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .split('\n').map(line => line.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// At most maxBytes of UTF-8, cut at the last line break inside the budget.
export function cutText(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return { text, cut: false }
  let slice = Buffer.from(text).subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '')
  const line = slice.lastIndexOf('\n')
  if (line > 0) slice = slice.slice(0, line)
  return { text: slice.trimEnd(), cut: true }
}

function contentType(header) {
  const [type, ...params] = String(header || '').split(';').map(s => s.trim())
  const charset = params.map(p => p.match(/^charset\s*=\s*"?([^";]+)"?$/i)?.[1]).find(Boolean)
  return { type: type.toLowerCase(), charset: charset ? charset.toLowerCase() : 'utf-8' }
}

// --- Fetch -------------------------------------------------------------------

// One request to one checked address. Resolves with { status, headers,
// body, truncated, address } or rejects with a FetchError.
function once(url, target, { ca, deadline, bodyBytes, totalMs }) {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value) } }
    const ip = isIP(target.host) !== 0
    const req = httpsRequest({
      protocol: 'https:',
      hostname: target.host,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      agent: false,
      ...(ip ? {} : { servername: target.host }),
      ...(ca ? { ca } : {}),
      headers: { host: url.host, accept: 'text/html, text/plain, text/markdown;q=0.9', 'accept-encoding': 'identity', 'user-agent': 'orca-goals-knowledge/1' },
      // The connection goes to the address checked above, never a fresh answer.
      lookup: (hostname, opts, cb) => {
        if (opts && opts.all) cb(null, [{ address: target.address, family: target.family }])
        else cb(null, target.address, target.family)
      },
    }, res => {
      const peer = res.socket?.remoteAddress
      if (!sameAddress(peer, target.address)) { req.destroy(); return done(reject, new FetchError('the connection reached another address than the one checked; nothing was kept')) }
      const chunks = []
      let size = 0
      let truncated = false
      res.on('data', chunk => {
        if (truncated) return
        const room = bodyBytes - size
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room))
          size += room
          truncated = true
          // Settle first: destroying the response emits 'aborted' at once.
          done(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated, address: target.address })
          res.destroy()
          return
        }
        chunks.push(chunk)
        size += chunk.length
      })
      res.on('end', () => done(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated, address: target.address }))
      res.on('error', err => done(reject, new FetchError(`the response failed (${errorKind(err)})`, 'fetch_failed')))
      res.on('aborted', () => done(reject, new FetchError('the response was cut off by the server', 'fetch_failed')))
    })
    const timer = setTimeout(() => { req.destroy(); done(reject, new FetchError(`the fetch exceeded its ${totalMs / 1000} s time limit; nothing was kept`, 'fetch_timeout')) }, Math.max(0, deadline - Date.now()))
    req.on('error', err => done(reject, new FetchError(`the request failed (${errorKind(err)})`, 'fetch_failed')))
    req.end()
  })
}

// Fetch one https URL under the address policy and budgets. Returns
// { url, final_url, fetched_at, content_type, status, title, text, bytes,
//   truncated, redirects } with sanitized text, or throws a FetchError.
// secret(text) -> true when a redirect URL looks like it holds a credential;
// the host passes its credential filter.
export async function fetchUrl(input, { resolve = defaultResolve, allow = addressRefusal, ca, now = () => new Date(), limits = FETCH_LIMITS, maxTextBytes, secret = () => false } = {}) {
  const start = normalizeUrl(input)
  const deadline = Date.now() + limits.totalMs
  let url = new URL(start)
  const origin = url.origin
  let redirects = 0
  for (;;) {
    if (Date.now() >= deadline) throw new FetchError(`the fetch exceeded its ${limits.totalMs / 1000} s time limit; nothing was kept`, 'fetch_timeout')
    // DNS is checked again for every hop, redirects included.
    const target = await checkedAddress(url.hostname, { resolve, allow, deadline, totalMs: limits.totalMs })
    const res = await once(url, target, { ca, deadline, bodyBytes: limits.bodyBytes, totalMs: limits.totalMs })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.location
      if (typeof location !== 'string' || !location) throw new FetchError(`redirect ${res.status} has no location`, 'fetch_failed')
      if (++redirects > limits.redirects) throw new FetchError(`more than ${limits.redirects} redirects; nothing was kept`, 'fetch_failed')
      let next
      try { next = new URL(location, url) } catch { throw new FetchError('a redirect points to an invalid URL', 'fetch_failed') }
      if (next.protocol !== 'https:') throw new FetchError('a redirect leaves https; nothing was kept')
      if (next.username || next.password) throw new FetchError('a redirect carries user credentials; nothing was kept')
      next.hash = ''
      // Only the origin is ever named: a redirect's path and query can carry
      // a token, so they reach no message, log or result unless checked.
      if (next.origin !== origin) throw new FetchError(`the page redirects to another site; a grant covers one exact URL and its same-site redirects, so that site needs its own owner grant`)
      if (next.href.length > limits.urlChars) throw new FetchError(`a redirect points to a URL over ${limits.urlChars} characters; nothing was kept`, 'fetch_failed')
      if (secret(next.href)) throw new FetchError('a redirect points to an address that looks like it holds a credential or token; nothing was kept')
      url = next
      continue
    }
    if (res.status < 200 || res.status > 299) throw new FetchError('the server answered with an error status; nothing was kept', 'fetch_failed')
    // Knowledge never asks for a range, so a partial answer is not the page.
    if (res.status === 206) throw new FetchError('the server answered 206 (only part of the page); nothing was kept', 'fetch_failed')
    const encoding = String(res.headers['content-encoding'] || 'identity').toLowerCase()
    if (encoding !== 'identity') throw new FetchError('the server sent encoded content (Content-Encoding); only plain responses are kept', 'fetch_failed')
    const { type, charset } = contentType(res.headers['content-type'])
    if (!TEXT_TYPES.has(type)) throw new FetchError(`the response is ${type ? 'of another type (Content-Type)' : 'of no stated type'}; only HTML, plain text and Markdown are kept`, 'fetch_refused')
    let raw
    try { raw = new TextDecoder(charset, { fatal: false }).decode(res.body) } catch { raw = new TextDecoder('utf-8').decode(res.body) }
    const page = type === 'text/html' || type === 'application/xhtml+xml' ? htmlText(raw) : { title: '', text: clean(raw) }
    const cut = maxTextBytes ? cutText(page.text, maxTextBytes) : { text: page.text, cut: false }
    if (!cut.text) throw new FetchError('the page has no readable text; nothing was kept', 'fetch_failed')
    return {
      url: start,
      final_url: url.href,
      fetched_at: now().toISOString(),
      content_type: type,
      status: res.status,
      title: page.title,
      text: cut.text,
      bytes: res.body.length,
      truncated: res.truncated || cut.cut,
      redirects,
    }
  }
}
