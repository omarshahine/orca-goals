import { join } from 'node:path'
import { gate, defaultOrca } from '../approval.mjs'
import { IDEA_CITATION_HELP, writeIdeas } from '../ideas.mjs'
import { feedPage } from '../feed.mjs'
import { readState, updateState } from '../state.mjs'
import { readText } from '../files.mjs'
import { reconcileIdeas } from '../enroll.mjs'
import { deliveryPolicy, validatePolicy } from '../delivery-policy.mjs'
export function ideaTools({ home, bot, env = process.env, clock = () => new Date(), orca = null }) {
  const cli = () => orca || (orca = defaultOrca(env))
  return [
    { name: 'idea_write', description: 'Queue up to three source-cited ideas for discussion, each proposing new work for an active goal. Leave items waiting on the owner, failing checks and open reviews to Orca Look around. Repeats and resolved identities stay quiet. Yes opens a discussion only, never permission to act. Ordinary shared delivery limits apply.', inputSchema: { type: 'object', properties: { ideas: { type: 'array', maxItems: 3, items: { type: 'object', properties: { title: { type: 'string' }, why_now: { type: 'string' }, expected_value: { type: 'string' }, evidence: { type: 'array', minItems: 1, maxItems: 5, description: `1 to 5 evidence lines. Each needs a bracketed source citation: ${IDEA_CITATION_HELP}.`, items: { type: 'string', maxLength: 500 } }, goal: { type: 'string' } }, required: ['title', 'why_now', 'expected_value', 'evidence', 'goal'] } } }, required: ['ideas'] }, handler: args => writeIdeas(home, args, env, clock()) },
    { name: 'feed_read', description: 'Read bounded chronological Ideas, research, reflection, outcome and delivery cards. Clicks and feedback do not accept suggestions. Decisions use the owner buttons on their posted item.', inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['all', 'idea', 'research', 'reflection', 'outcome', 'delivery'] }, offset: { type: 'integer' } } }, handler: args => feedPage(home, args, env, clock()) },
    { name: 'ideas_control', description: 'Ask the owner with bound item buttons to enable/disable daily Ideas or change the per-bot ordinary delivery allowance and waking hours. Existing installs keep one/day; fresh enrollments start at two/day. No cross-host quota or idle detection.', inputSchema: { type: 'object', properties: { item: { type: 'integer' }, enabled: { type: 'boolean' }, limit: { type: 'integer' }, start: { type: 'string' }, end: { type: 'string' }, timezone: { type: 'string' }, unansweredDays: { type: 'integer', minimum: 1, maximum: 365, description: 'Days before an unanswered suggestion card closes (default 7).' } }, required: ['item'] }, handler: async ({ item, enabled, ...changes }) => {
      if (!readText(join(home, 'mind/VERSION'), null)) throw new Error('bot is not enrolled')
      if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
      if (!Object.keys(changes).every(k => ['limit', 'start', 'end', 'timezone', 'unansweredDays'].includes(k))) throw new Error('invalid delivery preference')
      const policy = validatePolicy({ ...deliveryPolicy(readState(home, env)), ...changes })
      if (enabled === undefined && !Object.keys(changes).length) return { enabled: readState(home, env).ideasUpkeep?.enabled !== false, policy, no_change: true }
      const storedTimezone = changes.timezone ?? readState(home, env).deliveryPolicy?.timezone
      const { unansweredDays, ...existingPolicy } = policy
      // An in-flight approval for the default policy still binds to its original parameters.
      const boundPolicy = { ...existingPolicy, timezone: storedTimezone || 'host', ...(unansweredDays === 7 ? {} : { unansweredDays }) }
      const reschedule = Object.keys(changes).some(key => key !== 'unansweredDays')
      const pendingTrigger = `FREQ=HOURLY;BYMINUTE=${Number(policy.start.slice(3))}`
      const approval = await gate({ home, env, clock, orca: cli(), item, verb: 'ideas', target: 'ideas-and-delivery', params: { enabled: enabled ?? null, policy: boundPolicy, reschedule }, describe: `Daily Ideas ${enabled === undefined ? 'unchanged' : enabled ? 'on' : 'off'}; ordinary messages ${policy.limit}/day during ${policy.start}-${policy.end} (${storedTimezone || 'current host timezone'}), per bot on this host. Unanswered suggestions close after ${policy.unansweredDays} days.${policy.limit === 0 ? ' Limit 0 stops proactive Ideas, lead, proposal, and repair cards. Owner action approvals and tools on request remain available.' : ''}${reschedule ? ' Delivery checks hourly at the window start minute; quiet prechecks do not use a model.' : ' Existing delivery schedule stays unchanged.'} Acceptance never grants actions.`, commit: (s, evidence) => ({ ...s, deliveryPolicy: { ...policy, trigger: s.deliveryPolicy?.trigger, timezone: storedTimezone, pendingTrigger: reschedule ? pendingTrigger : s.deliveryPolicy?.pendingTrigger || null, approval: evidence }, ...(enabled === undefined ? {} : { ideasUpkeep: { ...s.ideasUpkeep, enabled, ownerEnabled: enabled, automationSeen: false, reason: null, approval: evidence } }) }) })
      if (!approval.approved) return { needs_approval: true, ...approval }
      try { await reconcileIdeas({ bot, orca: cli(), settings: readState(home, env).upkeepSettings, env }); updateState(home, s => ({ ...s, ideasUpkeepError: null }), env) }
      catch (error) { updateState(home, s => ({ ...s, ideasUpkeepError: error.message }), env); return { enabled: readState(home, env).ideasUpkeep?.enabled !== false, policy, warning: error.message } }
      return { enabled: readState(home, env).ideasUpkeep?.enabled !== false, policy }
    } },
  ]
}
