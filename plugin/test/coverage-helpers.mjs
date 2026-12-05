import { allTools } from '../lib/tools/index.mjs'
export function reportConsumed(w, iso, job = 'dream') {
  const tools = Object.fromEntries(allTools({ ...w, env: w.env, clock: () => new Date(iso) }).map(t => [t.name, t.handler]))
  let batch
  try { batch = tools.digest_read({ job }) } catch {}
  if (batch) for (const c of batch.chunks) {
    tools.digest_read({ job, batch: batch.id, chunk: c.id })
    tools.digest_consume({ job, batch: batch.id, chunk: c.id })
  }
  return tools.run_report({ job, status: 'ok', no_change: true, summary: 'Processed the selected evidence.', ...(batch ? { coverage_batch: batch.id } : {}) })
}

export function selectedChunks(w, job = 'dream') {
  const tools = Object.fromEntries(allTools({ ...w, env: w.env }).map(t => [t.name, t.handler]))
  const batch = tools.digest_read({ job })
  return batch.chunks.flatMap(c => tools.digest_read({ job, batch: batch.id, chunk: c.id }).messages)
}
