// Knowledge policy: limits and strict input schemas (docs/design/knowledge.md).
// Pure domain code. It imports nothing outside lib/knowledge, so the module can
// move into its own plugin later with only the host adapter replaced.

export const KNOWLEDGE_SCHEMA = 'orca-goals.knowledge/1'

// Proposed limits from the design. Oversize input is rejected, never truncated.
export const LIMITS = Object.freeze({
  sourceBytes: 1024 * 1024,
  recordBodyChars: 48000,
  botRetainedBytes: 100 * 1024 * 1024,
  responseBytes: 32 * 1024,
  readWindowChars: 12000,
  recordsPerWrite: 25,
  evidencePerRecord: 20,
  passageChars: 4000,
  titleChars: 200,
  aliasesPerRecord: 20,
  linksPerRecord: 20,
  listPage: 50,
  receiptDays: 7,
  retryEntries: 5000,
  retryDays: 30,
  queryChars: 500,
  queryTerms: 32,
  searchPage: 50,
  searchDefault: 10,
  searchCandidates: 500,
  snippetChars: 280,
  grantDays: 30,
  grantsActive: 200,
  captureFailuresShown: 20,
})

// Operations the authority policy knows. Only status returns no corpus content.
export const OPERATIONS = Object.freeze({
  status: { content: false },
  read: { content: true },
  write: { content: true },
})

export const EXPOSURES = ['local_only', 'agent_readable']
export const GRANT_KINDS = ['root', 'chat', 'url', 'email']
export const RECEIPT_KINDS = ['session', 'run']
export const RECORD_KINDS = ['page', 'claim']
export const CLAIM_KINDS = ['fact', 'preference', 'decision', 'commitment', 'belief']
export const ORIGINS = ['source', 'inference']
export const CONTROL_OPERATIONS = ['receipt', 'source_grant', 'source_revoke', 'correct', 'exclude']
// PR-D grants URL and chat sources; file roots and email arrive later.
export const GRANTABLE_KINDS = ['chat', 'url']
export const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const HASH = /^[0-9a-f]{64}$/
export const LINK_ID = /^[A-Za-z0-9_-]{1,64}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
export const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/

export class PolicyError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PolicyError'
    this.code = 'validation_error'
  }
}

function iso(value) {
  return typeof value === 'string' && ISO.test(value) && !Number.isNaN(Date.parse(value))
}

// Check one value against a field rule: { type, required, values, max, pattern, min }.
function field(value, rule, where) {
  if (value === undefined) {
    if (rule.required) throw new PolicyError(`${where} is required`)
    return
  }
  switch (rule.type) {
    case 'string':
      if (typeof value !== 'string' || !value.trim()) throw new PolicyError(`${where} must be a non-empty string`)
      if (rule.line && /[\r\n\x00-\x1f]/.test(value)) throw new PolicyError(`${where} must be one line`)
      if (rule.max && value.length > rule.max) throw new PolicyError(`${where} is longer than ${rule.max} characters`)
      if (rule.pattern && !rule.pattern.test(value)) throw new PolicyError(`${where} has an invalid format`)
      return
    case 'enum':
      if (!rule.values.includes(value)) throw new PolicyError(`${where} must be one of ${rule.values.join(', ')}`)
      return
    case 'integer':
      if (!Number.isInteger(value) || value < (rule.min ?? 1)) throw new PolicyError(`${where} must be an integer of at least ${rule.min ?? 1}`)
      if (rule.maxValue !== undefined && value > rule.maxValue) throw new PolicyError(`${where} must be at most ${rule.maxValue}`)
      return
    case 'iso':
      if (!iso(value)) throw new PolicyError(`${where} must be an ISO date-time in UTC`)
      return
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PolicyError(`${where} must be an object`)
      return
    case 'array':
      if (!Array.isArray(value)) throw new PolicyError(`${where} must be a list`)
      return
    case 'day':
      if (typeof value !== 'string' || !DAY.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new PolicyError(`${where} must be a YYYY-MM-DD date`)
      return
    case 'boolean':
      if (typeof value !== 'boolean') throw new PolicyError(`${where} must be true or false`)
      return
    case 'text':
      // Body text may be long and multi-line; it must not be empty or hold NUL.
      if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new PolicyError(`${where} must be non-empty text`)
      if (rule.max && value.length > rule.max) throw new PolicyError(`${where} is longer than ${rule.max} characters; split it, nothing is truncated`)
      return
    case 'strings':
      if (!Array.isArray(value) || value.length > rule.max || new Set(value).size !== value.length) throw new PolicyError(`${where} must be a list of at most ${rule.max} distinct values`)
      value.forEach((v, i) => field(v, rule.item, `${where}[${i}]`))
      return
    case 'operations':
      if (!Array.isArray(value) || !value.length || value.length > Object.keys(OPERATIONS).length || new Set(value).size !== value.length || value.some(op => !OPERATIONS[op]?.content)) throw new PolicyError(`${where} must list distinct content operations`)
      return
    default:
      throw new PolicyError(`${where} has an unknown rule`)
  }
}

// A plain object with exactly the declared fields. Extra properties are refused.
export function strictObject(value, spec, where = 'input') {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new PolicyError(`${where} must be an object`)
  const extra = Object.keys(value).filter(key => !Object.hasOwn(spec, key))
  if (extra.length) throw new PolicyError(`${where} has unknown properties: ${extra.join(', ')}`)
  for (const [key, rule] of Object.entries(spec)) field(value[key], rule, `${where}.${key}`)
  return value
}

// A source grant change (knowledge_control source_grant, PR-B). agent_readable
// needs a pinned provider; local_only never reaches a model.
export function validateGrantChange(change) {
  strictObject(change, {
    kind: { type: 'enum', values: GRANT_KINDS, required: true },
    resource: { type: 'string', max: 2048, required: true },
    exposure: { type: 'enum', values: EXPOSURES, required: true },
    provider: { type: 'string', pattern: PROVIDER },
    upkeep: { type: 'boolean' },
    expires_at: { type: 'iso', required: true },
  }, 'change')
  if (change.exposure === 'agent_readable' && !change.provider) throw new PolicyError('change.provider is required for agent_readable exposure')
  if (change.exposure === 'local_only' && change.provider) throw new PolicyError('change.provider applies only to agent_readable exposure')
  // Automatic capture by the memory-upkeep job is a separate, explicit part
  // of a chat grant, off unless the owner approves it.
  if (change.upkeep !== undefined && change.kind !== 'chat') throw new PolicyError('change.upkeep applies only to a chat grant')
  return change
}

// An owner-approved receipt binding content access to one bot, one session (or
// one automation run in that session) and one provider. item and event name the
// owner's answer on an Orca item (lib/approval.mjs gate); PR-B issues them.
export function validateReceipt(receipt) {
  strictObject(receipt, {
    kind: { type: 'enum', values: RECEIPT_KINDS, required: true },
    bot_id: { type: 'string', max: 128, required: true },
    session_id: { type: 'string', pattern: SESSION, required: true },
    run_id: { type: 'string', max: 128 },
    provider: { type: 'string', pattern: PROVIDER, required: true },
    operations: { type: 'operations', required: true },
    item: { type: 'integer', required: true },
    event: { type: 'string', max: 128, required: true },
    approved_at: { type: 'iso', required: true },
    expires_at: { type: 'iso', required: true },
  }, 'receipt')
  if (receipt.kind === 'run' && !receipt.run_id) throw new PolicyError('receipt.run_id is required for a run receipt')
  if (receipt.kind === 'session' && receipt.run_id) throw new PolicyError('receipt.run_id applies only to a run receipt')
  if (Date.parse(receipt.expires_at) <= Date.parse(receipt.approved_at)) throw new PolicyError('receipt.expires_at must follow approved_at')
  return receipt
}

// --- PR-B tool inputs (docs/design/knowledge.md, MCP contract) -------------

const title = { type: 'string', max: LIMITS.titleChars, line: true }

// knowledge_ingest: { request_id, source }. An explicit text capture, an
// HTTPS URL under an owner grant, or one memory-upkeep chunk whose chats the
// owner granted (PR-D).
export const INGEST_KINDS = ['text', 'url', 'chat']
const COVERAGE_ID = /^[a-f0-9]{64}$/
export function validateIngest(args) {
  strictObject(args, { request_id: { type: 'string', pattern: REQUEST_ID, required: true }, source: { type: 'object', required: true } }, 'input')
  const kind = args.source?.kind
  if (kind === 'url') strictObject(args.source, { kind: { type: 'enum', values: INGEST_KINDS, required: true }, url: { type: 'string', max: 2048, line: true, required: true } }, 'source')
  else if (kind === 'chat') strictObject(args.source, { kind: { type: 'enum', values: INGEST_KINDS, required: true }, batch: { type: 'string', pattern: COVERAGE_ID, required: true }, chunk: { type: 'string', pattern: COVERAGE_ID, required: true } }, 'source')
  else {
    strictObject(args.source, { kind: { type: 'enum', values: INGEST_KINDS, required: true }, text: { type: 'text', required: true }, title: { ...title, required: true } }, 'source')
    if (Buffer.byteLength(args.source.text) > LIMITS.sourceBytes) throw new PolicyError(`source.text is over ${LIMITS.sourceBytes} bytes; split it, nothing is truncated`)
  }
  return args
}

export function validateEvidence(list, where) {
  if (!Array.isArray(list) || !list.length || list.length > LIMITS.evidencePerRecord) throw new PolicyError(`${where} must list 1 to ${LIMITS.evidencePerRecord} citations`)
  list.forEach((e, i) => {
    strictObject(e, { source_id: { type: 'string', pattern: UUID, required: true }, start_line: { type: 'integer', required: true }, end_line: { type: 'integer', required: true } }, `${where}[${i}]`)
    if (e.end_line < e.start_line) throw new PolicyError(`${where}[${i}].end_line must not precede start_line`)
  })
  return list
}

// One RecordDelta. A new record has no id; an edit names id,
// expected_revision and expected_hash together.
export function validateDelta(d, where = 'record') {
  strictObject(d, {
    id: { type: 'string', pattern: UUID },
    expected_revision: { type: 'integer' },
    expected_hash: { type: 'string', pattern: HASH },
    kind: { type: 'enum', values: RECORD_KINDS, required: true },
    title: { ...title, required: true },
    body: { type: 'text', max: LIMITS.recordBodyChars, required: true },
    evidence: { type: 'array', required: true },
    aliases: { type: 'strings', max: LIMITS.aliasesPerRecord, item: title },
    entity_ids: { type: 'strings', max: LIMITS.linksPerRecord, item: { type: 'string', pattern: LINK_ID } },
    memory_ids: { type: 'strings', max: LIMITS.linksPerRecord, item: { type: 'string', pattern: LINK_ID } },
    claim_kind: { type: 'enum', values: CLAIM_KINDS },
    origin: { type: 'enum', values: ORIGINS },
    event_date: { type: 'day' },
    valid_until: { type: 'day' },
  }, where)
  const edit = ['id', 'expected_revision', 'expected_hash'].filter(k => d[k] !== undefined)
  if (edit.length && edit.length !== 3) throw new PolicyError(`${where}: an edit needs all of id, expected_revision and expected_hash`)
  if (d.kind === 'claim' && (!d.claim_kind || !d.origin)) throw new PolicyError(`${where}: a claim needs claim_kind and origin`)
  if (d.kind === 'page' && (d.claim_kind || d.origin)) throw new PolicyError(`${where}: claim_kind and origin apply only to claims`)
  if (d.event_date && d.valid_until && d.valid_until < d.event_date) throw new PolicyError(`${where}.valid_until must not precede event_date`)
  validateEvidence(d.evidence, `${where}.evidence`)
  return d
}

export function validateWrite(args) {
  strictObject(args, { request_id: { type: 'string', pattern: REQUEST_ID, required: true }, records: { type: 'array', required: true } }, 'input')
  if (!Array.isArray(args.records) || !args.records.length || args.records.length > LIMITS.recordsPerWrite) throw new PolicyError(`input.records must hold 1 to ${LIMITS.recordsPerWrite} records`)
  args.records.forEach((d, i) => validateDelta(d, `records[${i}]`))
  const ids = args.records.map(d => d.id).filter(Boolean)
  if (new Set(ids).size !== ids.length) throw new PolicyError('input.records edits the same record twice')
  return args
}

export function validateRead(args) {
  strictObject(args, {
    id: { type: 'string', pattern: UUID, required: true },
    revision: { type: 'integer' },
    section: { type: 'enum', values: ['record', 'evidence', 'history', 'source'] },
    offset: { type: 'integer', min: 0 },
    limit: { type: 'integer', maxValue: LIMITS.readWindowChars },
    column: { type: 'integer', min: 0 },
  }, 'input')
  if (args.section === 'source' && args.revision !== undefined) throw new PolicyError('a source has no revision; section "source" takes id (the source_id), offset, column and limit')
  if (args.column !== undefined && args.section !== 'source') throw new PolicyError('column is only for section "source": it continues a long line from next_column')
  return args
}

export function validateList(args) {
  strictObject(args ?? {}, {
    kind: { type: 'enum', values: RECORD_KINDS },
    entity_id: { type: 'string', pattern: LINK_ID },
    memory_id: { type: 'string', pattern: LINK_ID },
    offset: { type: 'integer', min: 0 },
    limit: { type: 'integer', maxValue: LIMITS.listPage },
  }, 'input')
  return args ?? {}
}

// knowledge_search (PR-C): a literal query with optional scope and
// lifecycle filters. The cursor is opaque and checked by the search itself.
export const SEARCH_MODES = ['all', 'any', 'phrase', 'exact']
export function validateSearch(args) {
  strictObject(args, {
    query: { type: 'string', max: LIMITS.queryChars, line: true, required: true },
    mode: { type: 'enum', values: SEARCH_MODES },
    kind: { type: 'enum', values: RECORD_KINDS },
    entity_id: { type: 'string', pattern: LINK_ID },
    memory_id: { type: 'string', pattern: LINK_ID },
    include_expired: { type: 'boolean' },
    limit: { type: 'integer', maxValue: LIMITS.searchPage },
    cursor: { type: 'string', max: 512, pattern: /^[A-Za-z0-9_-]+$/ },
  }, 'input')
  return args
}

// knowledge_control. receipt asks the owner to open content access for this
// chat session (or one exact automation run); correct and exclude act on one
// record and bind its current hash.
export function validateControl(args) {
  strictObject(args, {
    item: { type: 'integer', required: true },
    operation: { type: 'enum', values: CONTROL_OPERATIONS, required: true },
    target: { type: 'string', pattern: UUID },
    expected_hash: { type: 'string', pattern: HASH },
    change: { type: 'object' },
  }, 'input')
  if (args.operation === 'source_grant') {
    if (args.target !== undefined || args.expected_hash !== undefined) throw new PolicyError('a source grant takes no target or expected_hash')
    validateGrantChange(args.change)
    if (!GRANTABLE_KINDS.includes(args.change.kind)) throw new PolicyError(`${args.change.kind} grants arrive in a later version; this one grants ${GRANTABLE_KINDS.join(' and ')} sources`)
    return args
  }
  if (args.operation === 'source_revoke') {
    // The grant ID, or the exact kind and resource (for a grant that status
    // does not list).
    if (args.expected_hash !== undefined) throw new PolicyError('source_revoke takes no expected_hash')
    if (Boolean(args.target) === (args.change !== undefined)) throw new PolicyError('source_revoke needs target (the grant id) or change {kind, resource}, not both')
    if (args.change !== undefined) strictObject(args.change, { kind: { type: 'enum', values: GRANTABLE_KINDS, required: true }, resource: { type: 'string', max: 2048, required: true } }, 'change')
    return args
  }
  if (args.operation === 'receipt') {
    if (args.target !== undefined || args.expected_hash !== undefined) throw new PolicyError('a receipt takes no target or expected_hash')
    strictObject(args.change, {
      kind: { type: 'enum', values: RECEIPT_KINDS, required: true },
      run_id: { type: 'string', max: 128, line: true },
      operations: { type: 'operations', required: true },
      expires_at: { type: 'iso', required: true },
    }, 'change')
    if (args.change.kind === 'run' && !args.change.run_id) throw new PolicyError('change.run_id is required for a run receipt')
    if (args.change.kind === 'session' && args.change.run_id) throw new PolicyError('change.run_id applies only to a run receipt')
    return args
  }
  if (!args.target || !args.expected_hash) throw new PolicyError(`${args.operation} needs target and expected_hash`)
  if (args.operation === 'exclude' && args.change !== undefined) throw new PolicyError('exclude takes no change')
  if (args.operation === 'correct') {
    if (!args.change) throw new PolicyError('correct needs a complete record in change')
    validateDelta(args.change, 'change')
    if (args.change.id !== undefined) throw new PolicyError('change must not carry id or expected values; target and expected_hash bind the record')
  }
  return args
}
