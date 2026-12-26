// `orca plugin test` runs this with Orca's test kit; the worker is faked.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import type { KnowledgeNotReady, KnowledgeRecord, KnowledgeRecords, KnowledgeSources, RemoteHost, TaskDetail } from './protocol'
import { emptyBot, pairedHosts, pausedBot, pendingBot, remoteHost, unhealthyBot } from './fixtures'
import * as panelModule from './panel'

let panel: TestPanel | undefined
afterEach(() => {
  panelModule.setClockForTest(null)
  return panel?.unmount()
})

test('shows waiting items with wrapping titles, plain statuses and paths only inside details', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].leads![0].snoozed = true
  view.bots[0].leads![0].snoozeUntil = new Date('2026-12-11T08:00:00').getTime()
  view.bots[0].decisions = [{ id: 'example-hash', kind: 'repair', title: 'Review an interaction repair', status: 'delivered', item: 42, snoozeUntil: null }]
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: 'Learning an example language' }))
  assert.ok(panel.find({ text: /snoozed until 2026-12-11/ }))
  assert.ok(panel.find({ text: 'Review an interaction repair' }))
  assert.ok(panel.find({ text: /Repair, delivered, Item 42/ }))
  assert.ok(!panel.find({ text: 'Goal not linked to a chat item' }))
  // File paths are kept out of the main rows until Details is opened.
  assert.ok(!panel.find({ text: /goals\/LEADS\.md/ }))
  assert.ok(!panel.find({ text: /mind\/inbox\/example-hash\.md/ }))
  const leadDetailBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => b.props.tooltip === 'File: goals/LEADS.md')
  assert.ok(leadDetailBtn)
  await panel.press(leadDetailBtn)
  assert.ok(panel.find({ text: 'goals/LEADS.md' }))
  const decisionDetailBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => b.props.tooltip === 'File: mind/inbox/example-hash.md')
  assert.ok(decisionDetailBtn)
  await panel.press(decisionDetailBtn)
  assert.ok(panel.find({ text: 'mind/inbox/example-hash.md' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('shows short version on the bot badge and hides the 64-char hash in tooltip and details', async () => {
  const hash = 'a'.repeat(64)
  const view = structuredClone(pendingBot)
  view.bots[0].version = `1.2.16+${hash}`
  view.bots[0].ordinaryDelivery = { sent: 1, limit: 1, start: '08:00', end: '20:00', timezone: 'UTC' }
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  const verBtn = panel.find({ type: 'Button', text: 'v1.2.16' })
  assert.ok(verBtn)
  assert.equal(verBtn.props.tooltip, `Runtime v1.2.16+${hash}`)
  // Neither the 64-char hash nor the old Ordinary sends jargon appears as visible text before opening details.
  assert.ok(!panel.find({ type: 'KeyValue', label: 'Delivery and runtime' }))
  assert.ok(!panel.find({ text: /Ordinary sends/ }))
  assert.ok(panel.find({ type: 'Collapsible', label: 'Delivery & runtime' }))
  await panel.press(verBtn)
  assert.ok(panel.find({ type: 'KeyValue', label: 'Delivery and runtime' }))
  assert.ok(panel.find({ text: new RegExp(hash) }))
  assert.ok(panel.find({ text: /1 of 1 ordinary post sent today/ }))
  assert.ok(panel.find({ text: /08:00 to 20:00 \(UTC\)/ }))
  assert.deepEqual(panel.errors, [])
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
  panelModule.setClockForTest(() => new Date('2026-12-01T10:00:00').getTime())
  const view = structuredClone(pendingBot)
  view.at = new Date('2026-12-01T10:00:00').getTime()
  view.bots[0].jobs![0].health = { status: 'ok' }
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Badge', text: 'OK' }))
  assert.ok(panel.find({ text: '2 d ago' }))
  assert.ok(!panel.find({ text: /undefined/ }))
  assert.deepEqual(panel.errors, [])
})

test('job health retains relative time, puts full code in tooltip and bounds multiline report summaries', async () => {
  panelModule.setClockForTest(() => new Date('2026-12-04T12:00:00').getTime())
  const view = structuredClone(pendingBot)
  view.at = new Date('2026-12-04T12:00:00').getTime()
  view.bots[0].jobs![0].health = {
    status: 'unread_backlog',
    finished: new Date('2026-12-04T10:00:00').getTime(),
    reason: 'Short outcome. ' + 'A'.repeat(200) + '\n' + 'Long detail. '.repeat(2000) + 'Hidden final detail.'
  }
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Badge', text: 'Waiting on unread backlog' }))
  assert.ok(panel.find({ text: '2 h ago' }))
  assert.ok(panel.find({ text: /Short outcome\./ }))
  assert.ok(!panel.find({ text: /A{97}/ }))
  assert.ok(!panel.find({ text: /Hidden final detail\./ }))
  assert.ok(!panel.find({ text: /Long detail\. Long detail\. Long detail\./ }))
  const dreamBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: unread_backlog'))
  assert.ok(dreamBtn)
  assert.deepEqual(panel.errors, [])
})

test('job health uses its own completion time instead of an older report date', async () => {
  panelModule.setClockForTest(() => new Date('2026-12-04T12:00:00').getTime())
  const view = structuredClone(pendingBot)
  view.at = new Date('2026-12-04T12:00:00').getTime()
  view.bots[0].jobs![0].health = { status: 'ok', reason: 'Updated.', finished: new Date('2026-12-04T10:00:00').getTime() }
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: '2 h ago' }))
  assert.ok(!panel.find({ text: '5 d ago' }))
  const dreamBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('2026-12-04'))
  assert.ok(dreamBtn)
  assert.deepEqual(panel.errors, [])
})

test('shows actual runtime mismatch and incomplete run instead of an old success', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => unhealthyBot } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Callout', label: 'Runtime upgrade needed' }))
  assert.ok(panel.find({ type: 'Callout', label: 'Job model update needs attention' }))
  assert.ok(panel.find({ text: /Installed: 0.4.1. Plugin expects: 1.0.0\+example/ }))
  assert.ok(panel.find({ type: 'Badge', text: 'Missing report' }))
  assert.ok(panel.find({ text: /Automation finished without run_report/ }))
  assert.deepEqual(panel.errors, [])
})

test('groups plugin jobs separately from other automations and loads inline job details', async () => {
  const detailCalls: unknown[] = []
  const host = mockHost({
    requests: {
      'mind.overview': () => pendingBot,
      'mind.task.details': (input: { bot: string; id: string }) => {
        detailCalls.push(input)
        return {
          job: pendingBot.bots[0].jobs![0],
          health: { status: 'ok', reason: 'Updated portrait.' },
          historyAvailable: true,
          historyLabel: 'Newest available Orca runs (up to 20)',
          historyError: null,
          history: [{ id: 'run-1', status: 'completed', at: Date.now() - 7_200_000, finishedAt: null, error: null }],
          decisions: [],
          grants: [],
          scope: 'This bot on this host. Read-only details; no approval or action is granted.'
        }
      }
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: 'Background mind jobs' }))
  assert.ok(panel.find({ text: 'Dream' }))
  assert.ok(panel.find({ text: 'Skill review' }))
  assert.ok(panel.find({ text: 'Goal check-in: learn-swift-6' }))
  // No raw "Task details: orca-goals: ..." stack at the bottom.
  assert.ok(!panel.find({ text: /^Task details:/ }))
  // External automation is separated into its own collapsed section.
  assert.ok(panel.find({ type: 'Collapsible', label: 'Other automations (1)' }))
  assert.ok(!panel.find({ type: 'Table', label: 'Other automations' }))
  await panel.toggle({ type: 'Collapsible', label: 'Other automations (1)' })
  assert.ok(panel.find({ type: 'Table', label: 'Other automations' }))
  assert.ok(panel.find({ text: /Weekly tidy/ }))
  // Opening a job's Details loads mind.task.details inline.
  const dreamDetailBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: ok'))
  assert.ok(dreamDetailBtn)
  await panel.press(dreamDetailBtn)
  assert.deepEqual(detailCalls, [{ bot: 'Testbot', id: 'auto-1' }])
  assert.ok(panel.find({ text: /Newest available Orca runs/ }))
  assert.ok(panel.find({ text: /Updated portrait\./ }))
  assert.deepEqual(panel.errors, [])
})

test('shows compact host line and info hint without repeating the host name', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Heading', text: 'Background mind' }))
  assert.ok(panel.find({ type: 'Badge', text: '2 awaiting' }))
  assert.ok(panel.find({ text: /Host: this host\. Shows this host's bots, not the open chat\./ }))
  assert.ok(!panel.find({ type: 'Select', label: 'Host' }))
  // Pressing the info icon toggles the full explanation callout.
  const infoBtn = panel.find({ type: 'IconButton', label: 'About host selection' })
  assert.ok(infoBtn)
  assert.match(String(infoBtn.props.tooltip), /Orca does not tell plugins which chat is open/)
  await panel.press(infoBtn)
  assert.ok(panel.find({ type: 'Callout', label: 'Host selection' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('an empty host explains enrollment without implying the open chat is selected', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => ({ bots: [], awaiting: 0, at: 0 }) } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'EmptyState', label: 'No enrolled bots on this host' }))
  assert.ok(panel.find({ type: 'Badge', text: '0 awaiting' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('configured but unenrolled bots show the host enrollment guidance and keep their section', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => emptyBot } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'EmptyState', label: 'No enrolled bots on this host' }))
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
        current = { ...pausedBot, bots: pausedBot.bots.map(b => (b.bot === input.bot ? { ...b, paused: input.paused } : b)) }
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

test('Run now menu opens Dream, Study and Skill review and runs the chosen job', async () => {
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
  // Only Run now and Pause appear at rest; job buttons open from Run now.
  assert.ok(panel.find({ type: 'Button', text: 'Run now' }))
  assert.ok(!panel.find({ type: 'Button', text: 'Skill review' }))
  await panel.press({ type: 'Button', text: 'Run now' })
  assert.ok(panel.find({ type: 'Button', text: 'Dream' }))
  assert.ok(panel.find({ type: 'Button', text: 'Study' }))
  assert.ok(panel.find({ type: 'Button', text: 'Skill review' }))
  await panel.press({ type: 'Button', text: 'Skill review' })
  assert.deepEqual(calls, [{ bot: 'Testbot', job: 'skill-review' }])
  assert.ok(panel.find({ text: /Skill review started for Testbot/ }))
  assert.ok(!panel.find({ type: 'Button', text: 'Skill review' }))
})

test('a goal check-in row shows its own failed status alongside a healthy dream job', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Badge', text: 'Failed' }))
  assert.ok(panel.find({ type: 'Badge', text: 'OK' }))
  assert.deepEqual(panel.errors, [])
})

test('missing delivery automation has actionable setup warning even with a current runtime', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].runtimeCompatible = true
  view.bots[0].deliveryJobMissing = true
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ type: 'Callout', label: 'Decision delivery needs setup' }))
  assert.ok(panel.find({ text: /Press Apply settings to add/ }))
})

test('each bot shows whether it is enrolled and whether Knowledge is on', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].knowledge = 'on'
  view.bots.push({ ...structuredClone(emptyBot.bots[0]), bot: 'Otherbot', knowledge: 'missing' })
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ type: 'Badge', text: 'Running' }))
  assert.ok(panel.find({ type: 'Badge', text: 'Knowledge on' }))
  assert.ok(panel.find({ type: 'Badge', text: 'Not enrolled' }))
  assert.ok(panel.find({ type: 'Badge', text: 'Knowledge off' }))
  assert.ok(panel.find({ text: /enrolls automatically because it is in your Bots setting/ }))
  assert.ok(!panel.find({ type: 'Callout', label: 'Settings saved, not applied yet' }))
  assert.deepEqual(panel.errors, [])
})

test('settings saved but not applied yet say so, and say when they are applying', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].settingsPending = true
  view.bots[0].applyError = 'synthetic CLI failure'
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ type: 'Callout', label: 'Settings saved, not applied yet' }))
  assert.ok(panel.find({ text: /Testbot: they apply automatically in a moment, or press Apply settings\. Last try failed: Testbot: synthetic CLI failure/ }))
  assert.ok(panel.find({ type: 'Badge', text: 'Settings not applied yet' }))
  panel.unmount()
  const applying = { ...structuredClone(view), applying: true }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => applying } }) })
  assert.ok(panel.find({ text: /Testbot: applying now\./ }))
  assert.deepEqual(panel.errors, [])
})

test('Apply settings runs the apply and shows what changed in plain words', async () => {
  let calls = 0
  let current = structuredClone(emptyBot)
  current.bots[0].settingsPending = true
  const host = mockHost({
    requests: {
      'mind.overview': () => current,
      'mind.apply': () => {
        calls++
        current = structuredClone(pendingBot)
        current.bots[0].knowledge = 'on'
        return { ok: true, summary: 'Testbot: enrolled, Knowledge turned on, 7 jobs added.' }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ type: 'Button', text: 'Apply settings' })
  assert.equal(calls, 1)
  assert.ok(panel.find({ text: 'Settings applied. Testbot: enrolled, Knowledge turned on, 7 jobs added.' }))
  assert.ok(panel.find({ type: 'Badge', text: 'Knowledge on' }))
  assert.ok(!panel.find({ type: 'Callout', label: 'Settings saved, not applied yet' }))
  assert.deepEqual(panel.errors, [])
})

test('a failed apply and an unreadable setting are shown as errors, not success', async () => {
  const view = { ...structuredClone(pendingBot), settingsError: 'settings unavailable: bad bot list: a number, not text' }
  const host = mockHost({
    requests: {
      'mind.overview': () => view,
      'mind.apply': () => ({ ok: false, summary: 'Settings unavailable (bad bot list: a number, not text); nothing changed.' })
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Callout', label: 'Settings could not be read' }))
  assert.ok(panel.find({ text: /Nothing was applied/ }))
  await panel.press({ type: 'Button', text: 'Apply settings' })
  assert.ok(panel.find({ text: /^Failed: Settings unavailable .*nothing changed\.$/ }))
  assert.deepEqual(panel.errors, [])
})

test('an automatic apply shows its result, and an unenrolled bot explains how to enroll it again', async () => {
  const view = structuredClone(emptyBot)
  view.bots[0].settingsPending = true
  view.bots[0].applyHeld = true
  view.lastApply = { ok: true, at: 1, manual: false, summary: 'Otherbot: Knowledge turned on.' }
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ type: 'Callout', label: 'Settings applied automatically' }))
  assert.ok(panel.find({ text: 'Otherbot: Knowledge turned on.' }))
  assert.ok(panel.find({ text: /You unenrolled this bot/ }))
  assert.ok(!panel.find({ type: 'Callout', label: 'Settings saved, not applied yet' }))
  assert.deepEqual(panel.errors, [])
})

test('goals table uses plain item labels and clear status wording', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].goals![0].status = 'paused'
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ type: 'Table', label: 'Goals' }))
  assert.ok(panel.find({ text: /Item 12/ }))
  assert.ok(panel.find({ text: /No setup review/ }))
  assert.ok(panel.find({ text: /Paused, schedule saved/ }))
  assert.ok(!panel.find({ text: /#12/ }))
})

test('goal rows show hierarchy, open child goals, completion and mute state', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].goals = [
    { slug: 'parent', title: 'Parent goal', kind: 'project', status: 'closed', item: '1', itemStatus: null, checkpoint: null, completion: { outcome: 'Delivered.', at: '2026-12-05' }, openChildren: [{ slug: 'child', title: 'Child goal', status: 'active' }] },
    { slug: 'child', title: 'Child goal', kind: 'project', status: 'active', item: '2', itemStatus: null, checkpoint: null, parent: 'parent', muted: true, checkin: 'FREQ=DAILY;BYHOUR=9' },
  ]
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /open child goals: Child goal \(active\)/ }))
  assert.ok(panel.find({ text: /Child goal \(child of parent\)/ }))
  assert.ok(panel.find({ text: /Completed/ }))
  assert.ok(panel.find({ text: /Active, check-ins on, muted/ }))
  assert.deepEqual(panel.errors, [])
})

test('completed goals without unfinished children are collapsed and global leads stay independent', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].goals = [
    { slug: 'done', title: 'Finished goal', kind: 'project', status: 'closed', item: '1', itemStatus: null, checkpoint: null, completion: { outcome: 'Delivered.', at: '2026-12-05' } },
  ]
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Collapsible', label: 'Completed goals (1)' }))
  assert.ok(!panel.find({ text: /returns to the global inbox/ }))
  assert.deepEqual(panel.errors, [])
})

test('rendering a Feed is not an impression; opening while visible records views, and paths stay in details', async () => {
  const view = structuredClone(pendingBot)
  const page = { cards: [{ id: 'example-card', kind: 'idea', title: 'An example idea', text: 'Why now: cited example. Expected value: discussion.', at: view.at, status: 'pending', path: 'mind/ideas/example-card.md' }], next_offset: null, retained: 1 }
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
  assert.ok(!panel.find({ text: 'mind/ideas/example-card.md' }))
  const cardDetailBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => b.props.tooltip === 'File: mind/ideas/example-card.md')
  assert.ok(cardDetailBtn)
  await panel.press(cardDetailBtn)
  assert.ok(panel.find({ text: 'mind/ideas/example-card.md' }))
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
  await panel.press({ type: 'Button', text: 'Run now' })
  await panel.press({ type: 'Button', text: 'Skill review' })
  assert.ok(panel.find({ text: /In-flight runs could not be checked/ }))
})

test('offers paired servers in one host picker without repeating the host name or reading them until picked', async () => {
  let remoteReads = 0
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => { remoteReads++; return remoteHost } } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Heading', text: 'Background mind' }))
  assert.ok(panel.find({ type: 'Badge', text: '2 awaiting' }))
  assert.ok(panel.find({ type: 'Select', label: 'Host' }))
  assert.ok(panel.find({ text: 'Shows the selected host, not the open chat.' }))
  assert.equal(remoteReads, 0)
  assert.deepEqual(panel.errors, [])
})

test('a picked paired server shows its jobs and items read-only, and switching back restores this computer', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': (input: { environment: string }) => { assert.equal(input.environment, 'example-server'); return remoteHost } } })
  panel = await mount(panelModule, { host })
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  assert.ok(panel.find({ text: /Read-only view from Example Server/ }))
  assert.ok(panel.find({ type: 'ListItem', label: 'Review an example lead' }))
  assert.ok(panel.find({ text: /Item 7/ }))
  assert.ok(panel.find({ text: /Reviewed one example chunk/ }))
  assert.ok(!panel.find({ type: 'Button', text: 'Run now' }))
  assert.ok(!panel.find({ text: 'Learning an example language' }))
  await panel.select({ type: 'Select', label: 'Host' }, 'local')
  assert.ok(panel.find({ text: 'Learning an example language' }))
  assert.deepEqual(panel.errors, [])
})

test('an unreadable paired server says so instead of showing this computer', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => { throw new Error('Offline Server is not reachable') } } })
  panel = await mount(panelModule, { host })
  await panel.select({ type: 'Select', label: 'Host' }, 'offline-server')
  assert.ok(panel.find({ type: 'Callout', label: 'Could not read Offline Server' }))
  assert.ok(!panel.find({ text: 'Learning an example language' }))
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
  await panel.press({ type: 'Button', text: 'Run now' })
  await panel.press({ type: 'Button', text: 'Dream' })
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
    assert.ok(panel.find({ text: new RegExp(`Read-only view from Server ${environment}`) }), environment)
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
  assert.ok(panel.find({ text: 'Learning an example language' }), 'the local overview stays usable')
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

test('renders cleanly in both light and dark themes with zero errors or warnings', async () => {
  for (const theme of ['light', 'dark'] as const) {
    const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts } })
    panel = await mount(panelModule, { host, theme })
    assert.ok(panel.find({ type: 'Heading', text: 'Background mind' }), theme)
    assert.deepEqual(panel.errors, [], theme)
    assert.deepEqual(panel.warnings, [], theme)
    assert.deepEqual(panel.refusals, [], theme)
    await panel.unmount()
    panel = undefined
  }
})

test('relative times recalculate against the current clock when returning to a cached paired host or reopening', async () => {
  let now = new Date('2026-12-01T10:00:00Z').getTime()
  panelModule.setClockForTest(() => now)
  const localView = structuredClone(pendingBot)
  localView.at = now
  localView.bots[0].jobs![0].health = { status: 'ok', finished: now - 3_600_000 }
  const remote = structuredClone(remoteHost)
  remote.at = now
  remote.bots[0].jobs[0].nextRun = now + 2 * 3_600_000
  let remoteReads = 0
  const host = mockHost({
    requests: {
      'mind.overview': () => localView,
      'mind.hosts': () => pairedHosts,
      'mind.remote': () => { remoteReads++; return remote }
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: '1 h ago' }))
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  assert.equal(remoteReads, 1)
  assert.ok(panel.find({ text: /in 2 h/ }))
  // Switch back to local, advance clock by 24h, return to the cached remote host without re-fetching.
  await panel.select({ type: 'Select', label: 'Host' }, 'local')
  now += 24 * 3_600_000
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  assert.equal(remoteReads, 1, 'uses cached remote view')
  assert.ok(panel.find({ text: /22 h ago/ }))
  assert.ok(!panel.find({ text: /in 2 h/ }))
  // Hiding and showing the local panel refreshes local relative times against the current clock too.
  await panel.select({ type: 'Select', label: 'Host' }, 'local')
  await panel.setVisible(false)
  now += 2 * 3_600_000
  await panel.setVisible(true)
  assert.ok(panel.find({ text: '1 d ago' }))
  assert.deepEqual(panel.errors, [])
})

test('unavailable history does not claim there are no recorded runs, while available empty history does', async () => {
  let available = false
  const host = mockHost({
    requests: {
      'mind.overview': () => pendingBot,
      'mind.task.details': () => ({
        job: pendingBot.bots[0].jobs![0],
        health: { status: 'ok' },
        historyAvailable: available,
        historyLabel: available ? 'Newest available Orca runs (up to 20)' : 'Orca history unavailable; local contract evidence only',
        historyError: available ? null : 'History endpoint unavailable',
        history: [],
        decisions: [],
        grants: [],
        scope: 'This bot on this host.'
      })
    }
  })
  panel = await mount(panelModule, { host })
  const dreamDetailBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: ok'))
  assert.ok(dreamDetailBtn)
  await panel.press(dreamDetailBtn)
  assert.ok(panel.find({ text: /Orca history unavailable/ }))
  assert.ok(!panel.find({ text: 'No recorded Orca runs.' }))
  // Re-open with historyAvailable: true and empty runs.
  available = true
  await panel.press({ type: 'Button', text: 'Hide' })
  await panel.press(panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: ok'))!)
  assert.ok(panel.find({ text: 'No recorded Orca runs.' }))
  assert.deepEqual(panel.errors, [])
})

test('job details failure clears loading state, shows inline error with retry, and succeeds on retry', async () => {
  let fail = true
  const host = mockHost({
    requests: {
      'mind.overview': () => pendingBot,
      'mind.task.details': () => {
        if (fail) throw new Error('worker timed out')
        return {
          job: pendingBot.bots[0].jobs![0],
          health: { status: 'ok', reason: 'Recovered.' },
          historyAvailable: true,
          historyLabel: 'Newest available Orca runs (up to 20)',
          historyError: null,
          history: [],
          decisions: [],
          grants: [],
          scope: 'This bot on this host.'
        }
      }
    }
  })
  panel = await mount(panelModule, { host })
  const dreamDetailBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: ok'))
  assert.ok(dreamDetailBtn)
  await panel.press(dreamDetailBtn)
  assert.ok(!panel.find({ text: /Loading run history/ }))
  const errCallout = panel.find({ type: 'Callout', label: 'Could not load job details' })
  assert.ok(errCallout)
  assert.equal(errCallout.props.tone, 'danger')
  assert.ok(panel.find({ text: /worker timed out/ }))
  assert.ok(!panel.findAll({ type: 'Callout' }).some(c => c.props.tone === 'success'))
  fail = false
  const retryBtn = panel.findAll({ type: 'Button', text: 'Retry' }).find(b => b.props.tooltip === 'Retry loading job details')
  assert.ok(retryBtn)
  await panel.press(retryBtn)
  assert.ok(!panel.find({ type: 'Callout', label: 'Could not load job details' }))
  assert.ok(panel.find({ text: 'Recovered.' }))
  assert.deepEqual(panel.errors, [])
})

test('expanded job details preserve full multiline health notes and exact next-run timestamp', async () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  panelModule.setClockForTest(() => now)
  const fullReason = 'First line error summary. ' + 'X'.repeat(260) + '\nSecond line remediation: run Enroll or reconcile bots.'
  const view = structuredClone(pendingBot)
  view.bots[0].jobs![0].nextRun = '2026-12-09T16:00:40'
  view.bots[0].jobs![0].health = { status: 'source_failure', finished: now - 3_600_000, reason: fullReason }
  view.bots[0].jobs![1].nextRun = null
  const host = mockHost({
    requests: {
      'mind.overview': () => view,
      'mind.task.details': (input: { id: string }) => ({
        job: view.bots[0].jobs!.find(j => j.id === input.id)!,
        health: input.id === 'auto-1' ? { status: 'source_failure', finished: now - 3_600_000, reason: fullReason } : null,
        historyAvailable: true,
        historyLabel: 'Newest available Orca runs (up to 20)',
        historyError: null,
        history: [],
        decisions: [],
        grants: [],
        scope: 'This bot on this host.'
      })
    }
  })
  panel = await mount(panelModule, { host })
  // Collapsed row keeps bounded preview without line 2.
  assert.ok(!panel.find({ text: /Second line remediation/ }))
  // Expanding Dream details shows full multiline reason and exact next-run timestamp (not "just now").
  const dreamBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: source_failure'))
  assert.ok(dreamBtn)
  await panel.press(dreamBtn)
  assert.ok(panel.find({ text: /Second line remediation: run Enroll or reconcile bots\./ }))
  assert.ok(panel.find({ text: /2026-12-09 16:00:40 \(in <1 m\)/ }))
  assert.ok(!panel.find({ text: /just now/ }))
  // Missing nextRun says Unavailable rather than Not scheduled.
  const studyBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('No runs recorded yet.'))
  assert.ok(studyBtn)
  await panel.press(studyBtn)
  assert.ok(panel.find({ text: /Unavailable/ }))
  assert.ok(!panel.find({ text: /Not scheduled/ }))
  assert.deepEqual(panel.errors, [])
})

test('paused ordinary delivery preserves today sent count and scopes wording to ordinary posts', async () => {
  const view = structuredClone(pendingBot)
  view.bots[0].ordinaryDelivery = { sent: 1, limit: 0, start: '08:00', end: '20:00', timezone: 'UTC' }
  const host = mockHost({ requests: { 'mind.overview': () => view } })
  panel = await mount(panelModule, { host })
  const section = panel.find({ type: 'Collapsible', label: 'Delivery & runtime' })
  assert.ok(section)
  assert.equal(section.props.description, 'Ordinary posts paused (1 sent today)')
  await panel.toggle(section)
  assert.ok(panel.find({ text: /1 ordinary post sent today; daily limit is 0 \(retirement questions and approvals still work\)/ }))
  assert.ok(!panel.find({ text: /0 of 0/ }))
  assert.ok(!panel.find({ text: /Proactive messages paused/ }))
  assert.deepEqual(panel.errors, [])
})

test('loaded task detail is treated as an authoritative snapshot without mixing stale overview fields', async () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  panelModule.setClockForTest(() => now)
  const view = structuredClone(pendingBot)
  view.bots[0].jobs![0].nextRun = '2026-12-09T18:00:00'
  view.bots[0].jobs![0].health = { status: 'source_failure', finished: now - 3_600_000, reason: 'Old failure remediation.' }
  const host = mockHost({
    requests: {
      'mind.overview': () => view,
      'mind.task.details': () => ({
        job: { ...view.bots[0].jobs![0], nextRun: null },
        health: { status: 'ok' },
        historyAvailable: true,
        historyLabel: 'Newest available Orca runs (up to 20)',
        historyError: null,
        history: [],
        decisions: [],
        grants: [],
        scope: 'This bot on this host.'
      })
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Badge', text: 'Source error' }))
  assert.ok(panel.find({ text: 'Old failure remediation.' }))
  const dreamBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: source_failure'))
  assert.ok(dreamBtn)
  await panel.press(dreamBtn)
  // Both the expanded row badge/preview and detail view reflect the authoritative detail response, clearing the stale failure.
  assert.ok(panel.find({ type: 'Badge', text: 'OK' }))
  assert.ok(!panel.find({ type: 'Badge', text: 'Source error' }))
  assert.ok(!panel.find({ text: /Old failure remediation\./ }))
  const detailKv = panel.find({ type: 'KeyValue', label: 'Dream details' })
  assert.ok(detailKv)
  assert.match(detailKv.text, /Unavailable/)
  assert.ok(!detailKv.text.includes('2026-12-09 18:00'))
  assert.ok(!panel.find({ text: 'Health note' }))
  assert.deepEqual(panel.errors, [])
})

test('reopening job details clears stale cached data while refreshing and on reload failure', async () => {
  let attempt = 0
  let rejectSecond: ((err: Error) => void) | null = null
  const host = mockHost({
    requests: {
      'mind.overview': () => pendingBot,
      'mind.task.details': () => {
        attempt++
        if (attempt === 1) {
          return {
            job: pendingBot.bots[0].jobs![0],
            health: { status: 'ok', reason: 'First snapshot.' },
            historyAvailable: true,
            historyLabel: 'Newest available Orca runs (up to 20)',
            historyError: null,
            history: [{ id: 'run-old', status: 'failed', at: new Date('2026-12-09T10:00:00').getTime(), finishedAt: null, error: 'Stale error from first read' }],
            decisions: [{ id: 'd1', kind: 'repair', status: 'pending', item: 77 }],
            grants: [],
            scope: 'This bot on this host.'
          }
        }
        if (attempt === 2) {
          return new Promise((_, reject) => { rejectSecond = reject })
        }
        return {
          job: pendingBot.bots[0].jobs![0],
          health: { status: 'ok', reason: 'Fresh snapshot.' },
          historyAvailable: true,
          historyLabel: 'Newest available Orca runs (up to 20)',
          historyError: null,
          history: [{ id: 'run-new', status: 'completed', at: new Date('2026-12-09T14:00:00').getTime(), finishedAt: null, error: null }],
          decisions: [],
          grants: [],
          scope: 'This bot on this host.'
        }
      }
    }
  })
  panel = await mount(panelModule, { host })
  const findDreamBtn = () => panel!.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: ok'))!
  await panel.press(findDreamBtn())
  assert.ok(panel.find({ text: /Stale error from first read/ }))
  assert.ok(panel.find({ text: /Item 77/ }))
  // Close and reopen: stale cached history/decisions must be cleared immediately while loading.
  await panel.press({ type: 'Button', text: 'Hide' })
  const reopen = panel.press(findDreamBtn())
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(panel.find({ text: /Loading run history/ }))
  assert.ok(!panel.find({ text: /Stale error from first read/ }))
  assert.ok(!panel.find({ text: /Item 77/ }))
  // Fail the reload: error + Retry show, and stale data remains absent.
  rejectSecond!(new Error('reload timed out'))
  await reopen
  assert.ok(!panel.find({ text: /Loading run history/ }))
  assert.ok(panel.find({ type: 'Callout', label: 'Could not load job details' }))
  assert.ok(panel.find({ text: /reload timed out/ }))
  assert.ok(!panel.find({ text: /Stale error from first read/ }))
  assert.ok(!panel.find({ text: /Item 77/ }))
  // Retry succeeds with fresh snapshot.
  const retryBtn = panel.findAll({ type: 'Button', text: 'Retry' }).find(b => b.props.tooltip === 'Retry loading job details')!
  await panel.press(retryBtn)
  assert.ok(panel.find({ text: 'Fresh snapshot.' }))
  assert.deepEqual(panel.errors, [])
})

test('preserves exact timestamps alongside relative labels in local history and paired-host jobs, and labels missing run status as Unknown', async () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  panelModule.setClockForTest(() => now)
  const localRunAt = new Date('2026-12-09T14:15:00').getTime()
  const remoteNext = new Date('2026-12-09T18:30:00').getTime()
  const remoteLast = new Date('2026-12-09T13:45:00').getTime()
  const remote = structuredClone(remoteHost)
  remote.at = now
  remote.bots[0].jobs[0].nextRun = remoteNext
  remote.bots[0].jobs[0].lastRun = { status: 'completed', at: remoteLast, summary: null, error: null }
  remote.bots[0].jobs[1].lastRun = { status: '', at: remoteLast, summary: 'Checked one chunk.', error: null }
  const host = mockHost({
    requests: {
      'mind.overview': () => pendingBot,
      'mind.hosts': () => pairedHosts,
      'mind.remote': () => remote,
      'mind.task.details': () => ({
        job: pendingBot.bots[0].jobs![0],
        health: { status: 'ok' },
        historyAvailable: true,
        historyLabel: 'Newest available Orca runs (up to 20)',
        historyError: null,
        history: [{ id: 'run-unknown', status: null, at: localRunAt, finishedAt: null, error: null }],
        decisions: [],
        grants: [],
        scope: 'This bot on this host.'
      })
    }
  })
  panel = await mount(panelModule, { host })
  const dreamBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: ok'))!
  await panel.press(dreamBtn)
  // Local history entry keeps exact HH:MM + relative time and renders null status as Unknown (not Not run yet).
  const runRow = panel.find({ type: 'Text', text: /2026-12-09 14:15/ })
  assert.ok(runRow)
  assert.equal(runRow.text, '2026-12-09 14:15 (1 h ago): Unknown')
  assert.ok(!panel.find({ type: 'Text', text: /2026-12-09 14:15.*Not run yet/ }))
  // Paired-host table preserves exact timestamps alongside relative labels and renders blank status as Unknown.
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  const remoteTable = panel.find({ type: 'Table', label: 'Background mind jobs' })
  assert.ok(remoteTable)
  assert.match(remoteTable.text, /2026-12-09 18:30 \(in 3 h\)/)
  assert.match(remoteTable.text, /OK, 2026-12-09 13:45 \(2 h ago\)/)
  assert.match(remoteTable.text, /Unknown, 2026-12-09 13:45 \(2 h ago\)/)
  assert.ok(!remoteTable.text.includes('Not run yet'))
  const summaryCollapsible = panel.find({ type: 'Collapsible', label: 'Last Relationships run' })
  assert.ok(summaryCollapsible)
  assert.equal(summaryCollapsible.props.description, '2026-12-09 13:45 (2 h ago)')
  assert.deepEqual(panel.errors, [])
})
test('an overview refresh reloads open job details, and a late reply from before it is ignored', async () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  panelModule.setClockForTest(() => now)
  let current = structuredClone(pendingBot)
  current.bots[0].jobs![0].health = { status: 'ok', finished: now - 3_600_000, reason: 'Before pause.' }
  let detailCalls = 0
  const stale: { resolve?: (detail: TaskDetail) => void } = {}
  const detail = (reason: string, job = current.bots[0].jobs![0]): TaskDetail => ({
    job,
    health: { ...job.health, status: job.health?.status ?? 'unknown', reason },
    historyAvailable: true,
    historyLabel: 'Newest available Orca runs (up to 20)',
    historyError: null,
    history: [],
    decisions: [],
    grants: [],
    scope: 'This bot on this host.'
  })
  const host = mockHost({
    requests: {
      'mind.overview': () => current,
      'mind.pause': (input: { bot: string; paused: boolean }) => {
        current = structuredClone(current)
        current.bots[0].paused = input.paused
        current.bots[0].jobs = current.bots[0].jobs!.map(j => (j.ours ? { ...j, enabled: !input.paused } : j))
        return { paused: input.paused, automations: 4 }
      },
      'mind.task.details': () => {
        detailCalls++
        if (detailCalls === 1) return detail('Before pause.')
        // The reload after Pause answers only after the next refresh began.
        if (detailCalls === 2) return new Promise<TaskDetail>(resolve => { stale.resolve = resolve })
        return detail(current.bots[0].jobs![0].health!.reason as string)
      }
    }
  })
  const mounted = await mount(panelModule, { host })
  panel = mounted
  const dreamBtn = mounted.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('Status code: ok'))!
  await mounted.press(dreamBtn)
  assert.equal(detailCalls, 1)
  assert.ok(mounted.find({ text: 'Before pause.' }))
  assert.ok(!mounted.find({ type: 'Badge', text: 'Off' }))
  // Pausing refreshes the overview: the cached enabled snapshot is dropped
  // and the open details reload.
  // Wait for state, not for a fixed number of ticks: the harness schedules
  // renders differently from plain node.
  const settle = async (ready: () => boolean) => {
    for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 1))
    assert.ok(ready())
  }
  const pauseAction = mounted.press({ role: 'button', text: 'Pause' })
  await settle(() => detailCalls === 2 && !!mounted.find({ type: 'Badge', text: 'Off' }))
  current = structuredClone(current)
  current.bots[0].jobs![0].health = { status: 'failed_run', finished: now - 600_000, reason: 'Fresh failure after refresh.' }
  const refresh = mounted.press({ type: 'IconButton', label: 'Refresh' })
  await settle(() => detailCalls === 3)
  assert.ok(stale.resolve)
  stale.resolve(detail('Stale reply from before the refresh.', { ...current.bots[0].jobs![0], enabled: true }))
  await refresh
  await pauseAction
  await settle(() => !!mounted.find({ text: 'Fresh failure after refresh.' }))
  assert.ok(mounted.find({ type: 'Badge', text: 'Failed' }))
  assert.ok(mounted.find({ type: 'Badge', text: 'Off' }))
  assert.ok(mounted.find({ text: 'Fresh failure after refresh.' }))
  assert.ok(!mounted.find({ text: /Stale reply/ }))
  assert.deepEqual(mounted.errors, [])
})

test('a bot waiting out a failed or held apply shows the retry time, not applying now', async () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  panelModule.setClockForTest(() => now)
  const view = { ...structuredClone(pendingBot), applying: true }
  view.bots[0].settingsPending = true
  view.bots[0].applyWaiting = 'Dream is not created while launch updates are held.'
  view.bots[0].applyRetryAt = now + 7 * 60_000
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ type: 'Callout', label: 'Settings saved, not applied yet' }))
  assert.ok(panel.find({ text: /Testbot: Waiting: Dream is not created while launch updates are held\. Automatic retry in about 7 min, or press Apply settings\./ }))
  assert.ok(!panel.find({ text: /applying now/ }))
  panel.unmount()
  delete view.bots[0].applyWaiting
  view.bots[0].applyError = 'synthetic CLI failure'
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ text: /Testbot: Last try failed: synthetic CLI failure Automatic retry in about 7 min/ }))
  assert.deepEqual(panel.errors, [])
})

test('a bot whose home does not resolve still shows its failed apply and retry', async () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  panelModule.setClockForTest(() => now)
  const view = structuredClone(pendingBot)
  view.bots.push({ bot: 'Ghostbot', ok: false, error: 'No bot home matches Ghostbot.', settingsPending: true, applyError: 'No bot home matches Ghostbot.', applyRetryAt: now + 5 * 60_000 } as any)
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => view } }) })
  assert.ok(panel.find({ type: 'Callout', label: 'Settings saved, not applied yet', text: /Ghostbot: Last try failed: No bot home matches Ghostbot\. Automatic retry in about 5 min/ }))
  assert.deepEqual(panel.errors, [])
})

test('expanding a report-only job keeps its report as the run evidence', async () => {
  const now = new Date('2026-12-09T16:00:00').getTime()
  panelModule.setClockForTest(() => now)
  const view = structuredClone(pendingBot)
  view.bots[0].jobs![0] = {
    ...view.bots[0].jobs![0],
    health: null,
    lastRun: { date: '2026-12-07', status: 'ok', file: 'mind/reports/2026-12-07-dream.md' }
  }
  view.bots[0].jobs = [view.bots[0].jobs![0]]
  const host = mockHost({
    requests: {
      'mind.overview': () => view,
      'mind.task.details': () => ({
        job: { ...view.bots[0].jobs![0], lastRun: undefined },
        health: null,
        historyAvailable: false,
        historyLabel: 'Orca history unavailable; local contract evidence only',
        historyError: null,
        history: [],
        decisions: [],
        grants: [],
        scope: 'This bot on this host.'
      })
    }
  })
  panel = await mount(panelModule, { host })
  const dreamBtn = panel.findAll({ type: 'Button', text: 'Details' }).find(b => typeof b.props.tooltip === 'string' && b.props.tooltip.includes('report only'))!
  assert.ok(dreamBtn)
  await panel.press(dreamBtn)
  assert.ok(panel.find({ type: 'Button', text: 'Hide' }))
  assert.ok(panel.find({ type: 'Badge', text: 'OK' }))
  assert.ok(!panel.find({ type: 'Badge', text: 'Not run yet' }))
  const dreamKv = panel.find({ type: 'KeyValue', label: 'Dream details' })
  assert.ok(dreamKv)
  assert.match(dreamKv.text, /ok \(2026-12-07, report only\)/)
  assert.deepEqual(panel.errors, [])
})

// --- Knowledge review (PR-E1): read-only, plain text, every state ---------

const K_ID = '11111111-1111-4111-8111-111111111111'
const K_SRC = '22222222-2222-4222-8222-222222222222'
const kExcluded = (section: string) => kBasis({ state: 'ready', view: 'record', generation: 5, closed: false, section, id: K_ID, excluded: true, reason: 'excluded by the owner' })
// The basis a server would send for these facts (the provider is fixed).
const kBasis = <T extends { generation: number; closed: boolean; unfinished?: string[] }>(x: T): T & { basis: string } => ({ basis: `g${x.generation}:${x.closed ? 1 : 0}:${(x.unfinished ?? []).join(',')}`, ...x })
const kRecords = (over: Partial<KnowledgeRecords> = {}): KnowledgeRecords => kBasis({
  state: 'ready', view: 'records', generation: 4, closed: false, list: 'current', offset: 0, total: 1, excluded_total: 1, next_offset: null,
  records: [{ id: K_ID, title: 'Weekly review moves to Thursday', kind: 'claim', claim_kind: 'decision', revision: 2, updated_at: '2026-12-08T12:05:00.000Z', event_date: '2026-12-08', state: 'corrected' }],
  ...over,
})
const kRecord = (section: 'record' | 'evidence' | 'history', over: Partial<KnowledgeRecord> = {}): KnowledgeRecord => {
  const head = { state: 'ready' as const, view: 'record' as const, generation: 4, closed: false, section, id: K_ID, revision: 2, hash: 'h2' }
  return kBasis(kRecordRaw(section, head, over))
}
const kRecordRaw = (section: 'record' | 'evidence' | 'history', head: any, over: Partial<KnowledgeRecord>): any => {
  if (section === 'record') return { ...head, kind: 'claim', claim_kind: 'decision', title: 'Weekly review moves to Thursday', author: 'owner', updated_at: '2026-12-08T12:05:00.000Z', corrected: { item: 7, event: 'e1', at: '2026-12-08T12:05:00.000Z' }, body: 'See [this](https://example.test/x) <b>now</b>', offset: 0, total_chars: 40, next_offset: null, ...over }
  if (section === 'evidence') return { ...head, offset: 0, total: 2, next_offset: null, passages: [
    { index: 0, source_id: K_SRC, source_hash: 'a'.repeat(64), start_line: 2, end_line: 2, text: 'We moved the weekly review.', source_title: 'Synthetic chat note' },
    { index: 1, source_id: K_SRC, source_hash: 'b'.repeat(64), start_line: 1, end_line: 1, text: null, withheld: 'local_only source; text is not shown' },
  ], ...over }
  return { ...head, offset: 0, total: 2, next_offset: null, history: [{ revision: 1, at: '2026-12-08T12:00:00.000Z', author: 'bot' }, { revision: 2, at: '2026-12-08T12:05:00.000Z', author: 'owner' }], ...over }
}
const kSources = (over: Partial<KnowledgeSources> = {}): KnowledgeSources => kBasis({
  state: 'ready', view: 'sources', generation: 4, closed: false, offset: 0, total: 2, next_offset: null,
  sources: [
    { id: K_SRC, kind: 'text', exposure: 'agent_readable', this_provider: true, complete: true, captured_at: '2026-12-08T12:00:00.000Z', lines: 4, bytes: 120 },
    { id: '33333333-3333-4333-8333-333333333333', kind: 'url', exposure: 'local_only', this_provider: true, complete: false, truncated: true, captured_at: '2026-12-07T09:00:00.000Z', lines: 900, bytes: 50000 },
  ],
  grants_offset: 0, grants_total: 3, grants_next_offset: null,
  grants: [
    { id: 'g1', kind: 'url', resource: 'https://docs.example.test/a/', exposure: 'local_only', this_provider: true, upkeep: false, approved_at: '2026-12-01T00:00:00.000Z', expires_at: '2026-12-31T00:00:00.000Z', state: 'active' },
    { id: 'g2', kind: 'chat', resource: 'chat-0002', exposure: 'agent_readable', this_provider: true, upkeep: true, approved_at: '2026-11-01T00:00:00.000Z', expires_at: '2026-11-30T00:00:00.000Z', state: 'expired' },
    { id: 'g3', kind: 'url', resource: 'https://docs.example.test/c/', exposure: 'local_only', this_provider: true, upkeep: false, approved_at: '2026-12-01T00:00:00.000Z', expires_at: '2026-12-31T00:00:00.000Z', state: 'revoked', revoked_at: '2026-12-05T00:00:00.000Z' },
  ],
  ...over,
})
const knowledgeOn = () => { const v = structuredClone(pendingBot); v.bots[0].knowledge = 'on'; return v }
type Calls = { name: string; input: any }[]
function knowledgeHost(calls: Calls, answers: { records?: (i: any) => unknown; record?: (i: any) => unknown; sources?: (i: any) => unknown } = {}) {
  return mockHost({ requests: knowledgeRequests(calls, answers) as any })
}
function knowledgeRequests(calls: Calls, answers: { records?: (i: any) => unknown; record?: (i: any) => unknown; sources?: (i: any) => unknown } = {}) {
  const log = (name: string, fn: (i: any) => unknown) => (input: any) => { calls.push({ name, input }); return fn(input) }
  return {
    'mind.overview': () => knowledgeOn(),
    'mind.knowledge.records': log('records', answers.records ?? ((i: any) => (i.list === 'excluded' ? kRecords({ list: 'excluded', total: 1, records: [{ id: '44444444-4444-4444-8444-444444444444', state: 'excluded', excluded_at: '2026-12-08T13:00:00.000Z' }] }) : kRecords()))),
    'mind.knowledge.record': log('record', answers.record ?? ((i: any) => kRecord(i.section))),
    'mind.knowledge.sources': log('sources', answers.sources ?? (() => kSources())),
  }
}

test('Knowledge review: records, a corrected record with passages and history, sources and grants, read-only and plain text', async () => {
  const calls: Calls = []
  panel = await mount(panelModule, { host: knowledgeHost(calls) })
  assert.ok(panel.find({ type: 'Collapsible', label: 'Knowledge' }))
  assert.equal(calls.length, 0, 'nothing is read until the owner opens it')
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  assert.deepEqual(calls.map(c => [c.name, c.input]), [['records', { bot: 'Testbot', list: 'current' }], ['sources', { bot: 'Testbot' }]])
  assert.ok(panel.find({ text: 'Weekly review moves to Thursday' }))
  assert.ok(panel.find({ type: 'Badge', text: 'Corrected by you' }))
  assert.ok(panel.find({ text: 'claim, decision' }))
  assert.ok(panel.find({ text: 'Revision 2' }))
  assert.ok(panel.find({ text: '1 excluded; their text is never shown.' }))
  assert.ok(panel.find({ text: /This view only reads/ }))
  // No write control of any kind, and no purge.
  for (const word of [/correct/i, /exclude/i, /revoke/i, /purge/i, /approve/i, /delete/i]) assert.ok(!panel.findAll({ type: 'Button' }).some(b => word.test(String(b.text ?? ''))), String(word))
  assert.ok(!panel.find({ text: /purge/i }))
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.deepEqual(calls.filter(c => c.name === 'record').map(c => c.input.section).sort(), ['evidence', 'history', 'record'])
  // Untrusted text is plain text: no Markdown, no link, no HTML.
  assert.ok(panel.find({ type: 'Text', text: 'See [this](https://example.test/x) <b>now</b>' }))
  assert.equal(panel.findAll({ type: 'Link' }).length, 0)
  assert.ok(!panel.findAll({ type: 'Markdown' }).some(m => /example\.test/.test(JSON.stringify(m.props))))
  assert.ok(panel.find({ text: 'We moved the weekly review.' }))
  assert.ok(panel.find({ text: /Synthetic chat note/ }))
  assert.ok(panel.find({ text: 'Text not shown: local_only source; text is not shown. Only its place is listed.' }))
  assert.ok(panel.find({ type: 'Table', label: 'Revision history' }))
  assert.deepEqual(panel.rowsOf({ type: 'Table', label: 'Revision history' }), ['1', '2'])
  assert.ok(panel.find({ type: 'KeyValue', label: 'Record' }))
  // Sources and grants: metadata only.
  await panel.toggle({ type: 'Collapsible', label: 'Sources and grants' })
  assert.deepEqual(panel.rowsOf({ type: 'Table', label: 'Sources (2)' }), [K_SRC, '33333333-3333-4333-8333-333333333333'])
  assert.deepEqual(panel.rowsOf({ type: 'Table', label: 'Your grants (3)' }), ['g1', 'g2', 'g3'])
  const grants = JSON.stringify(panel.find({ type: 'Table', label: 'Your grants (3)' })!.props)
  for (const want of ['Active', 'Expired', 'Revoked 2026-12-05', 'Local only', 'Agent readable', '2026-12-31']) assert.ok(grants.includes(want), want)
  const sources = JSON.stringify(panel.find({ type: 'Table', label: 'Sources (2)' })!.props)
  for (const want of ['Partial', 'Complete', 'Local only', 'url', 'text']) assert.ok(sources.includes(want), want)
  // The excluded list names only the ID and date.
  await panel.select({ type: 'Select', label: 'Records' }, 'excluded')
  assert.ok(panel.find({ text: 'Excluded record 44444444-4444-4444-8444-444444444444' }))
  assert.ok(panel.find({ text: 'Excluded 2026-12-08' }))
  assert.ok(!panel.find({ type: 'Button', text: /Open Excluded/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('Knowledge review: every not-ready state reads in plain words', async () => {
  const states: [KnowledgeNotReady, RegExp][] = [
    [{ state: 'off' }, /This bot has no Knowledge/],
    [{ state: 'off', flag: 'unknown' }, /flag could not be read/],
    [{ state: 'node_too_old', floor: '22.13.0' }, /needs Node 22\.13\.0 or newer/],
    [{ state: 'empty' }, /no Knowledge store yet/],
    [{ state: 'busy' }, /busy with a write/],
    [{ state: 'damaged' }, /does not repair it/],
    [{ state: 'outdated' }, /never upgrades it/],
    [{ state: 'error', kind: 'not_found' }, /could not read this \(not_found\)/],
  ]
  for (const [answer, text] of states) {
    panel?.unmount()
    panel = await mount(panelModule, { host: knowledgeHost([], { records: () => answer, sources: () => answer }) })
    await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
    assert.ok(panel.find({ text }), JSON.stringify(answer))
    assert.deepEqual(panel.errors, [])
  }
  // A bot with Knowledge off never calls the review.
  panel.unmount()
  const calls: Calls = []
  const off = structuredClone(pendingBot)
  off.bots[0].knowledge = 'off'
  panel = await mount(panelModule, { host: mockHost({ requests: { 'mind.overview': () => off, 'mind.knowledge.records': () => { calls.push({ name: 'records', input: null }); return kRecords() } } as any }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  assert.ok(panel.find({ text: /Add it to the Knowledge bots setting/ }))
  assert.equal(calls.length, 0)
})

test('Knowledge review: an unfinished exclusion is shown, and passages are locators only', async () => {
  const closed = { closed: true, unfinished: [K_ID], unfinished_total: 1 }
  panel = await mount(panelModule, { host: knowledgeHost([], {
    records: () => kRecords(closed),
    record: (i: any) => i.section === 'evidence'
      ? kRecord('evidence', { ...closed, passages: [{ index: 0, source_id: K_SRC, source_hash: 'a'.repeat(64), start_line: 2, end_line: 2, text: null, withheld: 'an exclusion is unfinished; all source text is closed until it completes' }] })
      : kRecord(i.section, closed),
    sources: () => kSources(closed),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  assert.ok(panel.find({ type: 'Callout', label: 'Unfinished exclusion' }))
  assert.ok(panel.find({ text: /\(1 record\), so all source text is closed here/ }))
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ text: /Text not shown: an exclusion is unfinished/ }))
  assert.ok(!panel.find({ text: 'We moved the weekly review.' }))
})

test('Knowledge review: a record excluded after the list loaded takes its title and Open button off the list too', async () => {
  // The store moves to generation 5 (the exclusion) once the list is shown.
  let excluded = false
  const calls: Calls = []
  panel = await mount(panelModule, { host: knowledgeHost(calls, {
    records: () => (excluded ? kRecords({ generation: 5, total: 0, records: [], excluded_total: 2 }) : kRecords()),
    record: (i: any) => kExcluded(i.section),
    sources: () => kSources(excluded ? { generation: 5 } : {}),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  assert.ok(panel.find({ type: 'Button', text: 'Open Weekly review moves to Thursday' }))
  excluded = true
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  await kTick()
  assert.ok(panel.find({ text: 'This record is excluded. Its text is not shown.' }))
  assert.ok(!panel.find({ type: 'KeyValue', label: 'Record' }))
  assert.ok(!panel.find({ text: /See \[this\]/ }))
  assert.ok(!panel.find({ text: 'Weekly review moves to Thursday' }), 'the stale title left the list')
  assert.ok(!panel.find({ type: 'Button', text: 'Open Weekly review moves to Thursday' }))
  assert.ok(panel.find({ text: '2 excluded; their text is never shown.' }))
  assert.deepEqual(panel.errors, [])
})

test('Knowledge review: Sources seeing a new unfinished exclusion takes the open record and its passages off the screen', async () => {
  let shut = false
  const closed = { closed: true, unfinished: [K_ID], unfinished_total: 1 }
  const locator = [{ index: 0, source_id: K_SRC, source_hash: 'a'.repeat(64), start_line: 2, end_line: 2, text: null, withheld: 'an exclusion is unfinished; all source text is closed until it completes' }]
  panel = await mount(panelModule, { host: knowledgeHost([], {
    records: () => kRecords(shut ? closed : {}),
    record: (i: any) => (shut ? kRecord(i.section, { ...closed, ...(i.section === 'evidence' ? { passages: locator } : {}) }) : kRecord(i.section)),
    sources: () => kSources(shut ? closed : {}),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ text: 'We moved the weekly review.' }))
  shut = true
  await panel.toggle({ type: 'Collapsible', label: 'Sources and grants' })
  await kTick()
  assert.ok(!panel.find({ text: 'We moved the weekly review.' }), 'the passage left with the old basis')
  assert.ok(panel.find({ text: /Text not shown: an exclusion is unfinished/ }), 'the record is read again under the new basis')
  assert.ok(panel.find({ type: 'Callout', label: 'Unfinished exclusion' }))
  assert.deepEqual(panel.errors, [])
})

test('Knowledge review: a provider change between evidence pages takes the earlier passages off the screen', async () => {
  let provider = 'codex'
  const base = (x: any) => ({ ...x, basis: `g${x.generation}:${provider}` })
  const passage = (index: number, text: string | null) => ({ index, source_id: K_SRC, source_hash: 'a'.repeat(64), start_line: index + 1, end_line: index + 1, text, ...(text === null ? { withheld: 'other provider; text is not shown' } : {}) })
  panel = await mount(panelModule, { host: knowledgeHost([], {
    records: () => base(kRecords()),
    sources: () => base(kSources()),
    record: (i: any) => {
      if (i.section !== 'evidence') return base(kRecord(i.section))
      const readable = provider === 'codex'
      // Same generation, revision and hash: only the provider changed.
      return base(i.offset
        ? kRecord('evidence', { offset: 1, total: 2, next_offset: null, passages: [passage(1, readable ? 'Second synthetic passage.' : null)] })
        : kRecord('evidence', { offset: 0, total: 2, next_offset: 1, passages: [passage(0, readable ? 'First synthetic passage.' : null)] }))
    },
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ text: 'First synthetic passage.' }))
  provider = 'unknown'
  await panel.press({ type: 'Button', text: 'More passages' })
  await kTick()
  assert.ok(!panel.find({ text: 'First synthetic passage.' }), 'the earlier provider\'s passage left')
  assert.ok(!panel.find({ text: 'Second synthetic passage.' }))
  assert.ok(panel.find({ text: 'Text not shown: other provider; text is not shown. Only its place is listed.' }))
  assert.deepEqual(panel.errors, [])
})

test('Knowledge review: a memory claim excluded while its record is open leaves the screen when Sources is opened again', async () => {
  // The server's basis covers the bot's memory (lib/knowledge/review.mjs):
  // excluding a linked claim changes it with no Knowledge write.
  let excluded = false
  const base = (x: any) => ({ ...x, basis: `${x.basis}:memory-${excluded ? 'excluded' : 'active'}` })
  const withheld = { withheld: true, reason: 'linked memory claim claim-review-day is excluded' }
  panel = await mount(panelModule, { host: knowledgeHost([], {
    records: () => base(excluded ? kRecords({ total: 1, withheld: 1, records: [] }) : kRecords()),
    record: (i: any) => base(excluded ? kBasis({ state: 'ready', view: 'record', generation: 4, closed: false, section: i.section, id: K_ID, ...withheld }) : kRecord(i.section)),
    sources: () => base(kSources()),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ text: 'We moved the weekly review.' }))
  await panel.toggle({ type: 'Collapsible', label: 'Sources and grants' })
  await panel.toggle({ type: 'Collapsible', label: 'Sources and grants' })
  excluded = true
  await panel.toggle({ type: 'Collapsible', label: 'Sources and grants' })
  await kTick()
  for (const gone of ['We moved the weekly review.', 'See [this](https://example.test/x) <b>now</b>', 'Weekly review moves to Thursday']) assert.ok(!panel.find({ text: gone }), gone)
  assert.ok(panel.find({ text: 'This record is withheld from this provider.' }))
  assert.equal(panel.find({ type: 'EmptyState' })?.label, 'All records withheld')
  assert.deepEqual(panel.errors, [])
})

test('Knowledge review: switching the host clears the local review and stops its checks', async () => {
  const calls: Calls = []
  // The clock tick is the panel's own interval: run it by hand.
  const ticks: Array<() => void> = []
  const realInterval = globalThis.setInterval
  globalThis.setInterval = ((fn: () => void) => { ticks.push(fn); return realInterval(() => {}, 1 << 30) }) as any
  try {
    panel = await mount(panelModule, { host: mockHost({ requests: { ...knowledgeRequests(calls), 'mind.hosts': () => pairedHosts, 'mind.remote': () => remoteHost } as any }) })
  } finally { globalThis.setInterval = realInterval }
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ text: 'We moved the weekly review.' }))
  ticks.forEach(f => f())
  await kTick()
  assert.equal(calls.at(-1)?.name, 'records', 'a local tick checks the open review')
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  const before = calls.length
  ticks.forEach(f => f())
  await panel.post('mind.changed', { bot: '' })
  await kTick()
  assert.equal(calls.length, before, 'no Knowledge read while a paired host is shown')
  await panel.select({ type: 'Select', label: 'Host' }, 'local')
  await kTick()
  assert.equal(calls.length, before)
  assert.ok(!panel.find({ text: 'We moved the weekly review.' }))
  assert.ok(!panel.find({ text: 'Weekly review moves to Thursday' }))
  assert.deepEqual(panel.errors, [])
})

test('Knowledge review: text whose basis changed with no owner action leaves at the next check', async () => {
  let excluded = false
  const calls: Calls = []
  const base = (x: any) => ({ ...x, basis: `${x.basis}:memory-${excluded ? 'excluded' : 'active'}` })
  panel = await mount(panelModule, { host: knowledgeHost(calls, {
    records: () => base(excluded ? kRecords({ total: 1, withheld: 1, records: [] }) : kRecords()),
    record: (i: any) => base(excluded ? kBasis({ state: 'ready', view: 'record', generation: 4, closed: false, section: i.section, id: K_ID, withheld: true, reason: 'linked memory claim is excluded' }) : kRecord(i.section)),
    sources: () => base(kSources()),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  // A check on the same basis changes nothing and keeps later pages.
  const before = calls.length
  await panel.post('mind.changed', { bot: '' })
  await kTick()
  assert.ok(panel.find({ text: 'We moved the weekly review.' }))
  assert.deepEqual(calls.slice(before).map(c => c.name), ['records'])
  excluded = true
  await panel.post('mind.changed', { bot: '' })
  await kTick()
  await kTick()
  assert.ok(!panel.find({ text: 'We moved the weekly review.' }))
  assert.ok(!panel.find({ text: 'Weekly review moves to Thursday' }))
  assert.ok(panel.find({ text: 'This record is withheld from this provider.' }))
  assert.deepEqual(panel.errors, [])
})

test('Knowledge review: the warnings of a shown record, its passages and its history are shown once', async () => {
  const warning = 'relationship person-0123 is merged into person-0456; check the link'
  panel = await mount(panelModule, { host: knowledgeHost([], {
    record: (i: any) => kRecord(i.section, i.section === 'history' ? {} : { warnings: [warning] }),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ type: 'Callout', label: 'Check this record' }))
  assert.equal(panel.findAll({ text: new RegExp(warning) }).length, 1)
})

test('Knowledge review: a passage shows its capture facts: partial, cut at the limit, redirected, chat, withheld title', async () => {
  const passage = { index: 0, source_id: K_SRC, source_hash: 'a'.repeat(64), start_line: 1, end_line: 1, text: 'Synthetic captured line.', source_title_withheld: 'it repeats wording the owner excluded', complete: false, captured_at: '2026-12-08T12:00:00.000Z', origin: { kind: 'url', url: 'https://docs.example.test/a', final_url: 'https://docs.example.test/b', fetched_at: '2026-12-08T11:59:00.000Z', truncated: true } }
  panel = await mount(panelModule, { host: knowledgeHost([], {
    record: (i: any) => kRecord(i.section, i.section === 'evidence' ? { passages: [passage], total: 1 } : {}),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  for (const want of ['Source title not shown: it repeats wording the owner excluded.', 'Address: https://docs.example.test/a', 'Redirected to: https://docs.example.test/b', 'Captured 2026-12-08T11:59:00.000Z', 'Partial source: the capture was cut at its size limit.']) assert.ok(panel.find({ text: want }), want)
})

test('Knowledge review: an empty list says which of four cases it is, and only what is known', async () => {
  const cases: [Partial<KnowledgeRecords>, 'all' | 'page' | 'claim', string, RegExp][] = [
    [{ total: 0, excluded_total: 0, records: [] }, 'all', 'No records saved', /"No records have been saved\."/],
    [{ total: 0, excluded_total: 3, records: [] }, 'all', 'No current records', /"Every saved record is excluded\."/],
    [{ total: 0, kind: 'page', records: [] }, 'page', 'No pages', /No current page records are saved/],
    [{ total: 2, withheld: 2, records: [] }, 'all', 'All records withheld', /Every matching record \(2 records\) is withheld/],
    [{ total: 40, withheld: 3, records: [], next_offset: 25 }, 'all', 'Nothing shown yet', /3 records read so far are withheld.*More records follow/],
  ]
  for (const [over, kind, title, text] of cases) {
    panel = await mount(panelModule, { host: knowledgeHost([], { records: () => kRecords(over) }) })
    await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
    if (kind !== 'all') await panel.select({ type: 'Select', label: 'Kind' }, kind)
    const empty = panel.find({ type: 'EmptyState' })
    assert.equal(empty?.label, title)
    assert.match(JSON.stringify(empty?.props), text)
    // A records page proves nothing about sources or what the bot did.
    assert.doesNotMatch(JSON.stringify(empty?.props), /anything|the bot|has been excluded/i)
  }
  panel = await mount(panelModule, { host: knowledgeHost([], { records: (i: any) => (i.list === 'excluded' ? kRecords({ list: 'excluded', total: 0, excluded_total: 0, records: [] }) : kRecords()) }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.select({ type: 'Select', label: 'Records' }, 'excluded')
  assert.equal(panel.find({ type: 'EmptyState' })?.label, 'No excluded records')
  assert.match(JSON.stringify(panel.find({ type: 'EmptyState' })?.props), /"No record is excluded now\."/)
})

test('Knowledge review: a grant made for another provider says it needs your approval again, without naming the provider', async () => {
  const sources = () => kSources({ grants: [
    { id: 'g1', kind: 'url', resource: 'https://docs.example.test/a/', exposure: 'agent_readable', this_provider: false, upkeep: false, approved_at: '2026-12-01T00:00:00.000Z', expires_at: '2026-12-31T00:00:00.000Z', state: 'active' },
    { id: 'g2', kind: 'chat', resource: 'chat-0002', exposure: 'agent_readable', this_provider: true, upkeep: true, approved_at: '2026-12-01T00:00:00.000Z', expires_at: '2026-12-31T00:00:00.000Z', state: 'active' },
  ], grants_total: 2 })
  panel = await mount(panelModule, { host: knowledgeHost([], { sources }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.toggle({ type: 'Collapsible', label: 'Sources and grants' })
  const rows = (panel.find({ type: 'Table', label: 'Your grants (2)' })!.props as any).rows
  assert.deepEqual(rows.map((r: any) => [r.cells.exposure, r.cells.state]), [['Agent readable, other provider', 'Needs your approval again'], ['Agent readable', 'Active']])
})

test('Knowledge review: a records error stays when sources succeed, without a spinner', async () => {
  panel = await mount(panelModule, { host: knowledgeHost([], {
    records: () => { throw new Error('synthetic records failure') },
    sources: () => new Promise(resolve => setTimeout(() => resolve(kSources()), 5)),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await new Promise(resolve => setTimeout(resolve, 20))
  await panel.toggle({ type: 'Collapsible', label: 'Sources and grants' })
  assert.ok(panel.find({ type: 'Table', label: 'Sources (2)' }))
  assert.ok(panel.find({ type: 'Callout', label: 'Records not loaded' }))
  assert.ok(panel.find({ text: /synthetic records failure/ }))
  assert.ok(!panel.find({ type: 'Spinner', label: 'Loading Knowledge' }))
})

test('Knowledge review: withheld counts add up over pages', async () => {
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(from + i).padStart(12, '0')}`, title: `Synthetic page ${from + i}`, kind: 'page', revision: 1, updated_at: '2026-12-08T12:00:00.000Z', state: 'current' as const }))
  panel = await mount(panelModule, { host: knowledgeHost([], {
    records: (i: any) => (i.offset ? kRecords({ offset: 25, total: 30, withheld: 0, records: rows(25, 5), next_offset: null }) : kRecords({ total: 30, withheld: 2, records: rows(0, 25), next_offset: 25 })),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  assert.ok(panel.find({ text: '2 records are withheld from this provider and not listed.' }))
  await panel.press({ type: 'Button', text: 'More records' })
  assert.ok(panel.find({ text: 'Synthetic page 29' }))
  assert.ok(panel.find({ text: '2 records are withheld from this provider and not listed.' }))
})

test('Knowledge review: paging joins pages of one generation, and a change between pages reads again from the start', async () => {
  const calls: Calls = []
  let generation = 4
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(from + i).padStart(12, '0')}`, title: `Synthetic page ${from + i}`, kind: 'page', revision: 1, updated_at: '2026-12-08T12:00:00.000Z', state: 'current' as const }))
  panel = await mount(panelModule, { host: knowledgeHost(calls, {
    records: (i: any) => {
      const offset = i.offset ?? 0
      return kRecords({ generation, offset, total: 30, records: rows(offset, offset ? 5 : 25), next_offset: offset ? null : 25 })
    },
    record: (i: any) => {
      const offset = i.offset ?? 0
      return kRecord(i.section, i.section === 'record' ? { generation, body: offset ? 'second half' : 'first half ', offset, next_offset: offset ? null : 11 } : { generation })
    },
    sources: () => kSources({ generation }),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'More records' })
  assert.ok(panel.find({ text: 'Synthetic page 0' }))
  assert.ok(panel.find({ text: 'Synthetic page 29' }))
  // The store changes before the next page: the list starts again.
  await panel.select({ type: 'Select', label: 'Kind' }, 'page')
  assert.deepEqual(calls.filter(c => c.name === 'records').at(-1)!.input, { bot: 'Testbot', list: 'current', kind: 'page' })
  generation = 5
  await panel.press({ type: 'Button', text: 'More records' })
  assert.deepEqual(calls.filter(c => c.name === 'records').slice(-2).map(c => c.input.offset ?? 0), [25, 0])
  assert.ok(panel.find({ text: 'Synthetic page 0' }))
  assert.ok(!panel.find({ text: 'Synthetic page 29' }))
  // A record body joins its windows only within one generation.
  await panel.press({ type: 'Button', text: 'Open Synthetic page 0' })
  assert.ok(panel.find({ type: 'Text', text: 'first half ' }))
  generation = 6
  await panel.press({ type: 'Button', text: 'More text' })
  assert.ok(!panel.find({ type: 'Text', text: 'first half second half' }))
  assert.ok(panel.find({ type: 'Text', text: 'first half ' }), 'read again from the start')
  generation = 6
  await panel.press({ type: 'Button', text: 'More text' })
  assert.ok(panel.find({ type: 'Text', text: 'first half second half' }))
  assert.deepEqual(panel.errors, [])
})

const kTick = () => new Promise(resolve => setTimeout(resolve, 0))

test('Knowledge review: a record excluded between open and reopen leaves the screen', async () => {
  const calls: Calls = []
  let excluded = false
  panel = await mount(panelModule, { host: knowledgeHost(calls, {
    records: () => (excluded ? kRecords({ generation: 5, total: 0, records: [], excluded_total: 2 }) : kRecords()),
    record: (i: any) => (excluded ? kExcluded(i.section) : kRecord(i.section)),
    sources: () => kSources(excluded ? { generation: 5 } : {}),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ text: 'We moved the weekly review.' }))
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  excluded = true
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await kTick()
  assert.ok(!panel.find({ text: 'We moved the weekly review.' }))
  assert.ok(!panel.find({ text: /See \[this\]/ }))
  assert.ok(panel.find({ text: 'This record is excluded. Its text is not shown.' }), 'the open record is read again')
  assert.equal(calls.filter(c => c.name === 'record').length, 6)
  assert.deepEqual(panel.errors, [])
})

test('Knowledge review: a late record reply after a refresh is dropped', async () => {
  const held: (() => void)[] = []
  let excluded = false
  panel = await mount(panelModule, { host: knowledgeHost([], {
    records: () => (excluded ? kRecords({ generation: 5, total: 0, records: [], excluded_total: 2 }) : kRecords()),
    record: (i: any) => {
      if (excluded) return kExcluded(i.section)
      return new Promise(resolve => held.push(() => resolve(kRecord(i.section))))
    },
    sources: () => kSources(excluded ? { generation: 5 } : {}),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  const opening = panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  await kTick()
  assert.equal(held.length, 3)
  excluded = true
  // The harness waits for open requests, so the toggles are not awaited
  // until the held replies are released.
  const closing = panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await kTick()
  const reopening = panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await kTick()
  for (const release of held) release()
  await Promise.all([opening, closing, reopening])
  await kTick()
  assert.ok(!panel.find({ text: 'We moved the weekly review.' }))
  assert.ok(!panel.find({ text: /See \[this\]/ }))
  assert.ok(panel.find({ text: 'This record is excluded. Its text is not shown.' }))
})

test('Knowledge review: sections that disagree or are not ready show no text', async () => {
  // The body was read before an exclusion, the passages after it, and the
  // history was busy.
  panel = await mount(panelModule, { host: knowledgeHost([], {
    record: (i: any) => (i.section === 'record' ? kRecord('record') : i.section === 'evidence' ? kExcluded('evidence') : { state: 'busy' }),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(!panel.find({ text: /See \[this\]/ }))
  assert.ok(!panel.find({ type: 'KeyValue', label: 'Record' }))
  assert.ok(panel.find({ text: /busy with a write/ }))
  // All three ready, but one was read under another basis every time:
  // still no text, and a bounded number of reads before busy.
  panel.unmount()
  const calls: Calls = []
  panel = await mount(panelModule, { host: knowledgeHost(calls, {
    record: (i: any) => (i.section === 'evidence' ? kExcluded('evidence') : kRecord(i.section)),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  await kTick()
  assert.ok(!panel.find({ text: /See \[this\]/ }))
  assert.ok(!panel.find({ text: 'We moved the weekly review.' }))
  assert.ok(!panel.find({ text: 'Weekly review moves to Thursday' }))
  assert.ok(panel.find({ text: /busy with a write/ }))
  assert.ok(!panel.find({ type: 'Spinner' }))
  assert.equal(calls.filter(c => c.name === 'record').length, 12, 'the first open and three more')
})

test('Knowledge review: an unchanged unfinished exclusion does not stop paging', async () => {
  const calls: Calls = []
  const closed = { closed: true, unfinished: [K_ID], unfinished_total: 1 }
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(from + i).padStart(12, '0')}`, title: `Synthetic page ${from + i}`, kind: 'page', revision: 1, updated_at: '2026-12-08T12:00:00.000Z', state: 'current' as const }))
  panel = await mount(panelModule, { host: knowledgeHost(calls, {
    records: (i: any) => {
      const offset = i.offset ?? 0
      return kRecords({ ...closed, offset, total: 30, records: rows(offset, offset ? 5 : 25), next_offset: offset ? null : 25 })
    },
    record: (i: any) => {
      const offset = i.offset ?? 0
      return kRecord(i.section, { ...closed, ...(i.section === 'record' ? { body: offset ? 'second half' : 'first half ', offset, next_offset: offset ? null : 11 } : {}) })
    },
    sources: () => kSources(closed),
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'More records' })
  assert.ok(panel.find({ text: 'Synthetic page 29' }))
  assert.deepEqual(calls.filter(c => c.name === 'records').map(c => c.input.offset ?? 0), [0, 25])
  await panel.press({ type: 'Button', text: 'Open Synthetic page 0' })
  await panel.press({ type: 'Button', text: 'More text' })
  assert.ok(panel.find({ type: 'Text', text: 'first half second half' }))
  assert.deepEqual(panel.errors, [])
})

test('Knowledge review: a failed refresh leaves no old text on screen', async () => {
  let fail = false
  panel = await mount(panelModule, { host: knowledgeHost([], {
    records: () => { if (fail) throw new Error('synthetic read failure'); return kRecords() },
    record: (i: any) => { if (fail) throw new Error('synthetic read failure'); return kRecord(i.section) },
    sources: () => { if (fail) throw new Error('synthetic read failure'); return kSources() },
  }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.toggle({ type: 'Collapsible', label: 'Sources and grants' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ text: 'We moved the weekly review.' }))
  fail = true
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await kTick()
  assert.ok(panel.find({ type: 'Callout', label: 'Records not loaded' }))
  for (const old of ['We moved the weekly review.', 'Weekly review moves to Thursday', 'Open Weekly review moves to Thursday']) assert.ok(!panel.find({ text: old }), old)
  assert.ok(!panel.find({ type: 'Table', label: 'Sources (2)' }))
  assert.ok(!panel.find({ type: 'Table', label: 'Your grants (3)' }))
  // The Refresh button reads again once the store answers.
  fail = false
  await panel.press({ type: 'IconButton', label: 'Refresh Knowledge' })
  await kTick()
  assert.ok(panel.find({ text: 'Weekly review moves to Thursday' }))
  assert.ok(panel.find({ text: 'We moved the weekly review.' }), 'the open record is read again')
  assert.ok(!panel.find({ type: 'Callout', label: 'Records not loaded' }))
})

test('Knowledge review: a bot with Knowledge turned off keeps no text, also after it is turned on again', async () => {
  let on = true
  const calls: Calls = []
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'mind.overview': () => { const v = knowledgeOn(); if (!on) v.bots[0].knowledge = 'off'; return v },
    'mind.knowledge.records': (input: any) => { calls.push({ name: 'records', input }); return kRecords() },
    'mind.knowledge.record': (input: any) => kRecord(input.section),
    'mind.knowledge.sources': () => kSources(),
  } as any }) })
  await panel.toggle({ type: 'Collapsible', label: 'Knowledge' })
  await panel.press({ type: 'Button', text: 'Open Weekly review moves to Thursday' })
  assert.ok(panel.find({ text: 'We moved the weekly review.' }))
  on = false
  await panel.press({ type: 'IconButton', label: 'Refresh' })
  assert.ok(!panel.find({ text: 'We moved the weekly review.' }))
  on = true
  await panel.press({ type: 'IconButton', label: 'Refresh' })
  for (const old of ['We moved the weekly review.', 'Weekly review moves to Thursday']) assert.ok(!panel.find({ text: old }), old)
  assert.equal(calls.length, 1, 'nothing is read until the owner opens it again')
})

test('Knowledge review is not offered for a bot on another computer', async () => {
  const host = mockHost({ requests: { 'mind.overview': () => pendingBot, 'mind.hosts': () => pairedHosts, 'mind.remote': () => remoteHost } as any })
  panel = await mount(panelModule, { host })
  await panel.select({ type: 'Select', label: 'Host' }, 'example-server')
  assert.ok(panel.find({ text: /Knowledge review is not available for another computer/ }))
  assert.ok(!panel.find({ type: 'Collapsible', label: 'Knowledge' }))
})
