// Thin registration adapter: joins the Knowledge module (lib/knowledge) to
// allTools. Returns no tools for a bot whose Knowledge flag is off.
import { knowledgeTools as moduleTools } from '../knowledge/index.mjs'
import { orcaGoalsHost } from '../knowledge/host.mjs'

export function knowledgeTools(opts) {
  return moduleTools(opts.knowledgeHost || orcaGoalsHost(opts))
}
