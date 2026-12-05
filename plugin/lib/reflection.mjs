// Stable portrait projections with a durable write intent. Detected owner
// changes stay intact; a hash-named candidate is available for manual review.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createAtomicExclusiveInHome, readText, writeInHome } from './files.mjs'
import { readState, updateState } from './state.mjs'

export const REFLECTION_FRAMING = [
  'Shared core: `~/.orca-goals/USER-CORE.md`. Only the owner edits it. This file never contradicts it.',
  'The nightly Dream refreshes this file. Every claim has a date and a source.',
]
export const reflectionHash = text => createHash('sha256').update(text ?? '').digest('hex')
export const reflectionPath = target => target === 'user' ? 'USER.md' : 'dreams/alignment/latest.md'
const digest = (home, path) => reflectionHash(readText(join(home, path), null))

export function writeReflection(home, target, body, env = process.env, revision = null) {
  const path = reflectionPath(target)
  const after = reflectionHash(body)
  let slot = readState(home, env).reflectionFiles?.[target]
  if (slot?.intent) {
    const current = digest(home, path)
    const intent = slot.intent
    const sourceCurrent = intent.revision === null || readState(home, env).reflection?.[target]?.rev === intent.revision
    if (current === intent.before && sourceCurrent) writeInHome(home, path, intent.body, env)
    updateState(home, s => {
      const r = s.reflectionFiles?.[target]
      if (r?.intent?.after !== intent.after) return s
      return { ...s, reflectionFiles: { ...s.reflectionFiles, [target]: { ...r, ...(digest(home, path) === intent.after ? { hash: intent.after } : {}), intent: null } } }
    }, env)
    slot = readState(home, env).reflectionFiles?.[target]
  }
  const beforeText = readText(join(home, path), null)
  const before = reflectionHash(beforeText)
  // A manual copy of the previously offered candidate is a visible file edit,
  // not a model-supplied yes. Merely echoing the current owner file cannot adopt it.
  const acceptedCopy = slot?.conflict?.after === before && slot.conflict.before !== before
  const legacyLines = (beforeText || '').split('\n').map(x => x.trim()).filter(x => x && !REFLECTION_FRAMING.includes(x) && !x.startsWith('#') && !x.startsWith('<!--') && !/^[-*] (?:None|None yet)\.?$/i.test(x))
  const legacySafe = beforeText === null || legacyLines.every(line => body.includes(line))
  const dirty = slot?.hash ? before !== slot.hash && !acceptedCopy : !legacySafe
  if (dirty) {
    const proposed = `mind/reflection/conflicts/${target}-${after}.md`
    createAtomicExclusiveInHome(home, proposed, body, env)
    updateState(home, s => ({ ...s, reflectionFiles: { ...s.reflectionFiles, [target]: { ...s.reflectionFiles?.[target], conflict: { before, after, proposed } } } }), env)
    return { conflict: true, preserved: path, proposed, next: 'Keep the owner file. Ask them to review the candidate; only an owner-requested manual copy accepts it. Do not copy it during a background run.' }
  }
  if (before === after) return { unchanged: true, written: path }
  let admitted = false
  updateState(home, s => {
    admitted = false
    if (revision !== null && s.reflection?.[target]?.rev !== revision) return s
    const r = s.reflectionFiles?.[target]
    if (r?.intent && r.intent.after !== after) throw new Error('reflection projection in progress; retry')
    if (digest(home, path) !== before) throw new Error('owner file changed during reflection; retry without overwriting it')
    admitted = true
    return { ...s, reflectionFiles: { ...s.reflectionFiles, [target]: { ...r, intent: { before, after, body, revision } } } }
  }, env)
  if (!admitted) return { superseded: true, written: null }
  if (digest(home, path) !== before) throw new Error('owner file changed before reflection publication; retry')
  writeInHome(home, path, body, env)
  updateState(home, s => s.reflectionFiles?.[target]?.intent?.after !== after ? s : ({ ...s, reflectionFiles: { ...s.reflectionFiles, [target]: { hash: after, intent: null } } }), env)
  return { written: path }
}
