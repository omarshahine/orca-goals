// Cheap candidate gate for Relationships: true when some input could become a
// person or group page. Only these can: an owner's own chat message
// (human-request) that names someone, a connected-source record with a
// source-qualified identity, and legacy digest text of unknown provenance.
// Bot replies, agent mail and unknown speakers never qualify for a page, so
// they alone never start a model session. Within qualifying text, names are
// not guessed by capitalization or language: anything beyond a bare
// acknowledgement reaches the model.
const CANDIDATES = new Set(['human-request', 'external-source', 'legacy-context'])
const TRIVIAL = /^(?:NO_REPLY|ok|okay|thanks|thank you|hello|hi|yes|no|done|\[Image #\d+\])[.!\s]*$/i

export function relationshipInput(messages) {
  return messages.some(m => {
    if (!CANDIDATES.has(m.provenance)) return false
    const text = m.text.trim()
    return Boolean(text) && !TRIVIAL.test(text)
  })
}
