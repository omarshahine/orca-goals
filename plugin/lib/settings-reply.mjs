import { parseBotList } from './bot-names.mjs'

// The worker's settings.get reply: { settings: {...} }. Returns
// { ok: true, value } or { ok: false, reason }; an invalid reply is a failed
// read, never empty settings.
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v)

export function validSettings(raw) {
  if (!plain(raw) || !plain(raw.settings)) return { ok: false, reason: 'settings.get returned no settings object' }
  return { ok: true, value: raw.settings }
}


export function settingBotList(value) {
  if (typeof value !== 'string') {
    const type = value === null ? 'null' : Array.isArray(value) ? 'a list' : `a ${typeof value}`
    throw new Error(`bad bot list: ${type}, not text`)
  }
  return parseBotList(value)
}
