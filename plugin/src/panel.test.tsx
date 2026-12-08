// `orca plugin test` runs this with Orca's test kit; the worker is faked.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { RemoteHost } from './protocol'
import { emptyBot, pairedHosts, pausedBot, pendingBot, remoteHost, unhealthyBot } from './fixtures'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

test('shows a queued decision and labels a snoozed lead without hiding it', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].leads![0].snoozed = true
  view.bots[0].leads![0].snoozeUntil = new Date('2026-12-11T08:00:00').getTime()
  view.bots[0].decisions = [{ id: 'example', kind: 'repair', title: 'Review an interaction repair', status: 'delivered', item: 42, snoozeUntil: null }]
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'ListItem', label: 'Learning an example language' }))
  assert.ok(panel.find({ text: /Snoozed until/ }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Review an interaction repair' }))
  assert.ok(panel.find({ text: /Item #42/ }))
})

test('unenrolled bots show enrollment guidance without an upgrade warning', async () => {
  const view = structuredClone(emptyBot)
  view.bots[0].runtimeCompatible = false
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Callout', label: 'Not enrolled' }))
  assert.ok(!panel.find({ type: 'Callout', label: 'Runtime upgrade needed' }))
})

test('health without a reason does not display undefined', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].jobs![0].health = { status: 'ok' }
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /ok 2026-11-29/ }))
  assert.ok(!panel.find({ text: /undefined/ }))
  assert.deepEqual(panel.errors, [])
})

test('job health retains the run date and bounds multiline report summaries', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].jobs![0].health = { status: 'ok', reason: 'Short outcome. ' + 'A'.repeat(200) + '\n' + 'Long detail. '.repeat(2000) + 'Hidden final detail.' }
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /ok 2026-11-29: Short outcome\./ }))
  assert.ok(!panel.find({ text: /A{97}/ }))
  assert.ok(!panel.find({ text: /Hidden final detail\./ }))
  assert.ok(!panel.find({ text: /Long detail\. Long detail\. Long detail\./ }))
  assert.deepEqual(panel.errors, [])
})

test('job health uses its own completion date instead of an older report date', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].jobs![0].health = { status: 'ok', reason: 'Updated.', finished: new Date('2026-12-04T10:00:00').getTime() }
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /ok 2026-12-04: Updated\./ }))
  assert.ok(!panel.find({ text: /ok 2026-11-29/ }))
  assert.deepEqual(panel.errors, [])
})

test('shows actual runtime mismatch and incomplete run instead of an old success', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => unhealthyBot } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Callout', label: 'Runtime upgrade needed' }))
  assert.ok(panel.find({ type: 'Callout', label: 'Job model update needs attention' }))
  assert.ok(panel.find({ text: /Installed: 0.4.1. Plugin expects: 1.0.0\+example/ }))
  assert.ok(panel.find({ text: /missing_report: Automation finished without run_report/ }))
  assert.deepEqual(panel.errors, [])
})

test('shows what awaits the owner for a bot with a lead, a proposal and a goal without an item', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /3 awaiting/ }))
  assert.ok(panel.find({ type: 'Heading', text: /^Bots on / }))
  assert.ok(panel.find({ type: 'Badge', text: '3 awaiting on this host' }))
  assert.ok(panel.find({ text: /The open chat may belong to a bot on another host/ }))
  assert.ok(!panel.find({ type: 'Select', label: 'Host' }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Learning an example language' }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Skill: weekly-summary' }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Read more' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('an empty host explains enrollment without implying the open chat is selected', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => ({ bots: [], awaiting: 0, at: 0 }) } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'EmptyState', label: 'No enrolled bots to show on this host' }))
  assert.ok(panel.find({ type: 'Badge', text: '0 awaiting on this host' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('configured but unenrolled bots show the host enrollment guidance and keep their section', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => emptyBot } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'EmptyState', label: 'No enrolled bots to show on this host' }))
  assert.ok(panel.find({ type: 'Collapsible', label: 'Testbot' }))
  assert.ok(panel.find({ type: 'Callout', label: 'Not enrolled' }))
  assert.deepEqual(panel.errors, [])
})

test('Resume on a paused bot asks the worker to resume it', async () => {
  const calls: unknown[] = []
  let current = pausedBot
  const host = mockHost({
    requests: {
      'mind.overview': () => current,
      'mind.pause': (input: { bot: string; paused: boolean }) => {
        calls.push(input)
        current = { ...pausedBot, bots: pausedBot.bots.map((b) => (b.bot === input.bot ? { ...b, paused: input.paused } : b)) }
        return { paused: input.paused, automations: 2 }
      }
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: 'Paused' }))
  assert.ok(panel.find({ text: /no bot home/ }))
  await panel.press({ role: 'button', text: 'Resume' })
  assert.deepEqual(calls, [{ bot: 'Testbot', paused: false }])
  assert.ok(panel.find({ text: /Testbot resumed: 2 automations enabled/ }))
  assert.ok(panel.find({ role: 'button', text: 'Pause' }))
  assert.deepEqual(panel.errors, [])
})

test('Run Skill review now asks the worker to run that job', async () => {
  const calls: unknown[] = []
  const host = mockHost({
    requests: {
      'mind.overview': () => pendingBot,
      'mind.run': (input: { bot: string; job: string }) => {
        calls.push(input)
        return { started: 'auto-2' }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ role: 'button', text: 'Run Skill review now' })
  assert.deepEqual(calls, [{ bot: 'Testbot', job: 'skill-review' }])
  assert.ok(panel.find({ text: /Skill review started for Testbot/ }))
})

test('a goal check-in row shows its own last run, a failed one, for a slug with digits', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /failed 2026-11-30/ }))
  assert.ok(panel.find({ text: /ok 2026-11-29/ }))
  assert.deepEqual(panel.errors, [])
})

test('missing delivery automation has actionable setup warning even with a current runtime', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].runtimeCompatible = true
  view.bots[0].deliveryJobMissing = true
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ type: 'Callout', label: 'Decision delivery needs setup' }))
  assert.ok(panel.find({ text: /Run Enroll or reconcile bots to add/ }))
})

test('paused goals remain visible with their saved cadence rather than saying check-ins are on', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].goals![0].status = 'paused'
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ text: /paused, cadence saved/ }))
  assert.ok(panel.find({ type: 'Table', label: 'Goals' }))
})

test('goal rows show hierarchy, remaining child work, completion and notification mute', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].goals = [
    { slug: 'parent', title: 'Parent goal', kind: 'project', status: 'closed', item: '1', itemStatus: null, checkpoint: null, noItem: false, completion: { outcome: 'Delivered.', at: '2026-12-05' }, openChildren: [{ slug: 'child', title: 'Child goal', status: 'active' }] },
    { slug: 'child', title: 'Child goal', kind: 'project', status: 'active', item: '2', itemStatus: null, checkpoint: null, noItem: false, parent: 'parent', muted: true, checkin: 'FREQ=DAILY;BYHOUR=9' },
  ]
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /remaining child work: Child goal \(active\)/ }))
  assert.ok(panel.find({ text: /Child goal \(child of parent\)/ }))
  assert.ok(panel.find({ text: /completed/ }))
  assert.ok(panel.find({ text: /active, check-ins on, notifications muted/ }))
  assert.deepEqual(panel.errors, [])
})


test('completed goals without unfinished children are collapsed and global leads stay independent', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].goals = [
    { slug: 'done', title: 'Finished goal', kind: 'project', status: 'closed', item: '1', itemStatus: null, checkpoint: null, noItem: false, completion: { outcome: 'Delivered.', at: '2026-12-05' } },
  ]
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Collapsible', label: 'Completed goals (1)' }))
  assert.ok(!panel.find({ text: /returns to the global inbox/ }))
  assert.deepEqual(panel.errors, [])
})

test('rendering a Feed is not an impression; opening while visible records views, and clicks stay separate', async () => {
  const view = structuredClone(pendingBot)
  const page = { cards: [{ id: 'example-card', kind: 'idea', title: 'An example idea', text: 'Why now: cited example. Expected value: discussion.', at: view.at, status: 'pending' }], next_offset: null, retained: 1 }
  view.bots[0].feed = page
  const events: unknown[] = []
  const host = mockHost({ requests: {
    'mind.overview': () => view,
    'mind.feed.read': () => page,
    'mind.feed.interact': input => { events.push(input); return { recorded: true } }
  } })
  panel = await mount(panelModule, { host, visible: false })
  assert.deepEqual(events, [])
  await panel.toggle({ type: 'Collapsible', label: 'Feed' })
  assert.deepEqual(events, [])
  await panel.setVisible(true)
  assert.deepEqual(events, [])
  await panel.toggle({ type: 'Collapsible', label: 'Feed' })
  await panel.toggle({ type: 'Collapsible', label: 'Feed' })
  assert.deepEqual(events, [{ bot: 'Testbot', ids: ['example-card'], event: 'impression', visible: true }])
  await panel.press({ type: 'Button', text: 'Details' })
  await panel.press({ type: 'Button', text: 'Helpful' })
  assert.deepEqual(events.slice(1), [
    { bot: 'Testbot', id: 'example-card', event: 'click', visible: true },
    { bot: 'Testbot', id: 'example-card', event: 'helpful', visible: true }
  ])
  assert.equal(page.cards[0].status, 'pending')
  await panel.press({ type: 'IconButton', label: 'Refresh' })
  assert.equal(events.length, 3)
  assert.deepEqual(panel.errors, [])
})

test('Run now shows the history warning returned by the worker', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.run': () => ({ started: 'auto-2', warnings: ['In-flight runs could not be checked.'] }) } })
  panel = await mount(panelModule, { host })
  await panel.press({ role: 'button', text: 'Run Skill review now' })
  assert.ok(panel.find({ text: /In-flight runs could not be checked/ }))
})

test('names this computer and offers paired servers without reading them until picked', async () => {
  let remoteReads = 0
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => { remoteReads++; return remoteHost } } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Heading', text: 'Bots on Example Laptop' }))
  assert.ok(panel.find({ type: 'Badge', text: '3 awaiting on Example Laptop' }))
  assert.ok(panel.find({ type: 'Select', label: 'Host' }))
  assert.ok(panel.find({ text: /pick above, not the chat/ }))
  assert.equal(remoteReads, 0)
  assert.deepEqual(panel.errors, [])
})

test('a picked paired server shows its jobs and items read-only, and switching back restores this computer', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': (input: { environment: string }) => { assert.equal(input.environment, 'example-server'); return remoteHost } } })
  panel = await mount(panelModule, { host })
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  assert.ok(panel.find({ type: 'Heading', text: 'Bots on Example Server' }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Review an example lead' }))
  assert.ok(panel.find({ text: /Item #7/ }))
  assert.ok(panel.find({ text: /no supported way to read them from here/ }))
  assert.ok(panel.find({ text: /Reviewed one example chunk/ }))
  assert.ok(!panel.find({ type: 'Button', text: 'Run Dream now' }))
  assert.ok(!panel.find({ type: 'ListItem', label: 'Learning an example language' }))
  await panel.select({ type: 'Select', label: 'Host' }, 'local')
  assert.ok(panel.find({ type: 'Heading', text: 'Bots on Example Laptop' }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Learning an example language' }))
  assert.deepEqual(panel.errors, [])
})

test('an unreadable paired server says so instead of showing this computer', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => { throw new Error('Offline Server is not reachable') } } })
  panel = await mount(panelModule, { host })
  await panel.select({ type: 'Select', label: 'Host' }, 'offline-server')
  assert.ok(panel.find({ type: 'Heading', text: 'Bots on Offline Server' }))
  assert.ok(panel.find({ type: 'Callout', label: 'Could not read Offline Server' }))
  assert.ok(!panel.find({ type: 'ListItem', label: 'Learning an example language' }))
})

test('an unreadable item list is shown as an error, never as nothing needing you', async () => {
  const remote = structuredClone(remoteHost)
  remote.bots[0].needsYou = []
  remote.bots[0].needsYouTotal = 0
  remote.bots[0].itemsError = 'unavailable: server busy'
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => remote } })
  panel = await mount(panelModule, { host })
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  assert.ok(panel.find({ type: 'Callout', label: 'Items unavailable' }))
  assert.ok(JSON.stringify(panel.tree()).includes('items unavailable'))
  assert.ok(!JSON.stringify(panel.tree()).includes('nothing needs you'))
  assert.ok(!panel.find({ text: /nothing needs you/ }))
  assert.ok(!panel.find({ text: /No items need you/ }))
})

test('a capped item list says it is partial: an exact total, or 20+ without one', async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ number: i + 1, title: `Example item ${i + 1}` }))
  for (const [total, more, label] of [[34, false, '34'], [20, true, '20+']] as const) {
    const remote = structuredClone(remoteHost)
    Object.assign(remote.bots[0], { needsYou: items, needsYouTotal: total, needsYouMore: more })
    const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => remote } })
    panel = await mount(panelModule, { host })
    await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
    assert.ok(JSON.stringify(panel.tree()).includes(`${label} need you`), label)
    assert.ok(panel.find({ type: 'List', label: `Needs you (${label})` }), label)
    assert.ok(panel.find({ text: new RegExp(`Showing the newest 20 of ${label.replace('+', '\\+')}`) }), label)
    panel.unmount()
    panel = undefined
  }
})

test('a local Run now notice stays in the local view', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => remoteHost, 'mind.run': () => ({ started: 'dream' }) } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Button', text: 'Run Dream now' }))
  await panel.press({ type: 'Button', text: 'Run Dream now' })
  assert.ok(panel.find({ text: /Dream started for/ }))
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  assert.ok(!panel.find({ text: /Dream started for/ }))
  await panel.select({ type: 'Select', label: 'Host' }, 'local')
  assert.ok(panel.find({ text: /Dream started for/ }))
})

test('an older remote read that answers late never replaces a newer one', async () => {
  const resolvers: ((value: RemoteHost) => void)[] = []
  const older = structuredClone(remoteHost)
  older.bots[0].needsYou = [{ number: 1, title: 'Older answer' }]
  const newer = structuredClone(remoteHost)
  newer.bots[0].needsYou = [{ number: 2, title: 'Newer answer' }]
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => new Promise(resolve => resolvers.push(resolve)) } })
  panel = await mount(panelModule, { host })
  const picked = panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  await new Promise(resolve => setTimeout(resolve, 0))
  const refreshed = panel.press({ type: 'IconButton', label: 'Refresh' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(resolvers.length, 2)
  resolvers[1](newer)
  await new Promise(resolve => setTimeout(resolve, 0))
  resolvers[0](older)
  await Promise.all([picked, refreshed])
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(panel.find({ type: 'ListItem', label: 'Newer answer' }))
  assert.ok(!panel.find({ type: 'ListItem', label: 'Older answer' }))
  assert.ok(!panel.find({ type: 'Spinner' }))
})

test('a failed job list shows its own error while Needs you items still show', async () => {
  const remote = structuredClone(remoteHost)
  Object.assign(remote.bots[0], { jobs: [], enrolled: false, jobsError: 'unavailable: scheduler busy' })
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => remote } })
  panel = await mount(panelModule, { host })
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  assert.ok(panel.find({ type: 'Callout', label: 'Jobs unavailable' }))
  assert.ok(!panel.find({ text: /No orca-goals jobs/ }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Review an example lead' }))
})

test('paired servers named like object properties are read and shown', async () => {
  for (const environment of ['constructor', 'toString', '__proto__']) {
    const hosts = structuredClone(pairedHosts)
    hosts.paired[0].environment = environment
    hosts.paired[0].name = `Server ${environment}`
    let reads = 0
    const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => hosts, 'mind.remote': (input: { environment: string }) => { reads++; return { ...structuredClone(remoteHost), environment: input.environment, name: `Server ${environment}` } } } })
    panel = await mount(panelModule, { host })
    await panel.select({ type: 'Select', label: 'Host' }, environment)
    assert.equal(reads, 1, environment)
    assert.ok(panel.find({ type: 'Heading', text: `Bots on Server ${environment}` }), environment)
    assert.ok(panel.find({ type: 'ListItem', label: 'Review an example lead' }), environment)
    assert.deepEqual(panel.errors, [], environment)
    panel.unmount()
    panel = undefined
  }
})

test('a paired server with no bots is still offered in the picker', async () => {
  const hosts = structuredClone(pairedHosts)
  hosts.paired = [{ environment: 'empty-server', name: 'Empty Server', bots: [], reachable: true }]
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => hosts, 'mind.remote': () => ({ environment: 'empty-server', name: 'Empty Server', bots: [], at: 0 }) } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Select', label: 'Host' }))
  assert.ok(JSON.stringify(panel.tree()).includes('Empty Server: no bots'))
  await panel.select({ type: 'Select', label: 'Host' }, 'empty-server')
  assert.ok(panel.find({ type: 'EmptyState', label: 'No bots on Empty Server' }))
})

test('a failed host discovery says so, keeps the last picker and can be retried', async () => {
  let fail = true
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => { if (fail) throw new Error('timeout: host discovery'); return pairedHosts } } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Callout', label: 'Could not list paired hosts' }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Learning an example language' }), 'the local overview stays usable')
  fail = false
  await panel.press({ type: 'Button', text: 'Retry' })
  assert.ok(!panel.find({ type: 'Callout', label: 'Could not list paired hosts' }))
  assert.ok(panel.find({ type: 'Select', label: 'Host' }))
  fail = true
  await panel.press({ type: 'IconButton', label: 'Refresh' })
  assert.ok(panel.find({ type: 'Callout', label: 'Could not list paired hosts' }))
  assert.ok(panel.find({ type: 'Select', label: 'Host' }), 'a failed refresh keeps the last picker')
  assert.ok(panel.find({ text: /The picker shows the last list read/ }))
})

test('twin paired servers have distinct picker labels and never claim no bots when unknown', async () => {
  const hosts = structuredClone(pairedHosts)
  hosts.paired = [
    { environment: 'aaaaaaaa-1111', name: 'Twin (aaaaaaaa)', bots: [], botsUnknown: true, reachable: true },
    { environment: 'bbbbbbbb-2222', name: 'Twin (bbbbbbbb)', bots: [], botsUnknown: true, reachable: true }
  ]
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => hosts } })
  panel = await mount(panelModule, { host })
  const tree = JSON.stringify(panel.tree())
  assert.ok(tree.includes('Twin (aaaaaaaa): bots not listed'))
  assert.ok(tree.includes('Twin (bbbbbbbb): bots not listed'))
  assert.ok(!tree.includes('Twin (aaaaaaaa): no bots'))
})
