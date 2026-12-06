// Verified Orca automation states that still own an active bot turn.
export const isLiveRun = run => ['dispatching', 'dispatched'].includes(run?.status)
