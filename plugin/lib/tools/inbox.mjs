import { defaultOrca, requireChat } from '../approval.mjs'
import { deliverInbox, enqueueProposal, resolveDecision, seedLeadInbox, seedRetirementInbox } from '../inbox.mjs'
import { readState } from '../state.mjs'
import { publishLeads } from './study.mjs'
import { pendingProposals, proposalStatusFile } from './proposals.mjs'

export function seedDecisionInbox(home, env, now) {
  seedLeadInbox(home, env, now)
  seedRetirementInbox(home, env, now)
  for (const proposal of pendingProposals(home, readState(home, env))) {
    const ref = proposalStatusFile(proposal.path)
    enqueueProposal(home, ref.rel, ref.key, env, now)
  }
}

export function inboxTools({ bot, home, env = process.env, clock = () => new Date(), orca = null }) {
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
      description: 'Deliver one ordinary post with item buttons, batching up to three compatible new Ideas. The per-bot waking window and shared allowance apply (legacy one/day, new enrollments two/day). Failed delivery retains the entry and can retry. It never creates or executes a goal, applies a proposal or removes memory.',
      inputSchema: { type: 'object', properties: { token: { type: 'string', description: 'optional reservation returned by run_report' } } },
      handler: ({ token }) => {
        seedDecisionInbox(home, env, clock())
        return deliverInbox({ home, bot, env, orca: cli(), now: clock(), token })
      },
    },
    {
      name: 'decision_resolve',
      description: 'In a chat with the owner, record their authenticated answer to a delivered inbox item ask. Supply only its inbox id; the tool reads the owner event itself. Not now snoozes for seven days. Confirmation starts discussion only, except Approve on a retirement question closes that goal and removes its scheduled check-in. No goal creation, proposal application or memory removal.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      handler: async ({ id }) => {
        await requireChat(home, env, { bot, orca: cli() })
        const result = await resolveDecision({ home, id, env, orca: cli(), now: clock() })
        publishLeads(home, env)
        return { ...result, next: result.status === 'stale' ? 'This retirement question is stale because its goal changed. Do not approve the old ask.' : result.goal_status === 'closed' ? result.cleanup?.error ? 'The goal is closed, but automation cleanup is incomplete. Retry goal_close or run any commands in cleanup.remove_by_hand.' : 'The owner approved retirement. The goal is closed; its files remain.' : 'Discuss confirmed suggestions with the owner. Further actions need their own approval.' }
      },
    },
  ]
}
