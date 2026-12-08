// The worker's settings.get reply: { settings: {...} }. Returns
// { ok: true, value } or { ok: false, reason }; an invalid reply is a failed
// read, never empty settings.
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v)

export function validSettings(raw) {
  if (!plain(raw) || !plain(raw.settings)) return { ok: false, reason: 'settings.get returned no settings object' }
  return { ok: true, value: raw.settings }
}
