import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readText } from './files.mjs'
import { localDate } from './paths.mjs'
import { listGoals } from './tools/goals.mjs'

export function studyInputs(home, env, now) {
  const goals = listGoals(home, env).filter(g => g.kind === 'learning' && g.status === 'active')
  const text = readText(join(home, 'goals/STUDYING.md'), '')
  const topics = new Map()
  let slug = null
  let topic = null
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) { slug = /`goals\/([a-z0-9-]+)`/.exec(line)?.[1] || null; topic = null }
    if (slug && line.startsWith('### ')) { topic = { topic: line.slice(4).trim() }; topics.set(`${slug}:${topic.topic}`, topic) }
    if (topic && line.startsWith('- Next review: ')) topic.nextReview = line.slice(15).trim()
    if (topic && line.startsWith('- Last evidence: ')) topic.lastEvidence = line.slice(17).trim()
  }
  const due = goals.some(g => {
    const entries = [...topics.entries()].filter(([key]) => key.startsWith(`${g.slug}:`)).map(([, value]) => value)
    return !entries.length || entries.some(t => !t.nextReview || t.nextReview <= localDate(now))
  })
  const fingerprint = createHash('sha256').update(JSON.stringify(goals.map(g => [g.slug, g.checkin, readText(join(home, 'goals', g.slug, 'GOAL.md'), '')]))).digest('hex')
  const dueTopics = [...topics.entries()].filter(([key, topic]) => goals.some(g => key.startsWith(`${g.slug}:`)) && (!topic.nextReview || topic.nextReview <= localDate(now))).map(([key, topic]) => [key, topic.nextReview || null]).sort(([a], [b]) => a.localeCompare(b))
  const dueFingerprint = createHash('sha256').update(JSON.stringify([fingerprint, text, dueTopics])).digest('hex')
  return { goals, topics, due, fingerprint, dueFingerprint }
}
