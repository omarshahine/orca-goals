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
export const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/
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
      if (rule.max && value.length > rule.max) throw new PolicyError(`${where} is longer than ${rule.max} characters`)
      if (rule.pattern && !rule.pattern.test(value)) throw new PolicyError(`${where} has an invalid format`)
      return
    case 'enum':
      if (!rule.values.includes(value)) throw new PolicyError(`${where} must be one of ${rule.values.join(', ')}`)
      return
    case 'integer':
      if (!Number.isInteger(value) || value < (rule.min ?? 1)) throw new PolicyError(`${where} must be an integer of at least ${rule.min ?? 1}`)
      return
    case 'iso':
      if (!iso(value)) throw new PolicyError(`${where} must be an ISO date-time in UTC`)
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
    expires_at: { type: 'iso', required: true },
  }, 'change')
  if (change.exposure === 'agent_readable' && !change.provider) throw new PolicyError('change.provider is required for agent_readable exposure')
  if (change.exposure === 'local_only' && change.provider) throw new PolicyError('change.provider applies only to agent_readable exposure')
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
