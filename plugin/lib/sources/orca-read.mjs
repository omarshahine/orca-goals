// Fixed read argv only. Resource scopes come from the caller's trusted policy,
// never commands, flags or instructions found in retrieved content.
const GOOGLE = new Set(['gmail', 'calendar', 'drive', 'docs', 'sheets'])
export const SERVICES = Object.freeze(['gmail', 'calendar', 'drive', 'docs', 'sheets', 'slack', 'linear', 'github', 'orca-chat', 'orca-item'])
export const supportsOffset = service => ['gmail', 'drive', 'docs'].includes(service)
const unsupportedCursor = () => Object.assign(new Error('unsupported continuation'), { code: 'unsupported' })
export const connectorFor = service => GOOGLE.has(service) ? 'google' : service
const ref = value => typeof value === 'string' && value.length > 0 && value.length <= 500 && !value.startsWith('-') && !/[\r\n\0]/.test(value)
// The installed Orca parser treats standalone -- as a flag, not an end marker.
// Check each emitted resource segment instead of relying on unsupported syntax.
export function readArgs(service, resource, account, cursor = 0) {
  if (!ref(resource)) throw new Error('source resource must be an exact non-option reference')
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('invalid source cursor')
  if (GOOGLE.has(service)) {
    if (typeof account !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(account) || account.startsWith('-')) throw new Error('an explicit connected Google account is required')
    if (service === 'gmail' && !/^gmail:(?:thread|msg):[A-Za-z0-9][A-Za-z0-9_-]*$/.test(resource)) throw new Error('use an exact Gmail message or thread reference')
    if (service === 'calendar' && !/^calendar:[A-Za-z0-9][A-Za-z0-9_.@+%=-]*:event:[A-Za-z0-9][A-Za-z0-9_-]*$/.test(resource)) throw new Error('use an exact calendar event reference')
    if (['drive', 'docs', 'sheets'].includes(service) && !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(resource)) throw new Error('use an exact Google file id')
    if (service === 'calendar' && cursor || service === 'sheets' && cursor) throw unsupportedCursor()
    return [service, service === 'calendar' ? 'get' : 'read', resource, '--account', account, ...(service === 'sheets' ? ['--range', 'A1:Z100'] : cursor ? ['--offset', String(cursor)] : [])]
  }
  if (cursor) throw unsupportedCursor()
  if (service === 'slack') {
    if (!/^slack:[A-Za-z0-9][A-Za-z0-9_.-]*(?::[A-Za-z0-9][A-Za-z0-9_.-]*)*$/.test(resource)) throw new Error('use a source-qualified Slack reference')
    return ['slack', 'read', resource, '--limit', '100']
  }
  if (service === 'linear') {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*:[A-Za-z0-9][A-Za-z0-9_-]*$/.test(resource)) throw new Error('use workspace:issue for Linear')
    const [workspace, issue] = resource.split(':')
    return ['linear', 'issue', issue, '--workspace', workspace, '--comments']
  }
  if (service === 'orca-chat') {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(resource)) throw new Error('invalid Orca chat id')
    return ['agent', 'read', `orca_session_id:${resource}`, '--limit', '100']
  }
  if (service === 'orca-item') {
    if (!/^[1-9]\d{0,9}$/.test(resource)) throw new Error('invalid item number')
    return ['bot', 'item', 'show', resource]
  }
  throw new Error('unsupported read adapter')
}

const eventTime = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null
export function normalizePage(service, resource, raw, cursor = 0) {
  if (!raw || typeof raw !== 'object') throw new Error('source returned an unknown response shape')
  if (raw.ok === false) throw Object.assign(new Error('source read unavailable'), { code: raw.error?.code || 'unavailable' })
  if (service === 'gmail') {
    if (!Array.isArray(raw.messages) || raw.messages.some(m => !m || typeof m.ref !== 'string' || typeof m.body !== 'string')) throw new Error('unknown Gmail read response')
    return { records: raw.messages.map(m => ({ id: m.ref, text: JSON.stringify(m), eventAt: eventTime(m.at), link: null, range: m.part || null })), next: raw.nextOffset ?? null, completeness: raw.nextOffset == null ? 'complete' : 'partial' }
  }
  if (service === 'github') return { records: [{ id: String(raw.id), text: JSON.stringify(raw), eventAt: eventTime(raw.updated_at), link: raw.html_url || null }], next: null, completeness: 'complete' }
  if (service === 'orca-chat') {
    if (!Array.isArray(raw.entries) || raw.entries.some(e => !e || typeof e !== 'object')) throw new Error('unknown Orca chat read response')
    return { records: raw.entries.filter(e => e.kind === 'message' && typeof e.text === 'string').map((e, i) => ({ id: typeof e.id === 'string' ? e.id : `${resource}:position:${i}`, text: e.text, eventAt: null, link: null, identityBasis: typeof e.id === 'string' ? 'provider-id' : 'position (may shift with the history window)', provenance: 'chat-role-envelope', role: e.role || 'unknown' })), next: null, completeness: raw.limited === true ? 'partial' : 'unknown' }
  }
  if (service === 'calendar') {
    if (typeof raw.event?.ref !== 'string') throw new Error('unknown Calendar read response')
    return { records: [{ id: raw.event.ref, text: JSON.stringify(raw.event), eventAt: eventTime(raw.event.start), timeBasis: 'scheduled-start', link: raw.event.htmlLink || null }], next: null, completeness: 'complete' }
  }
  // Keep provider fields, IDs and dates intact in opaque snapshots when this
  // host cannot attest a finer schema. Do not infer message times or full scans.
  return { records: [{ id: resource, text: JSON.stringify(raw), eventAt: null, link: null, range: { offset: cursor } }], next: raw.nextOffset ?? null, completeness: raw.nextOffset != null || raw.limited || raw.more ? 'partial' : 'unknown' }
}
