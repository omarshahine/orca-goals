// `orca plugin test` runs this with Orca's test kit; the worker is faked.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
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
  assert.ok(!panel.find({ type: 'Button', label: 'Run Dream now' }))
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
