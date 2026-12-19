export const historicalGoalItem = (state, item) => item && Object.values(state.goals || {}).some(goal => goal.item === item)

// Historical goal items and legacy shared cards may still hold other asks.
export function decisionItem(state, entry) {
  return entry.item && !entry.batch && !historicalGoalItem(state, entry.item) &&
    !Object.values(state.inbox || {}).some(other => other.id !== entry.id && other.item === entry.item)
}

export const answeredDecisionAsk = entry => (entry.answer?.originalAskEvent ?? entry.answer?.askEvent) === entry.askEvent
