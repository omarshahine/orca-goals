import { coverageBatch, consumeCoverageChunk, readCoverageChunk } from '../coverage.mjs'
export function coverageTools({ home, env = process.env, session = {} }) {
  session.readChunks ||= new Set()
  return [
    {
      name: 'digest_read',
      description: 'Read the current bounded digest batch, or expand one complete source-text chunk. Provenance distinguishes human requests, agent mail, automation prompts and bot responses. Limited Orca history is explicitly incomplete. Read each selected chunk before consuming it.',
      inputSchema: { type: 'object', properties: { job: { type: 'string', enum: ['dream', 'study', 'skill-review'] }, batch: { type: 'string' }, chunk: { type: 'string' } }, required: ['job'] },
      handler: ({ job, batch, chunk }) => {
        const current = coverageBatch(home, job, batch, env)
        if (!chunk) return current
        const result = readCoverageChunk(home, job, current.id, chunk, env)
        session.readChunks.add(`${job}:${current.id}:${chunk}`)
        return result
      },
    },
    {
      name: 'digest_consume',
      description: 'Receipt one chunk after reading its complete text with digest_read and processing it for this job. Receipts do not advance coverage until run_report succeeds with this coverage_batch id. A failed run retries the same available text.',
      inputSchema: { type: 'object', properties: { job: { type: 'string', enum: ['dream', 'study', 'skill-review'] }, batch: { type: 'string' }, chunk: { type: 'string' } }, required: ['job', 'batch', 'chunk'] },
      handler: ({ job, batch, chunk }) => {
        if (!session.readChunks.has(`${job}:${batch}:${chunk}`)) throw new Error('read this complete chunk with digest_read in this session before consuming it')
        return consumeCoverageChunk(home, job, batch, chunk, env, session.coverageOwner)
      },
    },
  ]
}
