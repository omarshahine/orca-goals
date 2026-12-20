import { reviewSchema } from '../existing-work.mjs'
import { bindWakeReport } from '../health.mjs'
import { defaultOrca, requireChat, itemEvents, isOwnerActor, ownerAccountForEvents } from '../approval.mjs'
import { deliverInbox, enqueueProposal, resolveDecision, retireForgetDecisions, seedLeadInbox, seedRetirementInbox } from '../inbox.mjs'
import { readState, updateState } from '../state.mjs'
import { publishLeads } from './study.mjs'
import { pendingProposals, proposalStatusFile } from './proposals.mjs'

export function seedDecisionInbox(home, env, now) {
  retireForgetDecisions(home, env)
  seedLeadInbox(home, env, now)
  seedRetirementInbox(home, env, now)
  for (const proposal of pendingProposals(home, readState(home, env))) {
    const ref = proposalStatusFile(proposal.path)
    enqueueProposal(home, ref.rel, ref.key, env, now)
  }
}

export function inboxTools({ bot, home, session = {}, env = process.env, clock = () => new Date(), orca = null }) {
  const cli = () => orca || (orca = defaultOrca(env))
  return [
    {
      name: 'decision_list',
      description: 'Read the durable owner-decision inbox. At a natural chat moment, offer the highest-value pending lead with one cited reason using decision_deliver. Quiet hours, snoozes and the daily notification limit still apply.',
      inputSchema: { type: 'object', properties: {} },
      handler: () => {
        seedDecisionInbox(home, env, clock())
        return { decisions: Object.values(readState(home, env).inbox || {}).filter(e => ['pending', 'delivered'].includes(e.status)) }
      },
    },
    {
      name: 'decision_deliver',
      description: 'Deliver at most one suggestion card as one item with one question and readable buttons. Report returned deferred subjects. The per-bot waking window and shared allowance apply (legacy one/day, new enrollments two/day). Failed delivery retains the entry and can retry. It never creates or executes a goal, applies a proposal or removes memory.',
      inputSchema: { type: 'object', properties: { coverage: reviewSchema, ad_hoc: { type: 'boolean', description: 'True for a one-time snooze wake.' }, token: { type: 'string', description: 'optional reservation returned by run_report' } } },
      handler: ({ token, ad_hoc, coverage }) => {
        if (ad_hoc) bindWakeReport(home, 'inbox-delivery', null, env, session)
        seedDecisionInbox(home, env, clock())
        return deliverInbox({ home, bot, env, orca: cli(), now: clock(), token, coverage, modelReview: true })
      },
    },
    {
      name: 'decision_resolve',
      description: 'In a chat with the owner, record their authenticated answer to a delivered inbox item ask. Supply only its inbox id; the tool reads the owner event itself. Not now snoozes for seven days. Confirmation starts discussion only, except Approve on a retirement question closes that goal and removes its scheduled check-in. No goal creation, proposal application or memory removal.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      handler: async ({ id }) => {
        await requireChat(home, env, { bot, orca: cli() })
        const entry = readState(home, env).inbox?.[id]
        if (entry?.status === 'unrecoverable') {
          let evidence = null
          try {
            await cli().itemShow(entry.item)
            const events = await itemEvents(cli(), entry.item)
            const ownerAccountId = await ownerAccountForEvents(cli(), events)
            const owner = events.find(e => isOwnerActor(e?.actor, ownerAccountId) && typeof e.id === 'string' && Number(e.at) > entry.recoveryError.at)
            if (owner) evidence = { event: owner.id, at: new Date(Number(owner.at)).toISOString(), reason: 'owner acted on the original item' }
          } catch (error) { if (['not_found', 'item_not_found'].includes(error.code)) evidence = { at: clock().toISOString(), reason: 'original item is gone' } }
          if (evidence) updateState(home, s => s.inbox?.[id]?.status === 'unrecoverable' ? { ...s, inbox: { ...s.inbox, [id]: { ...s.inbox[id], recoveryAcknowledged: evidence } } } : s, env)
          return { id, status: 'unrecoverable', recovery_acknowledged: Boolean(evidence || entry.recoveryAcknowledged), next: 'The post stays quarantined and will not be re-posted. Owner action tools remain available separately.' }
        }
        const result = await resolveDecision({ home, id, env, orca: cli(), now: clock() })
        publishLeads(home, env)
        if (result.owner_identity_pending) return { ...result, next: 'The host sign-in could not be verified. Retry this decision when Orca can read the sign-in.' }
        if (result.status === 'awaiting-owner') return { ...result, next: 'Use the buttons on the decision card. A chat reply alone does not resolve it.' }
        return { ...result, next: result.status === 'stale' ? 'This retirement question is stale because its goal changed. Do not approve the old ask.' : result.goal_status === 'closed' ? result.cleanup?.error ? 'The goal is closed, but automation cleanup is incomplete. Retry goal_close or run any commands in cleanup.remove_by_hand.' : 'The owner approved retirement. The goal is closed; its files remain.' : 'Discuss confirmed suggestions with the owner. Further actions need their own approval.' }
      },
    },
  ]
}
