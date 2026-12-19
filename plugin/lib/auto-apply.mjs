// Saving a setting is enough: the worker reconciles a bot whenever the
// settings it last applied to that bot differ from the saved ones. This file
// holds the comparison and the plain-words result; worker.mjs runs it.
import { flagFromSetting, knowledgeFlagState } from './knowledge/host.mjs'
import { LAUNCH_SETTING_KEYS } from './jobs.mjs'

// Every saved setting reconcile applies, except the bot lists themselves:
// Bots selects the managed bots. Knowledge and Dream forget lists apply per bot.
export const APPLIED_KEYS = [...LAUNCH_SETTING_KEYS, 'dreamTime', 'studyTime', 'skillReviewDay', 'skillReviewTime', 'skillReviewDaily']

// What one bot should have applied. Knowledge is this bot's own on/off
// choice, so adding another bot to Knowledge bots does not touch this one.
// An absent Knowledge bots value is null: reconcile keeps the recorded flag.
// The runtime stamp makes a plugin upgrade apply itself too. The bot's name
// is part of it because installed prechecks and tools carry the name, so a
// renamed bot (Bots set to @enrolled) is reconciled with its new one.
export function settingsFingerprint(bot, settings, { runtime = null, env = process.env } = {}) {
  const values = Object.fromEntries(APPLIED_KEYS.map(key => [key, settings[key] ?? null]))
  return JSON.stringify({ bot, ...values, knowledge: flagFromSetting(bot, settings.knowledgeBots, env) ?? null, dreamForgetCommands: flagFromSetting(bot, settings.dreamForgetBots, env) === true, runtime })
}

// The recorded Knowledge flag for the panel: on, off, missing or unknown.
export function knowledgeState(home) {
  return knowledgeFlagState(home)
}

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`

// What an applied plan changed for one bot, in plain words.
export function describeApply(bot, steps, { wasEnrolled }) {
  const done = steps.filter(step => step.applied)
  const kinds = kind => done.filter(step => step.kind === kind).length
  const parts = []
  if (!wasEnrolled) parts.push('enrolled')
  const knowledge = done.find(step => step.kind === 'record-knowledge')
  if (knowledge) parts.push(knowledge.enabled ? 'Knowledge turned on' : 'Knowledge turned off')
  const forget = done.find(step => step.kind === 'record-dream-forget')
  if (forget) parts.push(forget.enabled ? 'Dream forget commands enabled' : 'Dream set to memory review notes')
  const added = kinds('create-automation') + kinds('create-wake')
  const updated = kinds('edit-automation') + kinds('toggle-wake')
  if (added) parts.push(`${count(added, 'job', 'jobs')} added`)
  if (updated) parts.push(`${count(updated, 'job', 'jobs')} updated`)
  if (kinds('remove-automation')) parts.push(`${count(kinds('remove-automation'), 'job', 'jobs')} removed`)
  if (wasEnrolled && kinds('runtime')) parts.push('runtime updated')
  if (wasEnrolled && kinds('add-mcp')) parts.push('tools registered again')
  const notes = steps.filter(step => step.note).map(step => step.note)
  return `${bot}: ${parts.length ? parts.join(', ') : 'already up to date'}.${notes.length ? ` ${notes.join(' ')}` : ''}`
}
