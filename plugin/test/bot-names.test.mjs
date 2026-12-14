// Bot names with spaces, apostrophes, commas and non-ASCII letters, through
// every path a name takes: the settings lists, the bot home, enrollment, the
// precheck and MCP command lines, and the shell scripts. All names are synthetic.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { botArgs, botFolder, formatBotList, parseBotList } from '../lib/bot-names.mjs'
import { apply, mcpArgv, mcpCommand, plan } from '../lib/enroll.mjs'
import { deliveryCommand } from '../lib/inbox.mjs'
import { createJobAutomation, precheckCommand } from '../lib/jobs.mjs'
import { HOST, psq } from '../lib/platform.mjs'

test('automation readback verifies equals-form bot IDs', async () => {
  const automation = { id: 'job', name: 'check-in', bot: { botId: '--fixture' } }
  const cli = { call: async () => ({ automation }), listAutomations: async () => [automation] }
  const args = ['automations', 'create', '--name', automation.name, ...botArgs('--fixture')]
  assert.equal((await createJobAutomation(cli, args)).automation, automation)
  await assert.rejects(createJobAutomation(cli, [...args.slice(0, -1), '--bot=other']), /not found/)
})
import { flagFromSetting, knowledgeFlag } from '../lib/knowledge/host.mjs'
import { botHome } from '../lib/paths.mjs'
import { parseFrontmatter, renderFrontmatter } from '../lib/tools/proposals.mjs'
import { main as runNowScript } from '../scripts/run-now.mjs'
import activate, { deactivate, enrolledBots } from '../worker.mjs'
import { BOT_ID, fakeHost, fakeOrca, fakeWorld, orcaSplit, SYMLINK_SKIP, testTempDir } from './helpers.mjs'

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX shell' : false }

// Each name with the folder Orca gives its home.
const NAMES = [
  ['Bot With Spaces', 'bot-with-spaces'],
  ["Helper on Example's Desk", 'helper-on-example-s-desk'],
  ['Bót Ünïcode 机', 'bot-unicode'],
]

function botDir(root, folder, json) {
  mkdirSync(join(root, folder), { recursive: true })
  if (json) writeFileSync(join(root, folder, 'bot.json'), JSON.stringify(json))
  return join(root, folder)
}

test('a bot list keeps names with spaces, apostrophes and non-ASCII letters, and quotes a comma', () => {
  assert.deepEqual(parseBotList(" Plainbot, Bot With Spaces ,Helper on Example's Desk,, Bót Ünïcode 机 "), ['Plainbot', 'Bot With Spaces', "Helper on Example's Desk", 'Bót Ünïcode 机'])
  assert.deepEqual(parseBotList('"Comma, Bot" , "Say ""hi""", Plainbot'), ['Comma, Bot', 'Say "hi"', 'Plainbot'])
  const names = ['Plainbot', 'Bot With Spaces', "Helper on Example's Desk", 'Comma, Bot', 'Say "hi"', '-dash']
  assert.deepEqual(parseBotList(formatBotList(names)), names)
  // Not names Orca accepts: a control character, and more than 64 characters.
  assert.throws(() => parseBotList('Plainbot, Bell\u0007Bot'), /not a bot name/)
  assert.throws(() => parseBotList(`Plainbot, ${'x'.repeat(65)}`), /not a bot name/)
  assert.deepEqual(parseBotList(' , Plainbot,,'), ['Plainbot'])
})

test('the Knowledge bots setting matches names with spaces without regard to case', () => {
  assert.equal(flagFromSetting("Helper on Example's Desk", "Plainbot, helper on example's desk"), true)
  assert.equal(flagFromSetting('Bot With Spaces', 'Bot, With, Spaces'), false)
  assert.equal(flagFromSetting('Comma, Bot', 'Plainbot, "Comma, Bot"'), true)
})

test('the home folder of a name follows Orca\'s folder naming', () => {
  for (const [name, folder] of NAMES) assert.equal(botFolder(name), folder, name)
  assert.equal(botFolder('机器人'), 'bot')
  assert.equal(botFolder('Con'), 'con-bot')
  assert.equal(botFolder('My_Bot'), 'my-bot')
  assert.equal(botFolder(`${'a'.repeat(39)} tail`), 'a'.repeat(39))
})

test('botHome finds a home by the name in its bot.json and never leaves the bots root', () => {
  const root = testTempDir()
  const env = { ORCA_GOALS_BOTS_ROOT: root }
  for (const [name, folder] of NAMES) {
    botDir(root, folder, { id: 'x', name })
    assert.equal(botHome(name, env), join(root, folder), name)
  }
  // The folder Orca would derive belongs to another bot, so this one got -2.
  botDir(root, 'second-bot', { id: 'a', name: 'Second Bot!' })
  botDir(root, 'second-bot-2', { id: 'b', name: 'Second Bot' })
  assert.equal(botHome('Second Bot', env), join(root, 'second-bot-2'))
  // A renamed bot keeps its folder.
  botDir(root, 'first-name', { id: 'c', name: "Renamed Owner's Bot" })
  assert.equal(botHome("Renamed Owner's Bot", env), join(root, 'first-name'))
  // A setting typed in another case still finds the home.
  assert.equal(botHome('bot with spaces', env), join(root, 'bot-with-spaces'))
  // A plain name keeps its lowercased folder, with or without a bot.json.
  assert.equal(botHome('Plainbot', env), join(root, 'plainbot'))
  assert.equal(botHome('My_Bot', env), join(root, 'my_bot'))
  // No name is used as a path.
  for (const name of ['../x', '..', '/etc/passwd', 'a/../../b', 'C:\\x', '.']) assert.equal(dirname(botHome(name, env)), root, name)
  for (const bad of ['', ' padded ', 'line\nbreak', 'nul\0', 'x'.repeat(65), null, undefined, 7]) assert.throws(() => botHome(bad, env), /bad bot name/, String(bad))
})

test('botHome never hands back the home of a bot with another name', () => {
  const root = testTempDir()
  const env = { ORCA_GOALS_BOTS_ROOT: root }
  botDir(root, 'helper-bot', { id: 'a', name: 'Helper Bot' })
  // Same folder slug, no home of its own: fail rather than act on Helper Bot.
  assert.throws(() => botHome('Helper Bot!', env), /belongs to another bot/)
  assert.equal(botHome('Helper Bot', env), join(root, 'helper-bot'))
  // An occupied folder without a readable name is not free either.
  mkdirSync(join(root, 'odd-bot'))
  writeFileSync(join(root, 'odd-bot', 'bot.json'), '{')
  assert.throws(() => botHome('Odd Bot', env), /belongs to another bot/)
})

test('botHome prefers the exact name and rejects a folded name two homes share', () => {
  const root = testTempDir()
  const env = { ORCA_GOALS_BOTS_ROOT: root }
  const nfc = 'Caf\u00e9'
  const nfd = 'Cafe\u0301'
  for (const [folder, name] of [['cafe', nfc], ['cafe-2', nfd]]) {
    botDir(root, folder, { id: folder, name })
    mkdirSync(join(root, folder, 'mind'))
    writeFileSync(join(root, folder, 'mind', 'VERSION'), '1\n')
  }
  assert.equal(botHome(nfc, env), join(root, 'cafe'))
  assert.equal(botHome(nfd, env), join(root, 'cafe-2'))
  assert.throws(() => botHome('CAF\u00c9', env), /more than one bot home/)
  assert.deepEqual(enrolledBots(env).sort(), [nfc, nfd].sort())
  // With one home, a folded name still finds it.
  const one = testTempDir()
  botDir(one, 'cafe-2', { id: 'x', name: nfd })
  assert.equal(botHome('CAF\u00c9', { ORCA_GOALS_BOTS_ROOT: one }), join(one, 'cafe-2'))
  // Knowledge bots resolves each entry the same way: one exact spelling
  // selects one twin, and a folded spelling both share selects neither.
  assert.equal(flagFromSetting(nfc, nfc, env), true)
  assert.equal(flagFromSetting(nfd, nfc, env), false)
  assert.equal(flagFromSetting(nfd, `Plainbot, ${nfd}`, env), true)
  assert.equal(flagFromSetting(nfc, `Plainbot, ${nfd}`, env), false)
  assert.equal(flagFromSetting(nfc, 'CAF\u00c9', env), false)
  assert.equal(flagFromSetting(nfd, 'CAF\u00c9', env), false)
  assert.equal(flagFromSetting(nfd, 'CAF\u00c9', { ORCA_GOALS_BOTS_ROOT: one }), true)
})

test('botHome returns one home under the spelling the directory lists', () => {
  const root = testTempDir()
  const env = { ORCA_GOALS_BOTS_ROOT: root }
  botDir(root, 'Helper', { id: 'a', name: 'Helper' })
  botDir(root, 'other', { id: 'b', name: 'Other' })
  mkdirSync(join(root, 'Helper', 'mind'))
  writeFileSync(join(root, 'Helper', 'mind', 'VERSION'), '1\n')
  // On a case-insensitive file system "helper" also reaches this folder; it
  // is still one home, under its listed name.
  assert.equal(botHome('Helper', env), join(root, 'Helper'))
  assert.equal(botHome('HELPER', env), join(root, 'Helper'))
  assert.deepEqual(enrolledBots(env), ['Helper'])
})

async function mcpInitialize(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca', CLAUDE_CODE_SESSION_ID: '', ORCA_AGENT_SESSION_ID: '' } })
  let out = ''
  let errOut = ''
  child.stdout.on('data', d => (out += d))
  child.stderr.on('data', d => (errOut += d))
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
  const started = Date.now()
  try {
    await new Promise((resolve, reject) => {
      const tick = () => (out.includes('\n') ? resolve() : Date.now() - started > 20000 || child.exitCode !== null ? reject(new Error(`the MCP server gave no answer: ${errOut}`)) : setTimeout(tick, 10))
      tick()
    })
  } finally {
    child.kill()
  }
  return JSON.parse(out.split('\n')[0])
}

for (const [name, folder] of NAMES) {
  test(`a bot named ${JSON.stringify(name)} enrolls, runs and unenrolls`, posixOnly, async () => {
    const w = fakeWorld({ bot: name, folder })
    const cli = fakeOrca()
    const { host, handlers, requests } = fakeHost({ bots: `Plainbot, ${name}`, knowledgeBots: name })
    activate(host, { cli, env: w.env })
    deactivate()

    const out = await handlers.reconcile()
    assert.match(out, new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: \\d+ steps`, 'm'))
    // Every orca call names the bot as one argv item.
    const creates = cli.calls.filter(a => a[0] === 'automations' && a[1] === 'create')
    assert.equal(creates.length, 7)
    for (const args of [...creates, cli.calls.find(a => a[1] === 'tools' && a[2] === 'add')]) assert.equal(args[args.indexOf('--bot') + 1], BOT_ID)
    assert.equal(knowledgeFlag(w.home), true)
    assert.equal(parseFrontmatter(readFileSync(join(w.home, 'proposals/soul', readdirSync(join(w.home, 'proposals/soul'))[0]), 'utf8')).data.bot, name)

    // The MCP registration is the same argv Orca lists, so a second reconcile
    // changes no automation and no tool.
    const node = cli.state.automations[0].precheck.command ?? cli.state.automations[0].precheck
    assert.equal(cli.state.tools.own[0].detail, [orcaSplit(node)[0], join(w.home, 'mind/bin/mcp.mjs'), '--bot', name, `--bot-id=${BOT_ID}`].join(' '))
    const again = await plan({ bot: name, orca: cli, pluginRoot, env: w.env, settings: { knowledgeBots: name } })
    assert.deepEqual(again.steps.filter(s => s.args).map(s => s.kind), [])

    // The MCP server starts for the name the registration passes.
    const hello = await mcpInitialize(join(w.home, 'mind/bin/mcp.mjs'), ['--bot', name], w.env)
    assert.equal(hello.result.serverInfo.name, 'orca-goals')

    // The default bot selection finds the enrolled home again.
    assert.deepEqual(enrolledBots(w.env), [name])
    const upgraded = fakeHost({})
    activate(upgraded.host, { cli, env: w.env })
    deactivate()
    assert.deepEqual((await upgraded.requests['mind.overview']({ refreshMirrors: false })).bots.map(b => [b.bot, b.enrolled]), [[name, true]])
    assert.equal((await requests['mind.run']({ bot: name, job: 'dream' })).started, cli.state.automations.find(a => a.name === 'orca-goals: dream').id)
    const lines = []
    await runNowScript(['--bot', name, '--job', 'study'], { orca: cli, env: w.env, output: line => lines.push(line) })
    assert.equal(JSON.parse(lines[0]).started, cli.state.automations.find(a => a.name === 'orca-goals: study').id)

    // The precheck line, run by a real shell, reaches this bot's home: a
    // paused bot answers "paused" before any Orca call.
    assert.match(await upgraded.handlers.pause(), /: paused 7 automations/)
    const precheck = cli.state.automations.find(a => a.name === 'orca-goals: dream').precheck
    const run = spawnSync('/bin/sh', ['-c', precheck.command ?? precheck], { env: { ...process.env, ...w.env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca' }, encoding: 'utf8' })
    assert.equal(JSON.parse(run.stdout).reason, 'paused', run.stderr)

    assert.match(await handlers.unenroll(), /: removed:/)
    assert.deepEqual(enrolledBots(w.env), [])
  })
}

test('a name with a comma works when the Bots setting quotes it, and in the default selection', async () => {
  const name = 'Comma, Bot'
  const w = fakeWorld({ bot: name, folder: 'comma-bot' })
  const cli = fakeOrca()
  const { host, handlers } = fakeHost({ bots: 'Plainbot, "Comma, Bot"' })
  activate(host, { cli, env: w.env })
  deactivate()
  assert.match(await handlers.reconcile(), /^Comma, Bot: \d+ steps/m)
  const upgraded = fakeHost({})
  activate(upgraded.host, { cli, env: w.env })
  deactivate()
  assert.match(await upgraded.handlers.pause(), /^Comma, Bot: paused 7 automations$/)
})

test('command lines carry a name with spaces and an apostrophe as one argument on each platform', () => {
  const name = "Helper on Example's Desk"
  const home = '/bots/helper-on-example-s-desk'
  assert.deepEqual(orcaSplit(precheckCommand({ nodePath: '/usr/bin/node', home, bot: name, job: 'dream', platform: 'darwin' }), 'darwin').slice(2), ['--bot', name, '--job', 'dream'])
  assert.deepEqual(orcaSplit(mcpCommand('/usr/bin/node', home, name, 'darwin'), 'darwin'), mcpArgv('/usr/bin/node', home, name, 'darwin'))
  const winHome = 'C:\\bots\\helper-on-example-s-desk'
  assert.ok(precheckCommand({ nodePath: 'C:\\node\\node.exe', home: winHome, bot: name, job: 'dream', platform: 'win32' }).includes(`--bot "${name}" --job dream`))
  assert.deepEqual(orcaSplit(mcpCommand('C:\\node\\node.exe', winHome, name, 'win32'), 'win32'), mcpArgv('C:\\node\\node.exe', winHome, name, 'win32'))
})

test('the delivery command the bot runs quotes the name for its shell', posixOnly, () => {
  const name = "Helper on Example's Desk"
  const w = fakeWorld({ bot: name, folder: 'helper-on-example-s-desk' })
  const { command } = deliveryCommand(w.home, name, { token: 'token-1' }, w.env)
  const argv = spawnSync('/bin/sh', ['-c', `set -- ${command}; printf '%s\\n' "$@"`], { encoding: 'utf8' }).stdout.split('\n').slice(2, 7)
  assert.deepEqual(argv, ['--bot', name, `--bot-id=${BOT_ID}`, '--token', 'token-1'])
})

test('a name that starts with a hyphen cannot be read as an option by the scripts', () => {
  assert.deepEqual(botArgs('Bot With Spaces'), ['--bot', 'Bot With Spaces'])
  const argv = mcpArgv('/usr/bin/node', '/bots/x', '-x --job')
  assert.equal(parseArgs({ args: argv.slice(2), options: { bot: { type: 'string' } } }).values.bot, '-x --job')
})

test('PowerShell arguments keep every single-quote character as data', () => {
  for (const q of ["'", '\u2018', '\u2019', '\u201a', '\u201b']) assert.equal(psq(`Owner${q}s Bot`), `'Owner${q}${q}s Bot'`)
  const name = 'Owner\u2019s Bot'
  const w = fakeWorld({ bot: name, folder: 'owner-s-bot' })
  const saved = HOST.platform
  HOST.platform = 'win32'
  let delivery
  try {
    delivery = deliveryCommand(w.home, name, { token: 'token-1' }, w.env)
  } finally {
    HOST.platform = saved
  }
  assert.equal(delivery.shell, 'powershell')
  assert.ok(delivery.command.includes(`--bot 'Owner\u2019\u2019s Bot' --bot-id=${BOT_ID} --token token-1`), delivery.command)
  // Where PowerShell is installed, a native program receives each name as
  // one argument: deliver.mjs here prints its argv.
  const names = [name, '@helper', 'a,b', '1e3', '-1', '$x', '`n', '--%', 'x;y', '(x)']
  mkdirSync(join(w.home, 'mind', 'bin'), { recursive: true })
  writeFileSync(join(w.home, 'mind', 'bin', 'deliver.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
  for (const bot of names) {
    HOST.platform = 'win32'
    let line
    try {
      line = deliveryCommand(w.home, bot, { token: 'token-1' }, w.env).command
    } finally {
      HOST.platform = saved
    }
    const run = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', line], { encoding: 'utf8' })
    if (run.error?.code === 'ENOENT') return
    assert.deepEqual(JSON.parse(run.stdout), [...botArgs(bot), `--bot-id=${BOT_ID}`, '--token', 'token-1'], `${bot}: ${line} ${run.stderr}`)
  }
})

test('a broken bot list selects no bot, not even a fragment of a name', async () => {
  for (const bad of ['"Helper, Research Bot', 'Plainbot, "Comma, Bot', '"Helper" Bot, Plainbot', 'Say "hi"']) {
    assert.throws(() => parseBotList(bad), /bad bot list/, bad)
    assert.equal(flagFromSetting('Research Bot', bad), undefined, bad)
  }
  for (const bad of [{ name: 'x' }, ['Research Bot'], 7, true]) assert.throws(() => parseBotList(bad), /bad bot list/, String(bad))
  assert.deepEqual(parseBotList(undefined), [])
  // A bot whose name is the fragment after the broken quote, and one whose
  // name is what an object would coerce to: neither is acted on.
  for (const [name, bots] of [['Research Bot', '"Helper, Research Bot'], ['[object Object]', { name: 'x' }]]) {
    const w = fakeWorld({ bot: name, folder: botFolder(name) })
    const cli = fakeOrca()
    const { host, handlers, requests } = fakeHost({ bots, knowledgeBots: name })
    activate(host, { cli, env: w.env })
    deactivate()
    assert.match(await handlers.reconcile(), /^Settings unavailable \(bad bot list: .*\); nothing changed\.$/)
    assert.equal(cli.calls.length, 0)
    await assert.rejects(requests['mind.run']({ bot: name, job: 'dream' }), /bad bot list/)
  }
})

test('a proposal names its bot as a YAML string for every bot name', async () => {
  // Ruby's YAML reader (Psych) stands in for any strict frontmatter reader.
  const ruby = 's = STDIN.read; puts JSON.generate(YAML.respond_to?(:unsafe_load) ? YAML.unsafe_load(s) : YAML.load(s))'
  if (spawnSync('ruby', ['-v']).error?.code === 'ENOENT') return
  const yamlOf = text => {
    const front = /^---\n([\s\S]*?)\n---/.exec(text)[1]
    const run = spawnSync('ruby', ['-ryaml', '-rjson', '-e', ruby], { input: front, encoding: 'utf8' })
    assert.equal(run.status, 0, `${front}\n${run.stderr}`)
    return JSON.parse(run.stdout)
  }
  for (const name of ['-', '-1', '1', 'true', 'null', '@helper', "Owner's: Bot", 'Plainbot']) {
    assert.equal(yamlOf(renderFrontmatter({ status: 'proposed', bot: name })).bot, name, name)
    const w = fakeWorld({ bot: name, folder: botFolder(name) })
    const cli = fakeOrca()
    await apply(await plan({ bot: name, orca: cli, pluginRoot, env: w.env }), { orca: cli, pluginRoot, env: w.env })
    const dir = join(w.home, 'proposals/soul')
    assert.equal(yamlOf(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8')).bot, name, name)
  }
})

test('Orca is always given the bot ID, so a name like --helper is never read as an option', posixOnly, async () => {
  const name = '--helper'
  const w = fakeWorld({ bot: name, folder: botFolder(name) })
  const cli = fakeOrca()
  const { host, handlers } = fakeHost({ bots: name, knowledgeBots: name })
  activate(host, { cli, env: w.env })
  deactivate()
  assert.match(await handlers.reconcile(), /^--helper: \d+ steps/m)
  assert.equal(cli.state.automations.length, 7)
  const selected = cli.calls.filter(a => a.some(x => x.startsWith('--bot')))
  assert.ok(selected.length >= 8)
  // Every Orca selector is the ID from bot.json; the name never reaches
  // Orca's argv as its own item, where a parser could take it as a flag.
  for (const args of selected) {
    assert.equal(args[args.indexOf('--bot') + 1], BOT_ID, args.join(' '))
    assert.ok(!args.includes(name) && !args.some(x => x.startsWith('--bot=')), args.join(' '))
  }
  // The plugin's own scripts still take the name, as --bot=--helper.
  const precheck = cli.state.automations.find(a => a.name === 'orca-goals: dream').precheck
  assert.match(precheck.command ?? precheck, /--bot=--helper --bot-id=\S+ --job dream/)
  assert.match(cli.state.tools.own[0].detail, /mcp\.mjs --bot=--helper --bot-id=\S+$/)
  assert.equal(parseArgs({ args: orcaSplit(precheck.command ?? precheck).slice(2), options: { bot: { type: 'string' }, 'bot-id': { type: 'string' }, job: { type: 'string' } } }).values.bot, name)
  assert.match(await handlers.pause(), /^--helper: paused 7 automations/m)
  const run = spawnSync('/bin/sh', ['-c', precheck.command ?? precheck], { env: { ...process.env, ...w.env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca' }, encoding: 'utf8' })
  assert.equal(JSON.parse(run.stdout).reason, 'paused', run.stderr)
  cli.calls.length = 0
  assert.match(await handlers.unenroll(), /^--helper: removed:/m)
  const rm = cli.calls.find(a => a[1] === 'tools' && a[2] === 'rm')
  assert.equal(rm[rm.indexOf('--bot') + 1], BOT_ID)
})

test('a home without an ID in bot.json is never acted on by name', async () => {
  const w = fakeWorld({ bot: 'Helper Bot', folder: 'helper-bot' })
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ name: 'Helper Bot', agent: 'claude' }))
  const cli = fakeOrca()
  const { host, handlers } = fakeHost({ bots: 'Helper Bot' })
  activate(host, { cli, env: w.env })
  deactivate()
  assert.match(await handlers.reconcile(), /^Helper Bot: failed: /m)
  assert.ok(!cli.calls.some(a => a.includes('Helper Bot') || a.some(x => x.startsWith('--bot'))))
})

test('a malformed Knowledge bots list fails the settings read: reconcile and unenroll write nothing', async () => {
  const w = fakeWorld({ bot: 'Research Bot', folder: 'research-bot' })
  const cli = fakeOrca()
  const { host, handlers, requests } = fakeHost({ bots: 'Research Bot', knowledgeBots: '"Helper, Research Bot' })
  activate(host, { cli, env: w.env })
  deactivate()
  const before = readdirSync(w.home).sort()
  const flag = knowledgeFlag(w.home)
  assert.match(await handlers.reconcile(), /^Settings unavailable \(bad bot list: .*\); nothing changed\.$/)
  assert.match(await handlers.unenroll(), /^Settings unavailable \(bad bot list: .*\); nothing changed\.$/)
  await assert.rejects(requests['mind.run']({ bot: 'Research Bot', job: 'dream' }), /bad bot list/)
  assert.equal(cli.calls.length, 0)
  assert.deepEqual(readdirSync(w.home).sort(), before)
  assert.equal(knowledgeFlag(w.home), flag)
  for (const bad of [['Research Bot'], 7]) {
    const other = fakeHost({ bots: 'Research Bot', knowledgeBots: bad })
    activate(other.host, { cli, env: w.env })
    deactivate()
    assert.match(await other.handlers.reconcile(), /^Settings unavailable \(bad bot list: .*\); nothing changed\.$/)
    assert.equal(cli.calls.length, 0)
  }
})

test('botHome follows a home linked into the bots root and still checks its bot.json', { skip: SYMLINK_SKIP }, () => {
  const root = testTempDir()
  const elsewhere = testTempDir()
  const env = { ORCA_GOALS_BOTS_ROOT: root }
  botDir(elsewhere, 'real-helper', { id: 'a', name: 'Helper' })
  symlinkSync(join(elsewhere, 'real-helper'), join(root, 'helper'), 'junction')
  assert.equal(botHome('Helper', env), join(root, 'helper'))
  assert.equal(botHome('helper', env), join(root, 'helper'))
  // A linked home that belongs to another bot is not handed out either.
  botDir(elsewhere, 'real-other', { id: 'b', name: 'Other Bot' })
  symlinkSync(join(elsewhere, 'real-other'), join(root, 'other-bot'), 'junction')
  assert.throws(() => botHome('Other Bot!', env), /belongs to another bot/)
  // A linked home found by its bot.json name, under another folder.
  botDir(elsewhere, 'real-renamed', { id: 'c', name: 'Renamed Bot' })
  symlinkSync(join(elsewhere, 'real-renamed'), join(root, 'first-name'), 'junction')
  assert.equal(botHome('Renamed Bot', env), join(root, 'first-name'))
  // The default selection sees an enrolled linked home.
  mkdirSync(join(root, 'helper', 'mind'), { recursive: true })
  writeFileSync(join(root, 'helper', 'mind', 'VERSION'), '1\n')
  assert.deepEqual(enrolledBots(env), ['Helper'])
})

test('a forget command selects the bot by ID and is unavailable without one', async () => {
  const { forgetArgs, forgetFactIssue } = await import('../lib/platform.mjs')
  assert.deepEqual(forgetArgs('A fact.', BOT_ID), ['bot', 'memory', 'forget', '--fact', 'A fact.', '--bot', BOT_ID])
  assert.equal(forgetFactIssue('A fact.', BOT_ID), null)
  for (const id of [null, '', undefined]) assert.match(forgetFactIssue('A fact.', id), /bot identity unavailable/)
})

test('installed commands carry the bot ID and refuse to run once their name belongs to another bot', posixOnly, async () => {
  const w = fakeWorld({ bot: 'Helper', folder: 'helper' })
  const cli = fakeOrca()
  const { host, handlers } = fakeHost({ bots: 'Helper' })
  activate(host, { cli, env: w.env })
  deactivate()
  assert.match(await handlers.reconcile(), /^Helper: \d+ steps/m)
  const precheck = cli.state.automations.find(a => a.name === 'orca-goals: dream').precheck
  const line = precheck.command ?? precheck
  const mcp = orcaSplit(cli.state.tools.own[0].detail)
  assert.ok(line.includes(`--bot-id=${BOT_ID}`) && mcp.includes(`--bot-id=${BOT_ID}`))
  // Rename the bot, then give its old name to another enrolled bot.
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: 'Old Helper', agent: 'claude' }))
  const other = botDir(dirname(w.home), 'helper-2', { id: 'other-id', name: 'Helper', agent: 'claude' })
  mkdirSync(join(other, 'mind'), { recursive: true })
  writeFileSync(join(other, 'mind', 'VERSION'), '1\n')
  assert.equal(botHome('Helper', w.env), other)
  const env = { ...process.env, ...w.env, ORCA_GOALS_ORCA_BIN: '/nonexistent/orca' }
  const run = spawnSync('/bin/sh', ['-c', line], { env, encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /not the one this command was written for/)
  const server = spawnSync(mcp[0], mcp.slice(1), { env, encoding: 'utf8', input: '' })
  assert.equal(server.status, 2)
  assert.match(server.stderr, /not the one this command was written for/)
  assert.deepEqual(readdirSync(other).sort(), ['bot.json', 'mind'])
})

test('reconcile rewrites a registration and prechecks written without the bot ID', async () => {
  const w = fakeWorld({ bot: 'Helper', folder: 'helper' })
  const cli = fakeOrca()
  await apply(await plan({ bot: 'Helper', orca: cli, pluginRoot, env: w.env }), { orca: cli, pluginRoot, env: w.env })
  const strip = s => s.replace(` --bot-id=${BOT_ID}`, '')
  cli.state.tools.own[0].detail = strip(cli.state.tools.own[0].detail)
  for (const a of cli.state.automations) {
    if (typeof a.precheck === 'string') a.precheck = strip(a.precheck)
    else a.precheck.command = strip(a.precheck.command)
  }
  const again = await plan({ bot: 'Helper', orca: cli, pluginRoot, env: w.env })
  const kinds = again.steps.filter(s => s.args).map(s => s.kind)
  assert.ok(kinds.includes('remove-mcp') && kinds.includes('add-mcp'), kinds.join(' '))
  assert.equal(again.steps.filter(s => s.args?.includes('--precheck')).length, cli.state.automations.length)
  for (const s of again.steps.filter(s => s.args?.includes('--precheck'))) assert.match(s.args[s.args.indexOf('--precheck') + 1], /--bot-id=/)
})

test('activation never refreshes an enrolled home whose bot.json has no ID', async () => {
  const w = fakeWorld({ bot: 'Helper', folder: 'helper' })
  writeFileSync(join(w.home, 'bot.json'), JSON.stringify({ name: 'Helper', agent: 'claude' }))
  mkdirSync(join(w.home, 'mind'), { recursive: true })
  writeFileSync(join(w.home, 'mind', 'VERSION'), 'old-runtime\n')
  const before = readdirSync(join(w.home, 'mind')).sort()
  const cli = fakeOrca()
  const { host, handlers } = fakeHost({ bots: 'Helper' })
  activate(host, { cli, env: w.env })
  await handlers.reconcile().catch(() => {})
  deactivate()
  assert.equal(readFileSync(join(w.home, 'mind', 'VERSION'), 'utf8'), 'old-runtime\n')
  assert.deepEqual(readdirSync(join(w.home, 'mind')).sort(), before)
  assert.ok(!cli.calls.some(a => a.some(x => x.startsWith('--bot'))))
})

test('a Bots setting that is null or not text is a failed settings read', async () => {
  for (const bots of [null, 7, ['Helper']]) {
    const w = fakeWorld({ bot: 'Helper', folder: 'helper' })
    const cli = fakeOrca()
    const { host, handlers } = fakeHost({ bots })
    activate(host, { cli, env: w.env })
    deactivate()
    assert.match(await handlers.reconcile(), /^Settings unavailable \(bad bot list: .*\); nothing changed\.$/, String(bots))
    assert.equal(cli.calls.length, 0)
  }
})
