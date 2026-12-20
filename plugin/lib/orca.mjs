// Typed calls to the orca CLI. Always --json; branch on error.code.
// The runner is injectable so tests never touch a real Orca.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { orcaBotArgs } from './bot-names.mjs'
import { HOST, displayCommand, isShellScript, orcaCandidates, pathFor, shq } from './platform.mjs'

export { shq }

// Orca's CLI, as an absolute path when one is known. Inside a bot session
// Orca sets ORCA_CLI_COMMAND to its own CLI; that is the one that answers for
// the bot (bot item show). On Windows a .cmd or .bat launcher is skipped: it
// needs a shell to run, and execRunner refuses it (fail closed).
export function findOrca(env = process.env, { platform = HOST.platform, exists = existsSync, execPath = process.execPath, resourcesPath = process.resourcesPath } = {}) {
  if (env.ORCA_GOALS_ORCA_BIN) return env.ORCA_GOALS_ORCA_BIN
  const cli = env.ORCA_CLI_COMMAND
  if (typeof cli === 'string' && pathFor(platform).isAbsolute(cli) && !isShellScript(cli, platform) && exists(cli)) return cli
  for (const p of orcaCandidates({ platform, env, execPath, resourcesPath })) if (exists(p)) return p
  // A bare name: execFile searches PATH (orca, or orca.exe on Windows).
  return 'orca'
}

// automationRuns returns only the newest page of this many runs.
export const HISTORY_LIMIT = 20

export class OrcaError extends Error {
  constructor(code, message, data) {
    super(`${code}: ${message}`)
    this.name = 'OrcaError'
    this.code = code
    this.data = data
  }
}

export function execRunner(bin = findOrca(), timeoutMs = 20000, platform = HOST.platform) {
  return (args, { input, timeout = timeoutMs } = {}) =>
    new Promise((resolve) => {
      if (isShellScript(bin, platform)) {
        resolve({ code: 1, stdout: '', stderr: `orca-goals runs Orca's CLI without a shell; ${bin} is a script. Point ORCA_GOALS_ORCA_BIN at orca.exe.` })
        return
      }
      let forceTimer, finished = false
      const child = execFile(bin, args, { timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        finished = true
        clearTimeout(forceTimer)
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) })
      })
      // execFile's timeout sends SIGTERM, which a CLI can ignore. Escalate
      // after a short grace period, but resolve only through its close
      // callback so the shared pool never counts a live process as stopped.
      if (input !== undefined && child.stdin) {
        child.stdin.on('error', () => {}) // A CLI that exits early can close the pipe before reading.
        child.stdin.end(input)
      }
      if (!finished && timeout > 0) forceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
      }, timeout + 1000)
    })
}

// local: pin every call without its own --environment to this machine's
// Orca. The CLI otherwise follows ORCA_ENVIRONMENT or ORCA_PAIRING_CODE, so a
// process that inherited them would read or change another computer's bots
// while it reads this computer's bot homes. `orca environment` reads this
// machine's saved pairings and refuses --environment, so it is left alone.
export function pinLocal(args) {
  return args.includes('--environment') || args[0] === 'environment' ? args : [...args, '--environment', 'local']
}

export function createOrca(runner = execRunner(), { local = false } = {}) {
  const help = new Map()
  let historySupported = null
  let historyProbe = null
  async function call(rawArgs, options) {
    const authStatus = rawArgs[0] === 'auth' && rawArgs[1] === 'status'
    // Orca auth status always queries the local host and rejects --environment.
    // A client following an ambient route cannot use it to authenticate events.
    const environment = process.env.ORCA_ENVIRONMENT
    const localRoute = local || environment?.trim().toLowerCase() === 'local'
    if (authStatus && !localRoute && (environment || process.env.ORCA_PAIRING_CODE || process.env.ORCA_REMOTE_PAIRING)) return null
    const args = localRoute && !authStatus ? pinLocal(rawArgs) : rawArgs
    const res = await runner([...args, '--json'], options)
    let parsed
    try {
      parsed = JSON.parse(res.stdout)
    } catch {
      throw new OrcaError('bad_output', `orca ${args.slice(0, 2).join(' ')} printed no JSON (exit ${res.code})`)
    }
    if (!parsed.ok) {
      const e = parsed.error || {}
      throw new OrcaError(e.code || 'unknown', e.message || 'orca failed', e.data)
    }
    return parsed.result
  }

  async function readHistory(id) {
    try {
      const r = await call(['automations', 'runs', '--id', id, '--limit', String(HISTORY_LIMIT)])
      historySupported = true
      // A response without a runs array is not an empty history.
      const runs = Array.isArray(r) ? r : r?.runs
      if (!Array.isArray(runs) || runs.some(row => !row || typeof row !== 'object')) throw new OrcaError('bad_response', 'automation run history has no readable runs list')
      return runs
    } catch (err) {
      if (/unknown_command|unknown_option|unsupported/.test(err.code || '')) {
        historySupported = false
        return null
      }
      throw err
    }
  }

  return {
    call,
    async supportsFlag(command, flag) {
      const key = command.join(' ')
      if (!help.has(key)) {
        const probe = Promise.resolve().then(() => runner([...command, '--help']))
          .then(result => result.code === 0 && result.stdout.trim() ? result.stdout : null)
          .catch(() => null)
          .then(output => {
            if (output === null) help.delete(key)
            return output || ''
          })
        help.set(key, probe)
      }
      const output = await help.get(key)
      return output.split('\n').some(line => line.trim().split(/\s+/)[0] === `--${flag}`)
    },
    async commandSchema(options) {
      const res = await runner(['agent-context', '--json'], options)
      if (res.code !== 0) throw new OrcaError('discovery_failed', 'could not discover Orca commands')
      return JSON.parse(res.stdout)
    },
    async postOwnerDigest(botId, text) {
      return call(pinLocal(['bot', 'post', '--to', 'owner', '--text-file', '-', ...orcaBotArgs(botId)]), { input: text, timeout: 10000 })
    },
    async listBots() {
      return (await call(['bot', 'list'])).bots || []
    },
    // all: also earlier Home Chats Orca closed when a new one started (hidden
    // by default). The digest reads them; an approval needs an open chat.
    async botChats(botId, { all = false } = {}) {
      return (await call(['bot', 'chats', ...orcaBotArgs(botId), ...(all ? ['--all'] : [])])).chats || []
    },
    // Unnormalized responses for checks that must tell a malformed reply from
    // an empty one (lib/knowledge/validate.mjs).
    async automationsRaw() {
      return call(['automations', 'list'])
    },
    async automationRunsPage(id, cursor = null, limit = 100) {
      return call(['automations', 'runs', '--id', id, '--limit', String(limit), ...(cursor ? ['--cursor', cursor] : [])])
    },
    async botChatsRaw(botId) {
      return call(['bot', 'chats', ...orcaBotArgs(botId)])
    },
    async botTools(botId) {
      return call(['bot', 'tools', ...orcaBotArgs(botId)])
    },
    async listAutomations() {
      const r = await call(['automations', 'list'])
      return Array.isArray(r) ? r : r.automations || []
    },
    // Probe the documented flag form. Unsupported hosts retain the local
    // ledger; transport/consent failures remain visible to the caller.
    async automationRuns(id) {
      if (historySupported === false) return null
      if (historySupported === null) {
        if (!historyProbe) historyProbe = { id, promise: readHistory(id) }
        const probe = historyProbe
        try {
          const rows = await probe.promise
          if (probe.id === id || historySupported === false) return rows
        } finally {
          if (historyProbe === probe) historyProbe = null
        }
      }
      return readHistory(id)
    },
    async createAutomation(args) {
      return (await call(['automations', 'create', ...args])).automation
    },
    async editAutomation(id, args) {
      return call(['automations', 'edit', id, ...args])
    },
    // One item of the calling bot and its events (`orca bot item show`).
    async itemShow(n, after = null) {
      return call(['bot', 'item', 'show', String(n), ...(after ? ['--after', after] : [])])
    },
    // A chat's conversation, newest entries last (`orca agent read`). Agent
    // neutral: it reads Claude, Codex and Copilot chats alike.
    async agentRead(sessionId, limit = 100) {
      return call(['agent', 'read', `orca_session_id:${sessionId}`, '--limit', String(limit)])
    },
    async runAutomation(id) {
      return call(['automations', 'run', id])
    },
    async addBotTool(botId, command, name) {
      return call(['bot', 'tools', 'add', command, '--name', name, ...orcaBotArgs(botId)])
    },
  }
}

// An orca command line as the owner would type it on this host (POSIX shell on a
// Mac, PowerShell on Windows).
export function commandLine(args, platform = HOST.platform) {
  return displayCommand(args, platform)
}
