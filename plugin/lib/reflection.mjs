// Stable portrait projections with a durable write intent. Existing files
// become upgrade baselines; later owner additions and deletions win.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createAtomicExclusiveInHome, readText, writeInHome } from './files.mjs'
import { readState, updateState } from './state.mjs'

export const REFLECTION_FRAMING = [
  'Shared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.',
  'The nightly Dream refreshes this file. Every claim has a date and a source.',
]
// Accept the fixed historical starter sentence without storing a person's
// name in the program or exempting any surrounding claims.
export const normalizeUserFraming = text => text.replace(/^Shared core: `~\/\.orca-goals\/USER-CORE\.md`\. Only [\p{L}\p{N}_ -]{1,80} edits it\. This file never contradicts it\.$/gmu, REFLECTION_FRAMING[0])
export const reflectionHash = text => createHash('sha256').update(text ?? '').digest('hex')
export const reflectionPath = target => target === 'user' ? 'USER.md' : 'dreams/alignment/latest.md'
const claimLine = line => line.trim() && !line.trim().startsWith('#') && !line.trim().startsWith('<!--') && !REFLECTION_FRAMING.includes(line.trim()) && !/^[-*] (?:None|None yet)\.?$/i.test(line.trim())
const digest = (home, path) => reflectionHash(readText(join(home, path), null))

// Local file edits are preserved for file safety, not authenticated as owner
// speech: the bot also has shell access. This never grants action authority.
// Validation exemptions come from disk, not a model-supplied ownership flag.
export function ownerReflectionLines(home, target, env = process.env) {
  const slot = readState(home, env).reflectionFiles?.[target]
  const current = readText(join(home, reflectionPath(target)), '')
  const previous = new Set((slot?.body || '').split('\n'))
  const added = !slot?.hash || reflectionHash(current) !== slot.hash ? current.split('\n').filter(line => !previous.has(line)) : []
  return [...new Set([...(slot?.corrections || []), ...added])]
}

export function writeReflection(home, target, body, env = process.env, revision = null) {
  if (revision !== null && readState(home, env).reflection?.[target]?.rev !== revision) return { superseded: true, written: null }
  const path = reflectionPath(target)
  let slot = readState(home, env).reflectionFiles?.[target]
  if (slot?.intent) {
    const current = digest(home, path)
    const intent = slot.intent
    const sourceCurrent = intent.revision === null || readState(home, env).reflection?.[target]?.rev === intent.revision
    if (current === intent.before && sourceCurrent) {
      if (target === 'user') {
        const previous = readText(join(home, path), null)
        if (previous !== null) createAtomicExclusiveInHome(home, `mind/reflection/archive/user-documents/${current}.md`, previous, env)
      }
      writeInHome(home, path, intent.body, env)
    }
    updateState(home, s => {
      const r = s.reflectionFiles?.[target]
      if (r?.intent?.after !== intent.after) return s
      return { ...s, reflectionFiles: { ...s.reflectionFiles, [target]: { ...r, ...(digest(home, path) === intent.after ? { hash: intent.after, body: intent.body } : {}), intent: null } } }
    }, env)
    slot = readState(home, env).reflectionFiles?.[target]
  }
  const beforeText = readText(join(home, path), null)
  const before = reflectionHash(beforeText)
  // Upgrade installs have no generated hash. Adopt their current file first;
  // only later differences from a recorded publication are owner corrections.
  let corrections = slot?.corrections || []
  let exclusions = slot?.exclusions || []
  if (slot?.hash && before !== slot.hash) {
    const previous = new Set((slot.body || '').split('\n'))
    const current = new Set((beforeText || '').split('\n'))
    corrections = [...new Set([...corrections.filter(line => current.has(line)), ...[...current].filter(line => line.trim() && !previous.has(line))])]
    exclusions = [...new Set([...exclusions, ...[...previous].filter(line => claimLine(line) && !current.has(line))])]
  }
  // Owner-added lines win, including uncited corrections. Owner-deleted lines
  // cannot be restored by the next complete Markdown or structured payload.
  if (target === 'user') corrections = [...new Set(corrections.map(normalizeUserFraming))]
  const generated = body.split('\n').filter(line => !exclusions.includes(line))
  const missing = corrections.filter(line => !generated.includes(line))
  body = generated.join('\n').replace(/\n*$/, '\n') + (missing.length ? '\n' + missing.join('\n') + '\n' : '')
  const withoutCopyHeader = text => (text || '').replace(/^<!-- orca-goals: copy of [^\n]+ -->\n/, '')
  if (target === 'dream' && beforeText !== null && withoutCopyHeader(beforeText) === withoutCopyHeader(body)) body = beforeText
  const after = reflectionHash(body)
  if (before === after) {
    updateState(home, s => {
      if (revision !== null && s.reflection?.[target]?.rev !== revision || (s.reflectionFiles?.[target]?.hash ?? null) !== (slot?.hash ?? null) || digest(home, path) !== before) throw new Error('reflection baseline changed; retry')
      return { ...s, reflectionFiles: { ...s.reflectionFiles, [target]: { hash: after, body, corrections, exclusions, intent: null } } }
    }, env)
    return { unchanged: true, written: path }
  }
  // Preserve the complete prior portrait, including every original citation,
  // before any replacement or budget-driven shrink can remove a line.
  if (target === 'user' && beforeText !== null) createAtomicExclusiveInHome(home, `mind/reflection/archive/user-documents/${before}.md`, beforeText, env)
  let admitted = false
  updateState(home, s => {
    admitted = false
    if (revision !== null && s.reflection?.[target]?.rev !== revision) return s
    const r = s.reflectionFiles?.[target]
    if ((r?.hash ?? null) !== (slot?.hash ?? null)) throw new Error('reflection baseline changed; retry')
    if (r?.intent && r.intent.after !== after) throw new Error('reflection projection in progress; retry')
    if (digest(home, path) !== before) throw new Error('owner file changed during reflection; retry without overwriting it')
    admitted = true
    return { ...s, reflectionFiles: { ...s.reflectionFiles, [target]: { ...r, hash: r?.hash ?? before, body: r?.body ?? beforeText ?? '', corrections, exclusions, intent: { before, after, body, revision } } } }
  }, env)
  if (!admitted) return { superseded: true, written: null }
  if (digest(home, path) !== before) throw new Error('owner file changed before reflection publication; retry')
  writeInHome(home, path, body, env)
  updateState(home, s => s.reflectionFiles?.[target]?.intent?.after !== after ? s : ({ ...s, reflectionFiles: { ...s.reflectionFiles, [target]: { hash: after, body, corrections, exclusions, intent: null } } }), env)
  return { written: path }
}
