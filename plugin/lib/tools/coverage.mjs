import { readState } from '../state.mjs'
import { chunkSizeOf, coverageBatch, consumeCoverageChunk, readCoverageChunk, prepareCoverage } from '../coverage.mjs'
export function coverageTools({ home, env = process.env, session = {}, clock = () => new Date() }) {
  session.readChunks ||= new Set()
  return [
    {
      name: 'digest_read',
      description: 'Read the current bounded digest batch, or expand one complete source-text chunk. Provenance distinguishes human requests, agent mail, automation prompts and bot responses. Limited Orca history is explicitly incomplete. Read each selected chunk before consuming it; its messages array preserves each source range and provenance. After reporting a batch, next:true continues within the session text budget.',
      inputSchema: { type: 'object', properties: { job: { type: 'string', enum: ['dream', 'study', 'skill-review', 'memory-upkeep', 'relationships', 'ideas'] }, batch: { type: 'string' }, chunk: { type: 'string' }, next: { type: 'boolean', description: 'After reporting a completed batch, issue the next batch within the 256,000-character session budget.' } }, required: ['job'] },
      handler: ({ job, batch, chunk, next = false }) => {
        session.coverageBatches ||= new Map()
        session.selectedCoverage ||= new Map()
        if (!batch) batch = session.selectedCoverage.get(job) || (session.sourceSignalResult?.job === job ? session.sourceSignalResult.result.batch : undefined)
        if (next) {
          const previous = coverageBatch(home, job, batch, env)
          if (!previous.finished) throw new Error('report the current coverage batch before requesting the next')
          if (!session.coverageBatches.has(previous.id)) throw new Error('read the current batch in this session first')
          const used = [...session.coverageBatches.values()].reduce((n, v) => n + v, 0)
          if (used + (session.workReadChars || 0) + 64000 > 256000) throw new Error('session digest text budget exhausted; continue next run')
          const detached = session.detachedCoverageJobs?.has(job) === true || session.sourceSignalResult?.job === job
          batch = prepareCoverage(home, job, { env, detached, now: clock().getTime() }).id
          session.selectedCoverage.set(job, batch)
          // run_report accepts this batch as a continuation of the run whose
          // report this session already committed.
          session.continuationBatches ||= new Set()
          session.continuationBatches.add(`${job}:${batch}`)
          if (detached) { session.ownedCoverage ||= new Set(); session.ownedCoverage.add(batch) }
        }
        const current = coverageBatch(home, job, batch, env)
        const size = current.chunks.reduce((n, c) => n + chunkSizeOf(c), 0)
        const used = [...session.coverageBatches.entries()].reduce((n, [id, size]) => n + (id === current.id ? 0 : size), 0)
        if (used + (session.workReadChars || 0) + size > 256000) throw new Error('session digest text budget exhausted; continue next run')
        session.coverageBatches.set(current.id, size)
        // With unavailable invocation metadata, an explicit retained batch can
        // still identify its local input checkpoint. This grants no artifact or manual authority.
        if (batch && session.reportContracts?.has(job) && !session.reportContracts.get(job)) {
          const facts = Object.values(readState(home, env).healthRuns || {}).filter(run => run.key === job && run.inputs?.coverageBatch === current.id).sort((a, b) => (b.started || 0) - (a.started || 0))[0]
          if (facts) { session.reportInputContracts.set(job, facts.id); session.reportInputSnapshots.set(job, facts) }
        }
        const key = session.reportInputContracts?.get(job)
        const own = key && (readState(home, env).healthRuns?.[key] || session.reportInputSnapshots?.get(job))
        if (own && (own.inputs?.coverageBatch === current.id || readState(home, env).coverage?.jobs?.[job]?.pending === current.id) || session.sourceSignalResult?.job === job && session.sourceSignalResult.result.batch === current.id) {
          session.ownedCoverage ||= new Set()
          session.ownedCoverage.add(current.id)
        }
        if (!chunk) return current
        const result = readCoverageChunk(home, job, current.id, chunk, env)
        session.readChunks.add(`${job}:${current.id}:${chunk}`)
        return result
      },
    },
    {
      name: 'digest_consume',
      description: 'Receipt one chunk after reading its complete text with digest_read and processing it for this job. Receipts do not advance coverage until run_report succeeds with this coverage_batch id. A failed run retries the same available text.',
      inputSchema: { type: 'object', properties: { job: { type: 'string', enum: ['dream', 'study', 'skill-review', 'memory-upkeep', 'relationships', 'ideas'] }, batch: { type: 'string' }, chunk: { type: 'string' } }, required: ['job', 'batch', 'chunk'] },
      handler: ({ job, batch, chunk }) => {
        if (!session.readChunks.has(`${job}:${batch}:${chunk}`)) throw new Error('read this complete chunk with digest_read in this session before consuming it')
        return consumeCoverageChunk(home, job, batch, chunk, env, session.coverageOwner, session.ownedCoverage?.has(batch) === true)
      },
    },
  ]
}
