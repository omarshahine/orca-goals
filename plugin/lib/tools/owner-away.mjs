import { defaultOrca, finishGoalReview, goalReview, requireChat } from '../approval.mjs'
import { findJob } from '../jobs.mjs'
import { botIdIn, jobName } from '../paths.mjs'
import { ownerAwayCapabilities, ownerDigestEnabled, runOwnerDigest } from '../owner-away.mjs'
import { isLiveRun } from '../run-status.mjs'
import { readState } from '../state.mjs'

export function ownerAwayTools({ home, env = process.env, clock = () => new Date(), orca = null }) {
  const cli = () => orca || (orca = defaultOrca(env, { local: true }))
  return [{
    name: 'owner_away_deliver',
    description: 'Check the optional phone digest after reporting an Inbox delivery run. Only a verified scheduled run can send. Takes no content or destination.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      const botId = botIdIn(home)
      const sessionId = env.ORCA_AGENT_SESSION_ID
      const opts = { home, env, botId, now: clock() }
      if (!sessionId) return { checked: false }
      const checked = await runOwnerDigest({
        ...opts, orca: cli(), clock,
        verify: async () => {
          const [job, duplicate] = findJob(await cli().listAutomations(), botId, jobName('inbox-delivery'))
          if (!job?.id || duplicate) throw new Error('Inbox delivery automation is unavailable')
          const runs = await cli().automationRuns(job.id)
          if (!Array.isArray(runs)) throw new Error('Inbox delivery history is unavailable')
          return runs.some(run => run.automationId === job.id && run.chatSessionId === sessionId &&
            run.trigger === 'scheduled' && isLiveRun(run))
        },
      })
      return { checked: Boolean(checked) }
    },
  }, {
    name: 'owner_away_status',
    description: 'Check the optional phone digest and private goal overview capabilities for this bot.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => ({
      capabilities: await ownerAwayCapabilities(cli()),
      digest_enabled: ownerDigestEnabled(readState(home, env), botIdIn(home)),
      overview_enabled: false,
    }),
  }, {
    name: 'owner_away_setup',
    description: 'At the owner’s request, set up or turn off an optional phone feature using a dedicated owner approval card. Post the returned item ask command and retry with identical arguments after the owner presses Approve. Only the bound owner button authorizes a change.',
    inputSchema: { type: 'object', properties: { feature: { type: 'string', enum: ['digest', 'overview'] }, enabled: { type: 'boolean' } }, required: ['feature', 'enabled'] },
    handler: async ({ feature, enabled }) => {
      if (!['digest', 'overview'].includes(feature) || typeof enabled !== 'boolean') throw new Error('choose a phone feature and specify whether to enable it')
      if (feature === 'overview' || enabled && !(await ownerAwayCapabilities(cli())).digest) return { status: 'unavailable', feature }
      const { sessionId } = await requireChat(home, env, { orca: cli() })
      const botId = botIdIn(home)
      if (!botId) throw new Error('bot identity unavailable')
      const previous = readState(home, env).ownerAway?.digest
      async function applied(evidence) {
        try { await finishGoalReview(cli(), evidence) }
        catch { return { status: 'applied', feature, enabled, warning: 'The review item could not be closed.' } }
        return { status: 'applied', feature, enabled }
      }
      if (previous?.botId === botId && previous.enabled === enabled && previous.approval?.session === sessionId) return applied(previous.approval)
      const revision = previous?.revision ?? 0
      const approval = await goalReview({
        home, env, clock, orca: cli(), buttonOnly: true,
        title: enabled ? 'Enable phone digest' : 'Turn off phone digest',
        verb: 'configure', target: 'owner-phone-digest', params: { botId, revision, enabled },
        describe: enabled
          ? 'Send through this bot’s paired owner DM during waking hours. A daily message when decisions are waiting contains only their count. A weekly summary includes the active goal count and up to ten goal labels. Goals without a registered title use their slug. Goal labels will leave Orca. Turn off phone digests through the same setup.'
          : 'Stop future phone digest messages through this bot’s paired owner DM.',
        commit: (state, evidence) => {
          if ((state.ownerAway?.digest?.revision ?? 0) !== revision || botId !== botIdIn(home) || state.autoApplyHold) throw new Error('phone digest setup changed; request a fresh approval')
          return { ...state, ownerAway: { ...state.ownerAway, digest: { botId, enabled, revision: revision + 1, approval: evidence } } }
        },
      })
      if (!approval.approved) return approval
      return applied(approval.evidence)
    },
  }]
}
