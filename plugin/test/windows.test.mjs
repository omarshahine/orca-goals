import { reportConsumed } from './coverage-helpers.mjs'
// Windows and other agents (0.4.0): command lines, paths, the state commit
// under Windows errors, and agent-aware job arguments. Everything runs on a
// Mac: path.win32 for paths, HOST.platform = 'win32' for the Windows branches,
// fsOps swapped to inject EPERM/EBUSY. Synthetic inputs only.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { sessionContext } from '../lib/approval.mjs'
import { apply, mcpArgv, mcpCommand, plan } from '../lib/enroll.mjs'
import { atomicWriteAbs, folderIdentity, parentIdentity, splitRel } from '../lib/files.mjs'
import { GuardError, checkRel } from '../lib/guard.mjs'
import { checkinSpec, createArgs, jobSpec, launchFor, launchOf, parseAgentModels, precheckCommand, precheckOf, reconcileJob } from '../lib/jobs.mjs'
import { execRunner, findOrca } from '../lib/orca.mjs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { HOST, botCommandLine, commandString, displayCommand, fsOps, psq, resolveNode, retryTransient, winq } from '../lib/platform.mjs'
import { runPrecheck } from '../lib/precheck.mjs'
import { readState, updateState } from '../lib/state.mjs'
import { allTools } from '../lib/tools/index.mjs'
import { BOT_ID, fakeOrca, fakeWorld } from './helpers.mjs'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const W = path.win32
const RESEARCH_BOT = 'C:\\Users\\example\\.orca\\bots\\researchbot'
const PF_NODE = 'C:\\Program Files\\nodejs\\node.exe'
const WINGET_NODE = 'C:\\Users\\example\\AppData\\Local\\ExampleVendor\\WinGet\\Packages\\OpenJS.NodeJS.LTS_ExampleVendor.Winget.Source_8wekyb3d8bbwe\\node-v24.20.0-win-x64\\node.exe'

function err(code) {
  return Object.assign(new Error(`${code}: simulated`), { code })
}

// Run fn with the Windows branches on, and fsOps patched, then restore.
function asWindows(fn, ops = {}) {
  const saved = { platform: HOST.platform, sleep: HOST.sleep, ...fsOps }
  HOST.platform = 'win32'
  HOST.sleep = () => {}
  Object.assign(fsOps, ops)
  try {
    return fn()
  } finally {
    HOST.platform = saved.platform
    HOST.sleep = saved.sleep
    fsOps.link = saved.link
    fsOps.rename = saved.rename
    fsOps.readFile = saved.readFile
  }
}

function copilotWorld() {
  const w = fakeWorld({ bot: 'ResearchBot' })
  writeFileSync(path.join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'ResearchBot', agent: 'copilot' }))
  return w
}

// --- command lines -------------------------------------------------------

test('winq quotes for cmd.exe and Orca\'s literal Windows tokenizer, and refuses what they read differently', () => {
  assert.equal(winq(PF_NODE), `"${PF_NODE}"`)
  assert.equal(winq(`${RESEARCH_BOT}\\mind\\bin\\precheck.mjs`), `${RESEARCH_BOT}\\mind\\bin\\precheck.mjs`)
  assert.equal(winq('ResearchBot'), 'ResearchBot')
  assert.throws(() => winq('C:\\a"b'), /Windows command line/)
  assert.throws(() => winq('C:\\%PATH%\\node.exe'), /Windows command line/)
  assert.throws(() => winq('C:\\a b\\'), /backslash/)
  assert.throws(() => winq('a\nb'), /Windows command line/)
})

// A model of how cmd.exe reads `/d /s /c <line>` (cmd /?): when the first
// character is a quote, it strips that quote and the last one on the line;
// then the program and its arguments are read with Windows quoting (no
// escapes needed: winq refuses inner quotes). `call` runs the next program.
function cmdSlashS(line) {
  let l = line.replace(/^\s+/, '')
  if (l.startsWith('"')) {
    const last = l.lastIndexOf('"')
    l = l.slice(1, last) + l.slice(last + 1)
  }
  const argv = []
  let cur = ''
  let quoted = false
  let any = false
  for (const ch of l) {
    if (ch === '"') {
      quoted = !quoted
      any = true
    } else if (/\s/.test(ch) && !quoted) {
      if (cur || any) argv.push(cur)
      cur = ''
      any = false
    } else cur += ch
  }
  if (cur || any) argv.push(cur)
  return argv[0] && argv[0].toLowerCase() === 'call' ? argv.slice(1) : argv
}

// Review round 1, P1: Orca spawns a precheck with Node's shell option, which
// runs cmd.exe /d /s /c "<command>" (outer quotes added); a bare cmd /d /s /c
// <command> strips the quotes of a leading "C:\Program Files\..." path. Checked
// on Windows host: the quoted form fails under the bare call, `call ...` works under
// both. Fails on cb5980f, which emitted a line starting with a quote.
test('a Windows precheck survives cmd.exe /s /c with or without the outer quotes', () => {
  const want = [PF_NODE, `${RESEARCH_BOT}\\mind\\bin\\precheck.mjs`, '--bot', 'ResearchBot', '--job', 'dream']
  const cmd = precheckCommand({ nodePath: PF_NODE, home: RESEARCH_BOT, bot: 'ResearchBot', job: 'dream', platform: 'win32' })
  assert.equal(cmd.startsWith('"'), false)
  assert.deepEqual(cmdSlashS(cmd), want, 'bare cmd /d /s /c')
  assert.deepEqual(cmdSlashS(`"${cmd}"`), want, "Node's shell spawn (adds outer quotes)")
  // A node path without spaces needs neither quotes nor call.
  const plain = precheckCommand({ nodePath: WINGET_NODE, home: RESEARCH_BOT, bot: 'ResearchBot', job: 'dream', platform: 'win32' })
  assert.deepEqual(cmdSlashS(plain), [WINGET_NODE, ...want.slice(1)])
  assert.deepEqual(cmdSlashS(`"${plain}"`), [WINGET_NODE, ...want.slice(1)])
  assert.throws(() => winq('C:\\a^b c'), /Windows command line/)
})

test('the precheck command for ResearchBot runs through cmd.exe: quoted node, plain script path', () => {
  const cmd = precheckCommand({ nodePath: PF_NODE, home: RESEARCH_BOT, bot: 'ResearchBot', job: 'dream', platform: 'win32' })
  assert.equal(cmd, `call "${PF_NODE}" ${RESEARCH_BOT}\\mind\\bin\\precheck.mjs --bot ResearchBot --job dream`)
  const goal = precheckCommand({ nodePath: WINGET_NODE, home: RESEARCH_BOT, bot: 'ResearchBot', job: 'goal-checkin', goal: 'learn-rust', platform: 'win32' })
  assert.equal(goal, `${WINGET_NODE} ${RESEARCH_BOT}\\mind\\bin\\precheck.mjs --bot ResearchBot --job goal-checkin --goal learn-rust`)
  // macOS output is unchanged from 0.3.1.
  assert.equal(precheckCommand({ nodePath: '/opt/homebrew/bin/node', home: '/srv/example/.orca/bots/alphabot', bot: 'AlphaBot', job: 'dream', platform: 'darwin' }), '/opt/homebrew/bin/node /srv/example/.orca/bots/alphabot/mind/bin/precheck.mjs --bot AlphaBot --job dream')
})

test('the MCP command for orca bot tools add, and the detail Orca lists for it', () => {
  assert.equal(mcpCommand(PF_NODE, RESEARCH_BOT, 'ResearchBot', 'win32'), `"${PF_NODE}" ${RESEARCH_BOT}\\mind\\bin\\mcp.mjs --bot ResearchBot`)
  assert.equal(mcpArgv(PF_NODE, RESEARCH_BOT, 'ResearchBot', 'win32').join(' '), `${PF_NODE} ${RESEARCH_BOT}\\mind\\bin\\mcp.mjs --bot ResearchBot`)
  assert.equal(mcpCommand('/opt/homebrew/bin/node', '/srv/example/.orca/bots/alphabot', 'AlphaBot', 'darwin'), '/opt/homebrew/bin/node /srv/example/.orca/bots/alphabot/mind/bin/mcp.mjs --bot AlphaBot')
  assert.equal(commandString(['/a b/node', "it's"], 'darwin'), `'/a b/node' 'it'\\''s'`)
})

test('commands the bot runs are PowerShell on Windows and bash elsewhere', () => {
  const args = ['orchestration', 'send', '--to', 'bot:ResearchBot', '--subject', 'It\'s "ready"']
  assert.equal(botCommandLine(args, 'bash'), `"\${ORCA_CLI_COMMAND:-orca}" orchestration send --to bot:ResearchBot --subject 'It'\\''s "ready"'`)
  assert.equal(botCommandLine(args, 'powershell'), `& $(if ($env:ORCA_CLI_COMMAND) { $env:ORCA_CLI_COMMAND } else { 'orca' }) orchestration send --to bot:ResearchBot --subject 'It''s ''ready'''`)
  assert.equal(psq('C:\\x y\\z'), "'C:\\x y\\z'")
  // A command shown to the owner keeps its double quotes (PowerShell 7 passes them).
  assert.equal(displayCommand(['automations', 'edit', 'a1', '--precheck', `"${PF_NODE}" x`], 'win32'), `orca automations edit a1 --precheck '"${PF_NODE}" x'`)
})

// --- node and orca -------------------------------------------------------

test('resolveNode on Windows: explicit, Program Files, the running node.exe, then PATH; never Orca.exe', () => {
  const has = (...ps) => (p) => ps.includes(p)
  const env = { SYSTEMDRIVE: 'C:', Path: `C:\\Windows;${W.dirname(WINGET_NODE)}` }
  assert.equal(resolveNode({ explicit: WINGET_NODE, platform: 'win32', env, exists: has(WINGET_NODE), executable: has(WINGET_NODE) }), WINGET_NODE)
  assert.throws(() => resolveNode({ explicit: 'node.exe', platform: 'win32', env, exists: () => true }), /Node path/)
  assert.equal(resolveNode({ platform: 'win32', env, execPath: WINGET_NODE, exists: has(PF_NODE, WINGET_NODE) }), PF_NODE)
  assert.equal(resolveNode({ platform: 'win32', env, execPath: WINGET_NODE, exists: has(WINGET_NODE) }), WINGET_NODE)
  // Inside the plugin worker execPath is Orca.exe: PATH decides.
  const orcaExe = 'C:\\Users\\example\\AppData\\Local\\Programs\\orca\\Orca.exe'
  assert.equal(resolveNode({ platform: 'win32', env, execPath: orcaExe, exists: has(orcaExe, WINGET_NODE) }), WINGET_NODE)
  assert.throws(() => resolveNode({ platform: 'win32', env: { Path: 'C:\\Windows' }, execPath: orcaExe, exists: has(orcaExe) }), /Node path/)
})

test('findOrca on Windows prefers orca.exe and never a .cmd shim; execRunner refuses a script', async () => {
  const exe = 'C:\\Users\\example\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
  const cmd = exe.replace(/exe$/, 'cmd')
  const exists = (p) => p === exe || p === cmd
  const opts = { platform: 'win32', exists, execPath: 'C:\\Users\\example\\AppData\\Local\\Programs\\orca\\Orca.exe', resourcesPath: undefined }
  assert.equal(findOrca({ ORCA_CLI_COMMAND: exe }, opts), exe)
  assert.equal(findOrca({ ORCA_CLI_COMMAND: cmd }, opts), exe)
  assert.equal(findOrca({}, { ...opts, execPath: 'C:\\nowhere\\node.exe' }), 'orca')
  assert.equal(findOrca({ LOCALAPPDATA: 'C:\\Users\\example\\AppData\\Local' }, { ...opts, execPath: 'C:\\nowhere\\node.exe' }), exe)
  const r = await execRunner(cmd, 1000, 'win32')(['bot', 'list', '--json'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /without a shell/)
})

// --- paths and the guard ---------------------------------------------------

test('the guard\'s path rules with path.win32: drive letters, UNC, backslash traversal, streams, devices', () => {
  const ok = (rel) => checkRel(rel, RESEARCH_BOT, W).target
  assert.equal(ok('goals\\learn-rust\\GOAL.md'), `${RESEARCH_BOT}\\goals\\learn-rust\\GOAL.md`)
  assert.equal(ok('mind/state/000000000001.json'), `${RESEARCH_BOT}\\mind\\state\\000000000001.json`)
  assert.equal(ok('USER.md'), `${RESEARCH_BOT}\\USER.md`)
  for (const bad of [
    'C:\\Windows\\x',
    'C:x',
    'D:goals\\x',
    '\\\\server\\share\\x',
    '\\\\?\\C:\\x',
    '\\goals\\x',
    '/goals/x',
    '..\\..\\x',
    'goals\\..\\..\\MEMORY.md',
    'goals\\..\\MEMORY.md',
    'goals/a.md:hidden',
    'goals\\CON',
    'goals\\nul.txt',
    'goals\\com1.md',
    'MEMORY.md.',
    'goals\\x.md ',
    'Skills\\x\\SKILL.md',
    'MEMORY.md',
    'memory\\x.md',
    'USER.md\\x',
    '',
  ]) {
    assert.throws(() => checkRel(bad, RESEARCH_BOT, W), GuardError, bad)
  }
})

test('splitRel splits on both separators on Windows, only / elsewhere', () => {
  assert.deepEqual(splitRel('goals\\a/b', 'win32'), ['goals', 'a', 'b'])
  assert.deepEqual(splitRel('goals/a\\b', 'darwin'), ['goals', 'a\\b'])
})

test('Claude transcripts of a Windows bot home use Claude Code\'s Windows folder name', () => {
  assert.equal(claudeProjectDir(RESEARCH_BOT, { ORCA_GOALS_CLAUDE_PROJECTS: 'C:\\Users\\example\\.claude\\projects' }, 'win32'), 'C:\\Users\\example\\.claude\\projects\\C--Users-example--orca-bots-researchbot')
})

test('folder identity uses bigint inode and birth time', () => {
  const w = fakeWorld()
  mkdirSync(path.join(w.home, 'goals'))
  const id = parentIdentity(w.home, 'goals/x.md', w.env)
  assert.match(id, /^\d+:\d+:\d*$/)
  assert.equal(folderIdentity({ dev: 1n, ino: 0n, birthtimeNs: 5n }) === folderIdentity({ dev: 1n, ino: 0n, birthtimeNs: 6n }), false)
})

// --- Windows file errors ---------------------------------------------------

test('retryTransient retries EPERM/EBUSY on Windows only, and gives up after its tries', () => {
  let n = 0
  assert.equal(retryTransient(() => (++n < 3 ? (() => { throw err('EPERM') })() : 'ok'), { platform: 'win32', sleep: () => {} }), 'ok')
  assert.equal(n, 3)
  n = 0
  assert.throws(() => retryTransient(() => { n++; throw err('EBUSY') }, { platform: 'darwin', sleep: () => {} }), /EBUSY/)
  assert.equal(n, 1)
  n = 0
  assert.throws(() => retryTransient(() => { n++; throw err('EPERM') }, { platform: 'win32', sleep: () => {}, tries: 4 }), /EPERM/)
  assert.equal(n, 4)
  assert.throws(() => retryTransient(() => { throw err('ENOENT') }, { platform: 'win32', sleep: () => {} }), /ENOENT/)
})

test('an atomic write survives a rename that Windows refuses for a moment; on a Mac it fails at once', () => {
  const w = fakeWorld()
  const file = path.join(w.home, 'goals', 'x.md')
  mkdirSync(path.dirname(file))
  let tries = 0
  const real = fsOps.rename
  asWindows(() => atomicWriteAbs(file, 'hello'), { rename: (a, b) => (++tries < 3 ? (() => { throw err('EBUSY') })() : real(a, b)) })
  assert.equal(readFileSync(file, 'utf8'), 'hello')
  assert.equal(tries, 3)
  const saved = fsOps.rename
  fsOps.rename = () => { throw err('EBUSY') }
  try {
    assert.throws(() => atomicWriteAbs(file, 'again'), /EBUSY/)
  } finally {
    fsOps.rename = saved
  }
  assert.equal(readFileSync(file, 'utf8'), 'hello')
  assert.deepEqual(readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp-')), [])
})

test('state commit on Windows: a link() refused for a moment is retried and counts once', () => {
  const w = fakeWorld()
  updateState(w.home, (s) => ({ ...s, n: 1 }), w.env)
  const real = fsOps.link
  let fails = 2
  let runs = 0
  asWindows(() => updateState(w.home, (s) => (runs++, { ...s, n: s.n + 1 }), w.env), { link: (a, b) => (fails-- > 0 ? (() => { throw err('EPERM') })() : real(a, b)) })
  assert.equal(readState(w.home).n, 2)
  assert.equal(runs, 1)
})

test('state commit on Windows: a link() that stays refused never commits, then the update fails', () => {
  const w = fakeWorld()
  updateState(w.home, (s) => ({ ...s, n: 1 }), w.env)
  assert.throws(() => asWindows(() => updateState(w.home, (s) => ({ ...s, n: 99 }), w.env), { link: () => { throw err('EBUSY') } }), /kept losing the race/)
  assert.equal(readState(w.home).n, 1)
  assert.deepEqual(readdirSync(path.join(w.home, 'mind', 'state')).filter((f) => f.startsWith('.tmp-')), [])
})

test('state commit on a volume without hard links fails closed with a clear error', () => {
  const w = fakeWorld()
  assert.throws(() => asWindows(() => updateState(w.home, (s) => ({ ...s, n: 1 }), w.env), { link: () => { throw err('ENOTSUP') } }), /needs a file system with hard links/)
})

// Review round 1, P1: an unreadable version is not a deleted one. With the
// newest version corrupt and the next one refused (EPERM/EBUSY/EACCES after
// the retries), reading must fail, not fall back to an older snapshot that
// the next commit would install over the newer change. On a Mac too. Fails
// on cb5980f, which read such a version as gone and returned n = 1.
test('an unreadable state version fails the read and the update; it is never skipped', () => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    for (const win of [true, false]) {
      const w = fakeWorld()
      for (let i = 1; i <= 3; i++) updateState(w.home, (s) => ({ ...s, n: i }), w.env)
      const dir = path.join(w.home, 'mind', 'state')
      const names = () => readdirSync(dir).filter((f) => /^\d{12}\.json$/.test(f)).sort()
      writeFileSync(path.join(dir, names().at(-1)), '{bad')
      const below = names().at(-2)
      const before = names()
      const real = fsOps.readFile
      const refuse = { readFile: (p, ...r) => (String(p).endsWith(below) ? (() => { throw err(code) })() : real(p, ...r)) }
      const run = (fn) => {
        if (win) return asWindows(fn, refuse)
        fsOps.readFile = refuse.readFile
        try {
          return fn()
        } finally {
          fsOps.readFile = real
        }
      }
      assert.throws(() => run(() => readState(w.home, w.env)), new RegExp(code), `${code} read, ${win ? 'win32' : 'darwin'}`)
      assert.throws(() => run(() => updateState(w.home, (s) => ({ ...s, n: 99 }), w.env)), new RegExp(code), `${code} update, ${win ? 'win32' : 'darwin'}`)
      assert.deepEqual(names(), before, 'nothing committed')
      // Once the file reads again, the newest valid state (n = 2) is back.
      assert.equal(readState(w.home, w.env).n, 2)
    }
  }
})

// Pruning runs after a commit; a file it cannot read stops it, and never turns
// a committed update into an error the caller would retry (and apply twice).
test('an unreadable old version during pruning does not undo or repeat a commit', () => {
  const w = fakeWorld()
  const env = { ...w.env, ORCA_GOALS_STATE_PRUNE_AGE_MS: '0' }
  for (let i = 1; i <= 15; i++) updateState(w.home, (s) => ({ ...s, n: i }), env)
  const dir = path.join(w.home, 'mind', 'state')
  const oldest = readdirSync(dir).filter((f) => /^\d{12}\.json$/.test(f)).sort()[0]
  const real = fsOps.readFile
  let runs = 0
  asWindows(() => updateState(w.home, (s) => (runs++, { ...s, n: s.n + 1 }), env), { readFile: (p, ...r) => (String(p).endsWith(oldest) ? (() => { throw err('EPERM') })() : real(p, ...r)) })
  assert.equal(runs, 1)
  assert.equal(readState(w.home, env).n, 16)
})

// --- agent-aware job arguments ------------------------------------------------

test('launchFor: Claude takes the Claude settings; Codex and Copilot only what agentModels names', () => {
  assert.deepEqual(launchFor('claude', {}), { model: 'claude-opus-5-5', effort: 'high' })
  assert.deepEqual(launchFor('claude', { model: 'opus', effort: 'high' }), { model: 'opus', effort: 'high' })
  assert.deepEqual(launchFor('codex', { model: 'opus', effort: 'high' }), { model: null, effort: null })
  assert.deepEqual(launchFor('copilot', {}), { model: null, effort: null })
  assert.deepEqual(launchFor('copilot', { agentModels: 'copilot=gpt-6.1-sol:high, codex=gpt-6.1-terra' }), { model: 'gpt-6.1-sol', effort: 'high' })
  assert.deepEqual(launchFor('codex', { agentModels: 'copilot=gpt-6.1-sol:high, codex=gpt-6.1-terra' }), { model: 'gpt-6.1-terra', effort: null })
  assert.throws(() => parseAgentModels('copilot'), /bad agent model/)
  assert.throws(() => parseAgentModels('copilot=gpt 6'), /bad agent model/)
})

test('createArgs passes --model and --effort only for an agent with a launch', () => {
  const base = { bot: 'ResearchBot', home: RESEARCH_BOT, nodePath: PF_NODE, platform: 'win32' }
  const claude = createArgs('AlphaBot', jobSpec('dream', { ...base, bot: 'AlphaBot', agent: 'claude', settings: {} }))
  assert.deepEqual(claude.slice(-4), ['--model', 'claude-opus-5-5', '--effort', 'high'])
  const copilot = createArgs('ResearchBot', jobSpec('dream', { ...base, agent: 'copilot', settings: {} }))
  assert.equal(copilot.includes('--model'), false)
  assert.equal(copilot.includes('--effort'), false)
  assert.equal(copilot[copilot.indexOf('--precheck') + 1], `call "${PF_NODE}" ${RESEARCH_BOT}\\mind\\bin\\precheck.mjs --bot ResearchBot --job dream`)
  const codex = createArgs('BuildBot', jobSpec('study', { ...base, bot: 'BuildBot', agent: 'codex', settings: { agentModels: 'codex=gpt-6.1-terra:medium' } }))
  assert.deepEqual(codex.slice(-4), ['--model', 'gpt-6.1-terra', '--effort', 'medium'])
  const checkin = createArgs('ResearchBot', checkinSpec({ ...base, agent: 'copilot', slug: 'learn-rust', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', item: 4 }))
  assert.equal(checkin.includes('--model'), false)
  assert.deepEqual(checkin.slice(-2), ['--item', '4'])
})

test('reconcile reads Orca\'s listing (precheck object, agentSetup) and makes no edit when nothing drifted', () => {
  const spec = jobSpec('dream', { bot: 'AlphaBot', home: '/srv/example/.orca/bots/alphabot', nodePath: '/opt/homebrew/bin/node', settings: { model: 'opus', effort: 'medium' }, agent: 'claude', platform: 'darwin' })
  const listed = {
    id: 'a1',
    name: spec.name,
    prompt: spec.prompt,
    rrule: spec.rrule,
    enabled: true,
    precheck: { command: spec.precheck, timeoutSeconds: 60 },
    bot: { botId: BOT_ID, runsIn: 'new', resultsTo: 'none', agentSetup: { agent: 'claude', launch: { model: 'opus', options: { effort: 'medium' } } } },
  }
  assert.equal(precheckOf(listed), spec.precheck)
  assert.deepEqual(launchOf(listed), { agent: 'claude', model: 'opus', effort: 'medium', listed: true })
  // No edit; a job with no launch record only gets its record written.
  assert.deepEqual(reconcileJob({ bot: 'AlphaBot', botId: BOT_ID, automations: [listed], job: 'dream', spec }).map(step => [step.kind, Boolean(step.args)]), [['record-job-launch', false]])
  assert.deepEqual(reconcileJob({ bot: 'AlphaBot', botId: BOT_ID, automations: [listed], job: 'dream', spec, applied: { agent: 'claude', model: 'opus', effort: 'medium' } }), [])
})

test('reconcile moves a job pinned to Claude onto a Copilot bot\'s own model, and onto a named one', () => {
  const pinned = (spec) => ({
    id: 'a1',
    name: spec.name,
    prompt: spec.prompt,
    rrule: spec.rrule,
    enabled: true,
    precheck: { command: spec.precheck, timeoutSeconds: 60 },
    bot: { botId: BOT_ID, agentSetup: { agent: 'claude', launch: { model: 'sonnet', options: { effort: 'medium' } } } },
  })
  const own = jobSpec('dream', { bot: 'ResearchBot', home: RESEARCH_BOT, nodePath: PF_NODE, settings: {}, agent: 'copilot', platform: 'win32' })
  const [e1] = reconcileJob({ bot: 'ResearchBot', botId: BOT_ID, automations: [pinned(own)], job: 'dream', spec: own })
  assert.deepEqual(e1.args, ['automations', 'edit', 'a1', '--agent', 'bot'])
  const named = jobSpec('dream', { bot: 'ResearchBot', home: RESEARCH_BOT, nodePath: PF_NODE, settings: { agentModels: 'copilot=gpt-6.1-sol:high' }, agent: 'copilot', platform: 'win32' })
  const [e2] = reconcileJob({ bot: 'ResearchBot', botId: BOT_ID, automations: [pinned(named)], job: 'dream', spec: named })
  assert.deepEqual(e2.args, ['automations', 'edit', 'a1', '--agent', 'copilot', '--model', 'gpt-6.1-sol', '--effort', 'high'])
  assert.deepEqual(e2.spec, { agent: 'copilot', model: 'gpt-6.1-sol', effort: 'high' })
  // Already on the bot's own model: nothing to do.
  const clean = { ...pinned(own), bot: { botId: BOT_ID } }
  assert.deepEqual(reconcileJob({ bot: 'ResearchBot', botId: BOT_ID, automations: [clean], job: 'dream', spec: own, applied: { agent: 'copilot', model: null, effort: null } }), [])
})

test('enrolling a Copilot bot: no Claude model, its agent recorded, and a moved node replaces the MCP entry', async () => {
  const w = copilotWorld()
  const orca = fakeOrca({ tools: { agent: 'copilot', own: [{ name: 'orca-goals', detail: `/old/node ${path.join(w.home, 'mind', 'bin', 'mcp.mjs')} --bot ResearchBot` }] } })
  const p = await plan({ bot: 'ResearchBot', orca, pluginRoot, nodePath: process.execPath })
  assert.equal(p.agent, 'copilot')
  const kinds = p.steps.map((s) => s.kind)
  assert.ok(kinds.indexOf('remove-mcp') >= 0 && kinds.indexOf('remove-mcp') < kinds.indexOf('add-mcp'))
  await apply(p, { orca, pluginRoot })
  for (const a of orca.state.automations) {
    assert.equal(a.model, undefined, a.name)
    assert.equal(a.effort, undefined, a.name)
  }
  assert.deepEqual(readState(w.home).jobSettings.dream, { agent: 'copilot', model: null, effort: null, requestedSchedule: 'FREQ=DAILY;BYHOUR=4;BYMINUTE=0' })
  assert.deepEqual(orca.state.tools.own.map((t) => t.detail), [`${process.execPath} ${path.join(w.home, 'mind', 'bin', 'mcp.mjs')} --bot ResearchBot --bot-id=00000000-0000-4000-8000-000000000001`])
  // A second reconcile changes nothing in Orca.
  const again = await plan({ bot: 'ResearchBot', orca, pluginRoot, nodePath: process.execPath })
  assert.deepEqual(again.steps.filter((s) => s.args), [])
})

// --- agent-neutral approval session and digest -------------------------------

test('a Copilot bot\'s approval session comes from ORCA_AGENT_SESSION_ID and Orca\'s chat list, and fails closed', async () => {
  const w = copilotWorld()
  const chatId = '11111111-2222-4333-8444-555555555555'
  const runId = '66666666-2222-4333-8444-555555555555'
  const orca = fakeOrca({ chats: [{ id: chatId, title: 'Home', lastActivityAt: 1 }, { id: runId, title: 'orca-goals: dream run 3', lastActivityAt: 2 }] })
  const ctx = (env) => sessionContext(w.home, { ...w.env, ...env }, { orca })
  assert.match((await ctx({})).reason, /no Orca session id/)
  assert.match((await ctx({ CLAUDE_CODE_SESSION_ID: 'abcdefgh-claude' })).reason, /no Orca session id/)
  assert.match((await ctx({ ORCA_AGENT_SESSION_ID: '99999999-2222-4333-8444-555555555555' })).reason, /not one of the bot's open chats/)
  assert.match((await ctx({ ORCA_AGENT_SESSION_ID: runId })).reason, /background run/)
  assert.deepEqual(await ctx({ ORCA_AGENT_SESSION_ID: chatId }), { sessionId: chatId, title: 'Home', chat: true })
  orca.state.chatsError = 'boom'
  assert.match((await ctx({ ORCA_AGENT_SESSION_ID: chatId })).reason, /could not read the bot's chats/)
})

test('a Copilot bot\'s gated tool asks for the owner\'s line from a chat and refuses without a session', async () => {
  const w = copilotWorld()
  const chatId = '11111111-2222-4333-8444-555555555555'
  const orca = fakeOrca({ chats: [{ id: chatId, title: 'Home', lastActivityAt: 1 }] })
  const tools = (env) => Object.fromEntries(allTools({ bot: 'ResearchBot', home: w.home, env: { ...w.env, ...env }, clock: () => new Date('2026-11-30T10:00:00'), session: {}, nodePath: PF_NODE, orca }).map((x) => [x.name, x.handler]))
  const goal = { title: 'Learn Rust', kind: 'learning', outcome: 'Ship one tool.', item: 7 }
  const none = tools({})
  none.goal_search({ query: 'rust' })
  await assert.rejects(none.goal_create(goal), /no Orca session id/)
  const chat = tools({ ORCA_AGENT_SESSION_ID: chatId })
  chat.goal_search({ query: 'rust' })
  const first = await chat.goal_create(goal)
  assert.equal(first.needs_approval, true)
  assert.match(first.phrase, /^approve goal learn-rust [A-Z0-9]{6}$/)
})

test('a Copilot bot\'s digest is read through Orca: chat text only, own runs and old chats skipped', async () => {
  const w = copilotWorld()
  const now = new Date('2026-11-30T04:00:00')
  const recent = now.getTime() - 3600000
  const orca = fakeOrca({
    chats: [
      { id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'Home', lastActivityAt: recent },
      { id: 'aaaaaaaa-0000-4000-8000-000000000002', title: 'orca-goals: dream run 1', lastActivityAt: recent },
      { id: 'aaaaaaaa-0000-4000-8000-000000000003', title: 'Old chat', lastActivityAt: 0 },
      { id: 'aaaaaaaa-0000-4000-8000-000000000004', title: 'Unreadable', lastActivityAt: recent },
    ],
  })
  orca.state.reads['aaaaaaaa-0000-4000-8000-000000000001'] = {
    agent: 'copilot',
    entries: [
      { kind: 'message', role: 'user', text: 'Can you check the build?' },
      { kind: 'tool', name: 'powershell', state: 'completed' },
      { kind: 'message', role: 'assistant', text: 'The build is green.' },
    ],
  }
  orca.state.reads['aaaaaaaa-0000-4000-8000-000000000002'] = { entries: [{ kind: 'message', role: 'assistant', text: 'SHOULD NOT APPEAR' }] }
  const r = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now, env: w.env })
  assert.equal(r.run, true)
  const text = readFileSync(r.digest.path, 'utf8')
  assert.match(text, /read through Orca/)
  assert.match(text, /human-request/)
  assert.match(text, /Can you check the build\?/)
  assert.match(text, /bot-response/)
  assert.match(text, /The build is green\./)
  assert.doesNotMatch(text, /SHOULD NOT APPEAR|powershell|Old chat/)
  assert.match(text, /1 chat\(s\) could not be read/)
  assert.equal(orca.calls.filter((c) => c[0] === 'agent').length, 2)
})

test('run_report on Windows returns a PowerShell delivery runner with a durable UTF-8 body', () => {
  const w = copilotWorld()
  const t = Object.fromEntries(allTools({ bot: 'ResearchBot', home: w.home, clock: () => new Date('2026-11-30T10:00:00') }).map((x) => [x.name, x.handler]))
  const body = 'Line one with "quotes" and it\'s fine.\nLine two.'
  const r = asWindows(() => t.run_report({ job: 'dream', status: 'ok', summary: 'Done.', message: { kind: 'lead', subject: 'A "lead"', body } }))
  assert.equal(r.message, 'send')
  assert.equal(r.shell, 'powershell')
  assert.match(r.command, /^& /)
  assert.ok(r.command.includes('deliver.mjs'))
  assert.match(r.command, /--bot ResearchBot --bot-id=00000000-0000-4000-8000-000000000001 --token /)
  const entry = Object.values(readState(w.home).inbox)[0]
  const file = path.join(w.home, 'mind', 'inbox', `${entry.id}.md`)
  assert.ok(existsSync(file))
  assert.ok(readFileSync(file, 'utf8').includes(body))
  assert.equal(entry.body, body)
})

// Review round 1, P2: on Windows the day's one send is reserved before the
// body file is written; if that write fails, the reservation is given back so
// a retry can still send. Fails on cb5980f, where the retry held.
test('run_report on Windows releases the day\'s send when the body file cannot be written', () => {
  const w = copilotWorld()
  const t = Object.fromEntries(allTools({ bot: 'ResearchBot', home: w.home, clock: () => new Date('2026-11-30T10:00:00') }).map((x) => [x.name, x.handler]))
  const message = { kind: 'lead', subject: 'A lead', body: 'Body text.' }
  const real = fsOps.rename
  const failBody = { rename: (a, b) => (String(b).replaceAll('\\', '/').includes('/mind/inbox/') ? (() => { throw err('EIO') })() : real(a, b)) }
  assert.throws(() => asWindows(() => t.run_report({ job: 'dream', status: 'ok', summary: 'Done.', message }), failBody), /EIO/)
  assert.equal(existsSync(path.join(w.home, 'mind', 'messages', '2026-11-30.sent')), false)
  const retry = asWindows(() => t.run_report({ job: 'dream', status: 'ok', summary: 'Done.', message }))
  assert.equal(retry.message, 'send')
  assert.ok(retry.command.includes('deliver.mjs'))
  assert.match(retry.command, /--token /)
  assert.equal(asWindows(() => t.run_report({ job: 'dream', status: 'ok', summary: 'Done.', message })).message, 'hold')
})

// Review round 1, P1: a chat Orca could not read is left out of the digest,
// so a successful run must not move the watermark past it; the next digest
// reads it. Fails on cb5980f, which recorded the newest activity of all chats.
test('a chat that could not be read stays in the next digest', async () => {
  const w = copilotWorld()
  const tools = (iso) => Object.fromEntries(allTools({ bot: 'ResearchBot', home: w.home, env: w.env, clock: () => new Date(iso) }).map((x) => [x.name, x.handler]))
  const day = new Date('2026-11-30T04:00:00').getTime()
  const readable = 'bbbbbbbb-0000-4000-8000-000000000001'
  const flaky = 'bbbbbbbb-0000-4000-8000-000000000002'
  const orca = fakeOrca({
    chats: [
      { id: flaky, title: 'Flaky', lastActivityAt: day - 7200000 },
      { id: readable, title: 'Home', lastActivityAt: day - 3600000 },
    ],
  })
  orca.state.reads[readable] = { entries: [{ kind: 'message', role: 'user', text: 'First chat text.' }] }
  const r1 = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(day), env: w.env })
  assert.equal(r1.run, true)
  assert.match(readFileSync(r1.digest.path, 'utf8'), /1 chat\(s\) could not be read/)
  assert.ok(r1.pending < day - 7200000, 'the watermark may only move to before the unread chat')
  reportConsumed(w, '2026-11-30T04:30:00')
  assert.ok(readState(w.home, w.env).watermarks.dream < day - 7200000)
  // Next night the chat reads; it is in the digest although nothing new happened in it.
  orca.state.reads[flaky] = { entries: [{ kind: 'message', role: 'assistant', text: 'The text that was missed.' }] }
  const r2 = await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(day + 86400000), env: w.env })
  assert.equal(r2.run, true)
  assert.match(readFileSync(r2.digest.path, 'utf8'), /The text that was missed\./)
  assert.equal(r2.pending, day - 3600000)
  reportConsumed(w, '2026-12-01T04:30:00')
  assert.equal(readState(w.home, w.env).watermarks.dream, day - 3600000)
  // All read: a quiet night skips.
  assert.equal((await runPrecheck({ bot: 'ResearchBot', job: 'dream', home: w.home, orca, now: new Date(day + 2 * 86400000), env: w.env })).run, false)
})
