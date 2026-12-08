// `orca plugin check` renders the panel once per scenario. Every scenario stubs the
// worker's requests and sets Bots to empty, so a check never reads or writes a
// real bot home.
import { defineCheck } from 'orca/testing'
import { emptyBot, inboxBot, pairedHosts, pausedBot, pendingBot, remoteHost, unhealthyBot } from './fixtures'

const settings = { bots: '' }

export default defineCheck({
  empty: { settings, requests: { 'mind.overview': () => emptyBot } },
  pending: { settings, requests: { 'mind.overview': () => pendingBot } },
  inbox: { settings, requests: { 'mind.overview': () => inboxBot } },
  unhealthy: { settings, requests: { 'mind.overview': () => unhealthyBot } },
  paused: { settings, requests: { 'mind.overview': () => pausedBot } },
  paired: { settings, requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => remoteHost } }
})
