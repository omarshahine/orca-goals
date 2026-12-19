// Verified Orca automation states that still own an active bot turn.
export const isLiveRun = run => ['dispatching', 'dispatched'].includes(run?.status)

export const RUN_TIMEOUT_MS = 60 * 60 * 1000

export async function cancelOverdueRuns(orca, automation, runs, now, shouldContinue = () => true) {
  for (const run of runs || []) {
    // Starting runs cannot be cancelled with this command. Prefer the
    // dispatch timestamp so a slow precheck does not shorten the run budget.
    const start = run?.dispatchedAt ?? run?.startedAt
    const at = typeof start === 'number' ? start : Date.parse(start)
    if (run?.status !== 'dispatched' || typeof run.id !== 'string' || !run.id ||
        run.automationId && run.automationId !== automation || !Number.isFinite(at) || at <= 0 ||
        now - at <= RUN_TIMEOUT_MS) continue
    if (!await orca.supportsFlag?.(['automations', 'cancel-run'], 'run') || !shouldContinue()) return
    await orca.call(['automations', 'cancel-run', automation, '--run', run.id])
  }
}
