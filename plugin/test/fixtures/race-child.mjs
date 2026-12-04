// Child process for the cross-process race tests. Does nothing without its env,
// so a test runner that loads it by accident is unaffected.
const { RACE_HOME, RACE_BOT, RACE_MODE, RACE_START } = process.env
if (RACE_HOME && RACE_BOT && RACE_MODE) {
  const { dreamTools } = await import('../../lib/tools/dream.mjs')
  const { updateState } = await import('../../lib/state.mjs')
  while (Date.now() < Number(RACE_START)) {}
  if (RACE_MODE === 'message') {
    const t = Object.fromEntries(dreamTools({ bot: RACE_BOT, home: RACE_HOME, clock: () => new Date('2026-11-30T10:00:00') }).map((x) => [x.name, x.handler]))
    const r = t.run_report({ job: 'dream', status: 'ok', summary: 'race', message: { kind: 'lead', subject: 's', body: 'b' } })
    process.stdout.write(r.message)
  } else if (RACE_MODE === 'incr') {
    for (let i = 0; i < Number(process.env.RACE_COUNT || 5); i++) updateState(RACE_HOME, (s) => ({ ...s, counter: (s.counter || 0) + 1 }))
    process.stdout.write('done')
  }
}
