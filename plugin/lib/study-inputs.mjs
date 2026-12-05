import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readText } from './files.mjs'
import { localDate } from './paths.mjs'
import { activeLearning, learningLedger } from './topics.mjs'

export function studyInputs(home, env, now) {
  const goals = activeLearning(home,env)
  const ledger = learningLedger(home,env)
  const topics = new Map()
  for(const g of goals) for(const t of Object.values(ledger.goals[g.slug]?.topics || {}).filter(t=>t.status==='active')) topics.set(`${g.slug}:${t.id}`,t)
  const text = JSON.stringify([...topics]) + readText(join(home,'goals/STUDYING.md'),'')
  const due = goals.some(g => {
    const entries = [...topics.entries()].filter(([key]) => key.startsWith(`${g.slug}:`)).map(([, value]) => value)
    return !entries.length || entries.some(t => !t.nextReview || t.nextReview <= localDate(now))
  })
  const fingerprint = createHash('sha256').update(JSON.stringify(goals.map(g => [g.slug, g.checkin, readText(join(home, 'goals', g.slug, 'GOAL.md'), '')]))).digest('hex')
  const dueTopics = [...topics.entries()].filter(([key, topic]) => goals.some(g => key.startsWith(`${g.slug}:`)) && (!topic.nextReview || topic.nextReview <= localDate(now))).map(([key, topic]) => [key, topic.nextReview || null]).sort(([a], [b]) => a.localeCompare(b))
  const dueFingerprint = createHash('sha256').update(JSON.stringify([fingerprint, text, dueTopics])).digest('hex')
  return { goals, topics, due, fingerprint, dueFingerprint }
}
