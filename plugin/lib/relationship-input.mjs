// Conservative quiet gate: uncertain text stays available for the model.
// Only clearly empty/chatter-only batches skip; names need no provider account.
export function relationshipInput(messages) {
  return messages.some(m => {
    if (!['human-request', 'bot-response', 'external-source', 'legacy-context', 'unknown-context'].includes(m.provenance)) return false
    const text = m.text.trim()
    if (!text || /^(?:NO_REPLY|ok|okay|thanks|thank you|hello|hi|yes|no)[.!\s]*$/i.test(text)) return false
    // Do not guess name capitalization or language. Ambiguous speech may name
    // someone and must reach the model; only classified chatter can skip.
    return true
  })
}
