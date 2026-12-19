// Test helpers: a fake bot home in a temp folder and a fake orca CLI.
// Everything here is synthetic. No real bot content ever enters the tests.
import fs, { appendFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { HOST } from '../lib/platform.mjs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { savedSettingsPath } from '../lib/enroll-settings.mjs'
import { testTempDir } from './temp.mjs'

export { testTempDir } from './temp.mjs'

export const BOT_ID = '00000000-0000-4000-8000-000000000001'
export const OTHER_ID = '00000000-0000-4000-8000-000000000002'

// folder: the home's folder name, as Orca names it (the lowercased name for a
// plain name).
export function fakeWorld({ bot = 'Testbot', folder = bot.toLowerCase() } = {}) {
  const root = testTempDir()
  const env = {
    ORCA_GOALS_BOTS_ROOT: join(root, 'bots'),
    ORCA_GOALS_SHARED_ROOT: join(root, 'shared'),
    ORCA_GOALS_CLAUDE_PROJECTS: join(root, 'claude-projects'),
  }
  const home = join(env.ORCA_GOALS_BOTS_ROOT, folder)
  mkdirSync(join(home, 'skills', 'example'), { recursive: true })
  mkdirSync(join(home, 'memory'), { recursive: true })
  writeFileSync(join(home, 'bot.json'), JSON.stringify({ id: BOT_ID, name: bot, agent: 'claude' }))
  writeFileSync(join(home, 'AGENTS.md'), '# Testbot\n')
  writeFileSync(join(home, 'CLAUDE.md'), '@AGENTS.md\n')
  writeFileSync(join(home, 'SOUL.md'), 'I am a test bot.\n')
  writeFileSync(join(home, 'MEMORY.md'), '- 2026-11-01 The owner likes tea. [memory:memory/tea.md]\n')
  writeFileSync(join(home, 'skills', 'example', 'SKILL.md'), '---\nname: example\n---\n')
  // Point the module-level env helpers at the fake world too.
  Object.assign(process.env, env)
  return { root, env, home, bot }
}

export function saveFixtureSettings(w, settings = { bots: w.bot, dreamForgetBots: w.bot }) {
  w.env.ORCA_USER_DATA_PATH = join(w.root, 'profile')
  const file = savedSettingsPath({ env: w.env })
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(settings))
  return file
}

// Orca 1.4.298's trigger check: an RRULE (HOURLY, DAILY or WEEKLY) takes one
// BYHOUR and one BYMINUTE value and a BYDAY list; anything else must be a
// preset name or a five-field cron expression.
export function orcaTriggerError(trigger) {
  const t = String(trigger ?? '').trim()
  if (['hourly', 'daily', 'weekdays', 'weekly'].includes(t)) return null
  if (t.includes('=')) {
    const parts = Object.fromEntries(t.split(';').map(p => p.split('=')))
    const one = (v, max) => v === undefined || (/^\d+$/.test(v) && Number(v) <= max)
    const days = (parts.BYDAY || '').split(',').filter(Boolean)
    const ok = ['HOURLY', 'DAILY', 'WEEKLY'].includes(parts.FREQ) && one(parts.BYHOUR, 23) && one(parts.BYMINUTE, 59) && (parts.FREQ !== 'WEEKLY' || (days.length && days.every(d => /^(SU|MO|TU|WE|TH|FR|SA)$/.test(d))))
    return ok ? null : `Invalid automation trigger: ${t}.`
  }
  return t.split(/\s+/).length === 5 ? null : `Invalid automation trigger: ${t}.`
}

export function fakeOrca({ automations = [], chats = [], tools = { own: [] } } = {}) {
  let n = 0
  const calls = []
  // items: item number -> events, as `orca bot item show <n> --json` returns them.
  // reads: chat id -> `orca agent read` result, for bots on Codex or Copilot.
  const state = { automations: structuredClone(automations), chats, tools: structuredClone(tools), items: {}, itemLinks: {}, itemError: null, missingItems: new Set(), reads: {}, chatsError: null }
  const flag = (args, f) => {
    const i = args.indexOf(f)
    return i >= 0 ? args[i + 1] : undefined
  }
  state.itemStatuses = {}
  const api = {
    calls,
    state,
    async listAutomations() {
      return structuredClone(state.automations)
    },
    // Like Orca: a closed (earlier Home) chat is listed only with all.
    async botChats(bot, { all = false } = {}) {
      calls.push(['bot', 'chats', '--bot', String(bot), ...(all ? ['--all'] : [])])
      if (state.chatsError) throw new Error(state.chatsError)
      return structuredClone(state.chats.filter((c) => all || c.closed !== true))
    },
    async agentRead(id, limit) {
      calls.push(['agent', 'read', `orca_session_id:${id}`, '--limit', String(limit)])
      if (!state.reads[id]) throw new Error(`not_found: no session ${id}`)
      return structuredClone(state.reads[id])
    },
    async botTools() {
      return structuredClone(state.tools)
    },
    // Unnormalized replies, shaped like Orca's, for lib/knowledge/validate.mjs.
    async automationsRaw() {
      return { automations: structuredClone(state.automations) }
    },
    async botChatsRaw(bot) {
      calls.push(['bot', 'chats', '--bot', String(bot)])
      if (state.chatsError) throw new Error(state.chatsError)
      return { bot: { name: bot }, chats: structuredClone(state.chats.filter(c => c.closed !== true)).map(c => ({ title: '', closed: false, ...c })) }
    },
    // state.runs: automation id -> rows, newest first; pages by index cursor.
    async automationRunsPage(id, cursor = null, limit = 100) {
      const rows = state.runs?.[id] || []
      const start = cursor ? Number(cursor) : 0
      const next = start + limit < rows.length ? String(start + limit) : null
      return { runs: structuredClone(rows.slice(start, start + limit)), nextCursor: next }
    },
    async editAutomation(id, args) {
      return api.call(['automations', 'edit', id, ...args])
    },
    async itemShow(n, after = null) {
      return api.call(['bot', 'item', 'show', String(n), ...(after ? ['--after', after] : [])])
    },
    // An item of this bot, as the bot creates it in chat.
    addItem(n) {
      state.items[n] ||= []
      return n
    },
    // A comment on an item. Orca sets the actor; the default is the owner.
    comment(item, text, { actor = { kind: 'owner' }, at = '2026-11-30T10:05:00', kind = 'commented' } = {}) {
      const events = (state.items[item] ||= [])
      const e = { id: `e${1000 + Object.values(state.items).flat().length}`, kind, actor, data: { text }, at: String(new Date(at).getTime()) }
      events.push(e)
      return e
    },
    async runAutomation(id) {
      calls.push(['automations', 'run', id])
      return {}
    },
    async call(args) {
      calls.push(args)
      // A test sets state.failOn(args) to make chosen calls fail.
      if (state.failOn?.(args)) throw new Error(`fake orca: failed ${args.slice(0, 3).join(' ')}`)
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return { items: Object.entries(state.itemLinks).filter(([number, link]) => link === flag(args, '--link') && (args.includes('--all') || !['done', 'canceled'].includes(state.itemStatuses[number]))).map(([number]) => ({ number: Number(number), status: state.itemStatuses[number] || 'open' })), nextCursor: null }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'add') {
        const number = 1 + Math.max(0, ...Object.keys(state.items).map(Number))
        state.items[number] = []
        state.itemLinks[number] = flag(args, '--link')
        return { item: { number } }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'link') {
        const ref = args[4]
        if (!state.automations.some(a => `automation:${a.id}` === ref)) throw new Error('automation not found for item link')
        state.automationLinks ||= {}
        state.automationLinks[args[3]] = [...new Set([...(state.automationLinks[args[3]] || []), ref])]
        return {}
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'set') {
        const number = args[3]
        if (Number(flag(args, '--expected-version')) !== state.items[number].length + 1) throw Object.assign(new Error('item changed'), { code: 'item_changed' })
        if (['done', 'canceled'].includes(state.itemStatuses[number])) throw new Error('item is closed')
        state.itemStatuses[number] = flag(args, '--status')
        if (!args.includes('--ask')) return { item: { number: Number(number), status: state.itemStatuses[number] } }
        const questions = []
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '--ask') questions.push({ prompt: args[++i], options: [] })
          else if (args[i] === '--option') questions.at(-1).options.push({ label: args[++i] })
        }
        const context = fs.readFileSync(flag(args, '--comment-file'), 'utf8').trim()
        const e = api.comment(number, flag(args, '--ask'), { actor: { kind: 'bot', botId: BOT_ID }, at: new Date(state.now || Date.now()).toISOString() })
        e.data.ask = { context, questions }
        return { item: { number: Number(number) }, event: e }
      }
      if (args[0] === 'automations' && (args[1] === 'create' || args[1] === 'edit') && flag(args, '--trigger') !== undefined) {
        const bad = orcaTriggerError(flag(args, '--trigger'))
        if (bad) throw Object.assign(new Error(`invalid_argument: ${bad}`), { code: 'invalid_argument' })
      }
      if (args[0] === 'automations' && args[1] === 'create') {
        const a = {
          id: `auto-${++n}`,
          name: flag(args, '--name'),
          prompt: flag(args, '--prompt'),
          precheck: flag(args, '--precheck') ?? null,
          ...(args.includes('--once') || args.includes('--on') ? { dtstart: null, rrule: null } : { rrule: flag(args, '--trigger') }),
          ...(args.includes('--once') ? { once: { by: Date.parse(flag(args, '--by')) } } : {}),
          ...(args.includes('--on') ? { on: args.flatMap((arg, i) => {
            if (arg !== '--on') return []
            const [event, filter] = args[i + 1].split(' ')
            const [key, scope] = filter.split('=')
            return [{ source: 'github', event: event.split('.')[1], [key]: key === 'in' ? [scope] : scope }]
          }) } : {}),
          enabled: !args.includes('--disabled'),
          bot: { botId: flag(args, '--bot') === 'Testbot' ? BOT_ID : flag(args, '--bot'), runsIn: flag(args, '--runs-in'), resultsTo: flag(args, '--results-to') },
          model: flag(args, '--model'),
          effort: flag(args, '--effort'),
          item: flag(args, '--item') ? Number(flag(args, '--item')) : null,
        }
        state.automations.push(a)
        return { automation: a }
      }
      if (args[0] === 'automations' && args[1] === 'edit') {
        const a = state.automations.find((x) => x.id === args[2])
        if (args.includes('--disabled')) a.enabled = false
        if (args.includes('--enabled')) a.enabled = true
        if (flag(args, '--prompt')) a.prompt = flag(args, '--prompt')
        if (flag(args, '--precheck')) a.precheck = flag(args, '--precheck')
        if (flag(args, '--trigger')) a.rrule = flag(args, '--trigger')
        if (flag(args, '--agent') === 'bot') {
          a.model = null
          a.effort = null
          if (a.bot) delete a.bot.agentSetup
        }
        if (flag(args, '--model')) a.model = flag(args, '--model')
        if (flag(args, '--effort')) a.effort = flag(args, '--effort')
        return { automation: a }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        calls.push(args)
        if (state.itemError) throw new Error(state.itemError)
        const n = args[3]
        // Any item exists (with no events yet) unless a test removed it.
        if (!state.missingItems.has(n)) state.items[n] ||= []
        if (!state.items[n]) throw Object.assign(new Error(`not_found: no item ${n}`), { code: 'not_found' })
        const all = state.items[n]
        const i = args.indexOf('--after')
        const start = i >= 0 ? all.findIndex((e) => e.id === args[i + 1]) + 1 : 0
        // Two events per page, so tests also walk nextCursor.
        const page = all.slice(start, start + 2)
        return { item: { id: Number(n), number: Number(n), version: all.length + 1, status: state.itemStatuses[n] || 'open', title: `Item ${n}` }, events: structuredClone(page), nextCursor: start + 2 < all.length ? page.at(-1).id : null }
      }
      if (args[0] === 'automations' && args[1] === 'remove') {
        state.automations = state.automations.filter((x) => x.id !== args[2])
        return {}
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === 'add') {
        // Orca splits the command and lists its arguments joined by spaces,
        // unquoted (`orca bot tools` detail).
        state.tools.own.push({ name: flag(args, '--name'), detail: orcaSplit(args[3]).join(' ') })
        return {}
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === 'rm') {
        state.tools.own = state.tools.own.filter((t) => t.name !== args[3])
        return {}
      }
      throw new Error(`fake orca: unexpected ${args.join(' ')}`)
    },
  }
  return api
}

// A stand-in for the orca object Orca passes to activate().
export function fakeHost(settings) {
  const handlers = {}
  const requests = {}
  const status = []
  const posts = []
  const host = {
    commands: { register: (id, fn) => (handlers[id] = fn) },
    panels: { handle: (name, fn) => (requests[name] = fn), post: (event, payload) => posts.push({ event, payload }) },
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') return { settings }
        if (method === 'statusBar.update') return status.push(params)
        throw new Error(`unexpected ${method}`)
      },
    },
    log: () => {},
  }
  return { host, handlers, requests, status, posts }
}

// A fake Claude Code session transcript for one bot session, like the ones
// Orca bot chats and runs write. The approval check reads only its title (to
// refuse background runs); approvals come from Orca item events.
export function fakeSession(w, { id = `sess-${Math.random().toString(36).slice(2, 10)}`, title = 'Home' } = {}) {
  const dir = claudeProjectDir(w.home, w.env)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id}.jsonl`)
  writeFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id }) + '\n')
  let n = 0
  const add = (rec) => appendFileSync(file, JSON.stringify({ sessionId: id, uuid: `${id}-u${++n}`, ...rec }) + '\n')
  return {
    id,
    file,
    env: { ...process.env, ...w.env, CLAUDE_CODE_SESSION_ID: id },
    add,
  }
}

// Call a gated tool the way a chat does: first call, the owner comments the phrase
// on the item, second call. Returns the second result.
export async function withApproval(call, orca, item, at) {
  const first = await call()
  if (!first || !first.needs_approval) throw new Error(`expected a request for approval, got ${JSON.stringify(first)}`)
  orca.comment(first.item ?? item, first.phrase, at ? { at } : {})
  return call()
}

export async function approveProposal(handler, orca, args, clock) {
  let item = 30
  while (['done', 'canceled'].includes(orca.state.itemStatuses[item])) item++
  const input = { item, ...args }
  const first = await handler(input)
  if (!first.needs_approval) return first
  const at = clock().getTime() + 1
  const ask = orca.comment(input.item, first.question, { actor: { kind: 'bot', botId: BOT_ID }, at })
  ask.data.ask = { context: first.context, questions: [{ prompt: first.question, options: first.options.map(label => ({ label })) }] }
  orca.comment(input.item, 'Approve', { at: at + 1 }).data.answers = ask.id
  return handler(input)
}

// Why the symlink tests cannot run here, or false when they can. Windows
// creates symlinks only with the symlink privilege (Developer Mode, or an
// elevated shell); without it fs.symlinkSync fails with EPERM, and the
// tests that plant a symlink to check the guard skip with this reason instead
// of failing before they test anything.
export function symlinkSkipReason({ platform = process.platform, symlink = (t, p) => fs.symlinkSync(t, p) } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-goals-test-symlink-'))
  try {
    symlink(join(dir, 'target'), join(dir, 'link'))
    return false
  } catch (err) {
    if (platform === 'win32' && err && err.code === 'EPERM') return 'needs the Windows symlink privilege: turn on Developer Mode (Settings > System > For developers) or run the tests in an elevated shell'
    throw err
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export const SYMLINK_SKIP = symlinkSkipReason()

export function linkHome(target, link, { platform = process.platform, symlink = fs.symlinkSync } = {}) {
  symlink(target, link, platform === 'win32' ? 'junction' : 'dir')
}

// How Orca splits a `bot tools add` command (checked against Orca's own
// tokenizer): POSIX-style quotes on a Mac, where a backslash escapes the next
// character outside single quotes; on Windows its literal mode, where a
// backslash is a plain character and only quotes group.
export function orcaSplit(command, platform = HOST.platform) {
  const out = []
  let cur = ''
  let any = false
  let q = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (q) {
      if (ch === q) q = null
      else if (ch === '\\' && q === '"' && platform !== 'win32' && i + 1 < command.length) cur += command[++i]
      else cur += ch
    } else if (ch === "'" || ch === '"') {
      q = ch
      any = true
    } else if (ch === '\\' && platform !== 'win32' && i + 1 < command.length) {
      cur += command[++i]
      any = true
    } else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur)
      cur = ''
      any = false
    } else {
      cur += ch
      any = true
    }
  }
  if (q) throw new Error(`fake orca: unbalanced quote in ${command}`)
  if (cur || any) out.push(cur)
  return out
}
