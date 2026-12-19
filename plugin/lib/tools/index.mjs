// Every tool the orca-goals MCP server offers a bot (KTD5). One session object
// per server process (one bot chat or run): goal_create needs a goal_search in
// the same session. Whether the session is a chat with the owner, and whether they
// approved an action, comes from the launch and their own messages
// (lib/approval.mjs), never from the caller.
import { runContextTools } from './run-context.mjs'
import { sourceSignalTools } from './source-signals.mjs'
import { ideaTools } from './ideas.mjs'
import { researchTools } from './research.mjs'
import { relationshipTools } from './relationships.mjs'
import { memoryTools } from './memory.mjs'
import { actionTools } from './actions.mjs'
import { reflectionTools } from './reflection.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { coverageTools } from './coverage.mjs'
import { dreamTools } from './dream.mjs'
import { goalTools } from './goals.mjs'
import { proposalTools } from './proposals.mjs'
import { studyTools } from './study.mjs'
import { setupTools } from './setup.mjs'
import { ownerAwayTools } from './owner-away.mjs'
import { inboxTools } from './inbox.mjs'
import { knowledgeTools } from './knowledge.mjs'

export function allTools(opts) {
  const session = opts.session || {}
  session.coverageOwner ||= randomUUID()
  session.failedTools ||= new Set()
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
  const targetKey = (tool, args) => `${tool.name}:validation:${JSON.stringify(canonical(Object.fromEntries(['slug', 'id', 'job', 'goal', 'bank', 'scope', 'operation'].filter(key => args?.[key] !== undefined).map(key => [key, args[key]]))))}`
  const inputKey = (tool, args, allowValidation = true) => {
    const missing = allowValidation && (tool.inputSchema.required || []).some(key => args?.[key] == null || typeof args[key] === 'string' && !args[key].trim())
    return `${tool.name}:${missing ? 'validation' : createHash('sha256').update(JSON.stringify(canonical(args ?? {}))).digest('hex')}`
  }
  const o = { ...opts, session }
  return [...runContextTools(o), ...sourceSignalTools(o), ...ideaTools(o), ...researchTools(o), ...relationshipTools(o), ...memoryTools(o), ...dreamTools(o), ...goalTools(o), ...studyTools(o), ...proposalTools(o), ...inboxTools(o), ...ownerAwayTools(o), ...setupTools(o), ...coverageTools(o), ...actionTools(o), ...reflectionTools(o), ...knowledgeTools(o)].map(tool => ({
    ...tool,
    handler(args) {
      const failed = err => {
        session.toolRetries = (session.toolRetries || 0) + 1
        if (tool.name !== 'run_report') session.failedTools.add(err.code === 'validation_error' ? targetKey(tool, args) : inputKey(tool, args, !err.code))
        session.toolErrors = session.failedTools.size
        throw err
      }
      const succeeded = result => {
        if (tool.name === 'run_report') session.failedTools.clear()
        else { session.failedTools.delete(inputKey(tool, args, false)); session.failedTools.delete(targetKey(tool, args)) }
        session.toolErrors = session.failedTools.size
        return result
      }
      try {
        const result = tool.handler(args)
        return result && typeof result.then === 'function' ? result.then(succeeded, failed) : succeeded(result)
      } catch (err) { return failed(err) }
    },
  }))
}
