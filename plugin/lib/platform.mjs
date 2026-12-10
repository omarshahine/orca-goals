// Host platform helpers: command lines, the node and orca executables, and
// the shell a bot runs commands in. Every function takes the platform (and
// the path module, env or exists check) as an argument, so tests can run the
// Windows branch on a Mac with path.win32 and synthetic inputs.
import fs, { accessSync, constants, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { orcaBotArgs } from './bot-names.mjs'

// The host platform, read at call time. Tests set HOST.platform to 'win32'
// to run the Windows branches on a Mac, and swap fsOps to inject the errors
// Windows gives (EPERM, EBUSY) into the state commit and atomic rename.
export const HOST = { platform: process.platform, sleep: null }
// Calls go through the fs object at call time, so a test that patches
// fs.renameSync still sees every rename.
export const fsOps = {
  link: (...a) => fs.linkSync(...a),
  rename: (...a) => fs.renameSync(...a),
  readFile: (...a) => fs.readFileSync(...a),
}

export function pathFor(platform = HOST.platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

// POSIX shell quoting: single quotes, ' as '\''.
export function shq(s) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`
}

// One argument of a command line that both cmd.exe (an automation precheck
// runs through `cmd.exe /d /s /c`) and Orca's own Windows tokenizer (`orca bot
// tools add` splits in its literal mode, where a backslash is just a
// character) read back as the same string. Double quotes only; anything those
// two parsers would read differently is refused rather than escaped:
// a double quote, %VAR% expansion, a caret (`call` doubles carets), a line
// break, NUL, and a trailing backslash inside quotes (MSVCRT reads \" as a
// literal quote).
export function winq(s) {
  s = String(s)
  if (/["%^\r\n\0]/.test(s)) throw new Error(`cannot put ${JSON.stringify(s)} on a Windows command line`)
  if (/^[A-Za-z0-9_@+=:,./\\-]+$/.test(s)) return s
  if (s.endsWith('\\')) throw new Error(`cannot quote a Windows argument that ends in a backslash: ${s}`)
  return `"${s}"`
}

export function quoteArg(s, platform = HOST.platform) {
  return platform === 'win32' ? winq(s) : shq(s)
}

// argv as one command line for the platform's command interpreter.
export function commandString(argv, platform = HOST.platform) {
  return argv.map((a) => quoteArg(a, platform)).join(' ')
}

export function isNodeExe(p, platform = HOST.platform) {
  if (typeof p !== 'string' || !p) return false
  const base = pathFor(platform).basename(p).toLowerCase()
  return platform === 'win32' ? base === 'node.exe' : base === 'node'
}

function pathDirs(env, platform) {
  const raw = (platform === 'win32' ? env.PATH ?? env.Path ?? env.path : env.PATH) || ''
  return raw.split(platform === 'win32' ? ';' : ':').filter(Boolean)
}

// The node that prechecks and the MCP server run with. Inside Orca's plugin
// worker process.execPath is Orca itself (Electron run as node), which only
// acts as node with ELECTRON_RUN_AS_NODE set, so it is used only when it is a
// real node. Order: an explicit path (the "Node path" setting or --node), a
// fixed install path that survives upgrades, the running node, then PATH.
// A file the platform can run: a regular file with an execute bit on POSIX,
// a regular .exe on Windows (a folder, a script or a missing path is not).
export function isExecutableFile(file, platform = HOST.platform) {
  try {
    const st = statSync(file)
    if (!st.isFile()) return false
    if (platform === 'win32') return /\.exe$/i.test(file)
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function realpathOf(file) {
  try { return fs.realpathSync.native(file) } catch { return null }
}

// A node.exe inside a versioned install folder (a WinGet package, a
// node-vX.Y.Z folder) moves on the next Node update.
const VERSIONED_NODE = /\\WinGet\\Packages\\|\\node-v\d/i

export function resolveNode({ explicit = '', platform = HOST.platform, env = process.env, execPath = process.execPath, exists = existsSync, executable = (f) => isExecutableFile(f, platform), realpath = realpathOf } = {}) {
  const p = pathFor(platform)
  if (explicit) {
    // Checked before any job is planned, so a folder (the Node install
    // directory instead of node.exe) never replaces working prechecks.
    if (!p.isAbsolute(explicit) || !exists(explicit) || !executable(explicit)) throw new Error(`Node path ${explicit} is not an absolute path to a node executable file`)
    return explicit
  }
  const fixed =
    platform === 'win32'
      ? [p.join(`${env.SYSTEMDRIVE || env.SystemDrive || 'C:'}\\`, 'Program Files', 'nodejs', 'node.exe'), ...(env.NVM_SYMLINK ? [p.join(env.NVM_SYMLINK, 'node.exe')] : [])]
      : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']
  for (const c of fixed) if (exists(c)) return c
  // WinGet's Links directory and Volta expose stable native shims. Prefer
  // them to the versioned executable running enrollment after an update.
  if (platform === 'win32') {
    const shims = [env.VOLTA_HOME && p.join(env.VOLTA_HOME, 'bin', 'node.exe'), env.LOCALAPPDATA && p.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'node.exe')].filter(Boolean)
    for (const c of shims) if (exists(c) && executable(c)) return c
  }
  const exe = platform === 'win32' ? 'node.exe' : 'node'
  const onPath = pathDirs(env, platform).filter(d => p.isAbsolute(d)).map(d => p.join(d, exe))
  // On Windows a versioned node is replaced by a stable path to the same
  // executable when one exists: the WinGet Links folder next to its package
  // (user or machine scope) or a PATH entry linking to it.
  const stable = (found) => {
    if (platform !== 'win32' || !VERSIONED_NODE.test(found)) return found
    const target = realpath(found)
    if (!target) return found
    const wingetRoot = /^(.*\\WinGet)\\Packages\\/i.exec(found)?.[1]
    const programFiles = env.ProgramFiles || env.PROGRAMFILES
    const candidates = [wingetRoot && p.join(wingetRoot, 'Links', 'node.exe'), programFiles && p.join(programFiles, 'WinGet', 'Links', 'node.exe'), ...onPath].filter(Boolean)
    for (const c of candidates) if (c.toLowerCase() !== found.toLowerCase() && !VERSIONED_NODE.test(c) && exists(c) && executable(c) && realpath(c)?.toLowerCase() === target.toLowerCase()) return c
    return found
  }
  if (isNodeExe(execPath, platform) && exists(execPath)) return stable(execPath)
  for (const c of onPath) if (exists(c)) return stable(c)
  throw new Error('no node found for the orca-goals precheck and MCP server: set the orca-goals "Node path" setting (or --node) to an absolute node path')
}

// Orca's CLI. A bot session gets ORCA_CLI_COMMAND; the plugin worker runs
// inside Orca (process.execPath is Orca's own executable), so the bundled
// launcher sits in its resources. On Windows the launcher is orca.exe; a .cmd
// or .bat shim is never used, because running it needs a shell and its own
// quoting (fail closed instead).
export function orcaCandidates({ platform = HOST.platform, env = process.env, execPath = process.execPath, resourcesPath = process.resourcesPath } = {}) {
  const p = pathFor(platform)
  const out = []
  if (platform === 'win32') {
    if (resourcesPath) out.push(p.join(resourcesPath, 'bin', 'orca.exe'))
    if (execPath) out.push(p.join(p.dirname(execPath), 'resources', 'bin', 'orca.exe'))
    if (env.LOCALAPPDATA) out.push(p.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
  } else if (platform === 'darwin') {
    if (resourcesPath) out.push(p.join(resourcesPath, 'bin', 'orca'))
    out.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  } else {
    if (resourcesPath) out.push(p.join(resourcesPath, 'bin', 'orca-ide'))
  }
  return out
}

export function isShellScript(file, platform = HOST.platform) {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(String(file))
}

// The shell a bot runs a command line in: Copilot and Codex on Windows use
// PowerShell; everywhere else a POSIX shell.
export function botShell(platform = HOST.platform) {
  return platform === 'win32' ? 'powershell' : 'bash'
}

// PowerShell single quotes: literal. PowerShell reads ' and the typographic
// quotes U+2018 to U+201B all as a single quote, so each is doubled. A word
// stays bare only when PowerShell cannot read it as anything else: it starts
// with a letter, _, ., / or \ or -, never @ (splatting), a digit (a number) or
// another operator, and holds no comma (an array). For a command the bot runs,
// a double quote is replaced (keepQuotes false), because Windows PowerShell
// 5.1 drops it when passing arguments to a native program.
export function psq(s, { keepQuotes = false } = {}) {
  let t = String(s).replace(/[\r\n]+/g, ' ')
  if (!keepQuotes) t = t.replace(/"/g, "'")
  return /^(?!-\d)[A-Za-z_./\\-][A-Za-z0-9_@+=:./\\-]*$/.test(t) ? t : `'${t.replace(/['\u2018-\u201B]/g, '$&$&')}'`
}

// A command the bot runs itself, through Orca's own CLI when the session
// names one. args excludes the leading "orca".
export function botCommandLine(args, shell = botShell()) {
  if (shell === 'powershell') return `& $(if ($env:ORCA_CLI_COMMAND) { $env:ORCA_CLI_COMMAND } else { 'orca' }) ${args.map((a) => psq(a)).join(' ')}`
  return `"\${ORCA_CLI_COMMAND:-orca}" ${args.map(shq).join(' ')}`
}

// Exact native argv, including quotes and newlines, must bypass PowerShell 5.1's
// native argument rewriting. Only a base64 payload crosses that shell boundary.
export function exactBotCommandLine(args, node = process.execPath, shell = botShell()) {
  if (shell !== 'powershell') return botCommandLine(args, shell)
  const resolver = new URL('./orca.mjs', import.meta.url).href
  const program = `const {spawnSync}=require('node:child_process');import(${JSON.stringify(resolver)}).then(({findOrca})=>{const bin=findOrca(process.env,{platform:'win32'});if(/\\.(cmd|bat)$/i.test(bin))throw new Error('Native CLI required: set ORCA_GOALS_ORCA_BIN to orca.exe, not a .cmd or .bat script');const r=spawnSync(bin,${JSON.stringify(args)},{stdio:'inherit',windowsHide:true});if(r.error)throw new Error('Native CLI could not run ('+(r.error.code||'unknown')+'); check ORCA_GOALS_ORCA_BIN and the native Orca installation');process.exit(r.status??1);}).catch(error=>{console.error(error.message);process.exit(1);});`
  const payload = Buffer.from(program, 'utf8').toString('base64')
  const bootstrap = 'eval(Buffer.from(process.argv[1],process.argv[2]).toString())'
  return '& ' + [node, '-e', bootstrap, payload, 'base64'].map(a => psq(a, { keepQuotes: true })).join(' ')
}

// A command shown to the owner (a report, a dry run). On Windows it is written for
// PowerShell 7, the shell they would paste it into there.
export function displayCommand(args, platform = HOST.platform) {
  return ['orca', ...args].map((a) => (platform === 'win32' ? psq(a, { keepQuotes: true }) : shq(a))).join(' ')
}

// Wait ms without yielding (state commits and renames are synchronous).
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// Errors Windows reports while another process (an antivirus scanner, the
// search indexer, a reader without share-delete) holds a file briefly.
export const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES'])

// Run fn, retrying a few times with a short backoff while it fails with a
// transient Windows error. On other platforms, and for other errors, it throws
// at once, so macOS behavior is unchanged.
export function retryTransient(fn, { platform = HOST.platform, tries = 6, delayMs = 15, sleep = HOST.sleep || sleepSync } = {}) {
  for (let i = 0; ; i++) {
    try {
      return fn()
    } catch (err) {
      if (platform !== 'win32' || !err || !TRANSIENT.has(err.code) || i >= tries - 1) throw err
      sleep(delayMs * (i + 1))
    }
  }
}

// The command a Dream run hands the bot to forget one native memory fact,
// selecting the bot by its ID (orcaBotArgs).
export function forgetArgs(fact, botId) {
  return ['bot', 'memory', 'forget', '--fact', fact, ...orcaBotArgs(botId)]
}

// Reserve encoded-command headroom for a longer Windows plugin install path,
// in addition to the terminating NUL.
export function forgetFactIssue(fact, botId, node = process.execPath) {
  if (typeof botId !== 'string' || !botId) return 'bot identity unavailable (bot.json has no id), so no forget command can select the bot'
  if (Buffer.byteLength(fact, 'utf8') > 4000) return 'fact exceeds 4000 UTF-8 bytes'
  if (exactBotCommandLine(forgetArgs(fact, botId), node, 'powershell').length + 4096 >= 32767) return 'fact exceeds the encoded Windows command-line limit (4096 characters reserved for install-path headroom)'
  return null
}
