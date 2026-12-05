// One classification for maintenance transcripts and run reports. Goal
// check-ins perform standing work and are deliberately outside this set.
import { JOB_PREFIX } from './paths.mjs'
export const MAINTENANCE_JOBS = Object.freeze(['dream', 'study', 'skill-review', 'inbox-delivery', 'memory-upkeep', 'relationships', 'ideas'])
export const isMaintenanceJob = job => MAINTENANCE_JOBS.includes(job)
export const isMaintenanceRun = title => typeof title === 'string' && title.startsWith(`${JOB_PREFIX} `) && isMaintenanceJob(title.slice(JOB_PREFIX.length + 1).split(/\s+/)[0])
