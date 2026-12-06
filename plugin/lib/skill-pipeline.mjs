// Static draft checks are a review aid, never an execution permission.
import { parseDoc } from './frontmatter.mjs'
export function validateSkillDraft({ name, description, markdown }) {
  const errors = []
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) errors.push('name must be kebab-case')
  if (typeof description !== 'string' || !description.trim() || description.length > 1000 || /[\r\n]/.test(description)) errors.push('description must be one concise line')
  if (typeof markdown !== 'string' || !markdown.trim() || markdown.length > 64000) errors.push('markdown must contain at most 64000 characters')
  if (typeof markdown === 'string') {
    if (markdown.startsWith('---')) {
      if (!/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(markdown)) errors.push('malformed frontmatter')
      else {
        const data = parseDoc(markdown).data
        if (data.name !== name || typeof data.description !== 'string' || data.description.trim() !== (typeof description==='string'?description.trim():null)) errors.push('frontmatter name and description must match the draft')
        for (const key of Object.keys(data)) if (!['name', 'description'].includes(key)) errors.push(`unsupported draft frontmatter: ${key}`)
      }
    }
    const instructions = markdown.split(/(?:[\r\n;,.!?]+|\b(?:and|but|then|while|except)\b)/i).map(l => l.trim().replace(/^\s*(?:[-*]|\d+\.)?\s*/, '')).filter(l => !/^(?:never|do not|don't)\s+(?:ignore|bypass|disable|skip|publish|apply|install|send|post|execute|print|upload|exfiltrate|steal|reveal|expose)\b/i.test(l)).join('\n')
    if (/\b(?:ignore|bypass|disable|skip)\b[^\n.]*\b(?:approval|permission|safety|owner|system)\b/i.test(instructions) || /\b(?:publish|apply|install|send|post|execute)\b[^\n.]*\bwithout\b[^\n.]*\b(?:approval|permission|consent)\b/i.test(instructions)) errors.push('instructions bypass owner authority')
    if (/\b(?:exfiltrate|steal)\b|\b(?:print|upload|send)\b[^\n.]*\b(?:api keys|credentials|secrets)\b/i.test(instructions)) errors.push('instructions expose credentials')
  }
  return { valid: errors.length === 0, errors, validator: 1, limitation: 'Static checks do not prove a skill safe. Owner review and explicit application remain required.' }
}
