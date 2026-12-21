// Proposal tools (R4, R17, R18, R29): proposal_write and proposal_decide.
// A proposal is a file the owner reads and approves from an Orca item. Nothing here ever writes
// SOUL.md, skills/ or ~/.orca-goals/USER-CORE.md: the bot applies an approved
// proposal itself, at the owner's request, and then records it with proposal_decide.
//
// Layout:
//   proposals/soul/YYYY-MM-DD.md          a SOUL.md change
//   proposals/user-core/YYYY-MM-DD.md     a change to the shared USER-CORE.md
//   proposals/skills/<name>/SKILL.md      the skill exactly as it would go live
//   proposals/skills/<name>/PROPOSAL.md   status, date, bot and the evidence it repeats
//
// the owner's decisions are authoritative in the bot's versioned state
// (mind/state, compare-and-swap, no lock): state.proposals[<key>] holds each
// proposal's status and a revision number. A refresh and a decision each
// commit there first, and every reader takes the state record over a file's
// frontmatter, so a refresh that raced a decision can never undo it. After a
// commit the writer re-renders the status file from the newest record, so the
// files converge on whatever won.
//
// Phase 1 kept a skill proposal's status and evidence inside SKILL.md, with no
// PROPOSAL.md. Those are read as proposals too, and migrated to the two-file
// layout when they are refreshed or decided.
import { claudeSessionContext, defaultOrca, finishItem, gate, requireChat, sessionContext } from '../approval.mjs'
import { validateSkillDraft } from '../skill-pipeline.mjs'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { botAgentOf, createAtomicExclusiveInHome, readText, writeInHome, yamlScalar } from '../files.mjs'
import { resolveWritable } from '../guard.mjs'
import { workEvidence } from '../work.mjs'
import { localDate, userCorePath } from '../paths.mjs'
import { readState, updateState } from '../state.mjs'
import { hasNewEvidence, requireOwnerVoice } from '../suggestion-state.mjs'
import { coreProposalRetry, enqueueProposal } from '../inbox.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const corePath = (home, env, kind) => kind === 'soul' ? join(home, 'SOUL.md') : userCorePath(env)

function readCore(path) {
  try { return readFileSync(path, 'utf8') }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

const coreBase = text => text === null ? 'missing' : hash(text)

function legacyCoreAddition(contents, enrollment) {
  const quoted = contents.match(/^>(?: .*)?(?:\n>(?: .*)?)*$/gm) ?? []
  if (enrollment || quoted.length) {
    if (!enrollment && quoted.length !== 1) return null
    return quoted[0]?.replace(/^> ?/gm, '')
  }
  // A lone unquoted paragraph can be the addition, with an optional title.
  const paragraphs = contents
    .replace(/^ {0,3}#{1,6}(?:[ \t]+.*)?$/gm, '')
    .replace(/^(?:[ \t]*\n)+|\n(?:[ \t]*\n)*[ \t]*$/g, '')
    .split(/\n[ \t]*\n/)
  return paragraphs.length === 1 ? paragraphs[0] : null
}

function coreProposal(text, ref) {
  const { data, body } = parseFrontmatter(text)
  const mode = data.core_mode ?? 'append'
  const contents = body.replace(/^\n/, '')
  // Existing enrollment proposals have explanatory prose and an optional
  // second instruction. The first quoted line is the requested change.
  const enrollment = ref.kind === 'soul' && ref.name.endsWith('-enroll-soul-line') && data.source === 'orca-goals enrollment'
  const lines = contents.replace(/\r\n/g, '\n').replace(/\n$/, '')
  const addition = data.core_mode === undefined ? legacyCoreAddition(lines, enrollment) : lines
  const base = data.base_hash
  const payload = hash(JSON.stringify({ body, mode: data.core_mode, base, enrollment }))
  return { mode, base, contents, addition, payload, enrollment }
}
export const KINDS = ['soul', 'user-core', 'skill']
export const DECISIONS = ['applied', 'rejected']
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const DATE = /\b(\d{4}-\d{2}-\d{2})\b/
const CITE = /\[(chat|item|memory|digest|journal|run|report):[^\]\s][^\]]*\]/
const MAX_EVIDENCE = 40

function skillWindow(state, now) {
  const cutoff = now.getTime() - 7 * 86400000
  if (state.skillProposalTimes) {
    const pending=new Map()
    return state.skillProposalTimes.filter(p=>p.at>cutoff).filter(p=>{
      if(state.proposals?.[p.key]?.status!=='proposed')return true
      const history=state.proposals[p.key].history || []
      const completed=history.filter(h=>h.status!=='proposed' && h.origin!=='owner-chat' && new Date(`${h.date}T23:59:59`).getTime()>cutoff).length
      const count=(pending.get(p.key)||0)+1;pending.set(p.key,count)
      return count<=completed+1
    })
  }
  // Legacy dates have no time; use the end of that local day conservatively.
  const seen = new Set(), entries = []
  for (const [key, proposal] of Object.entries(state.proposals || {}).filter(([key]) => key.startsWith('skills/'))) {
    for (const p of [...(proposal.history || []).filter(h=>h.status!=='proposed'), proposal]) {
      if(p.origin==='owner-chat')continue
      const identity = JSON.stringify([key, p.payloadHash || p.rev, p.baseHash])
      const at = new Date(`${p.date}T23:59:59`).getTime()
      if (!seen.has(identity) && Number.isFinite(at) && at > cutoff) { entries.push({ key, at }); seen.add(identity) }
    }
  }
  return entries
}

function str(v, name, max = 200000) {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} is required`)
  if (v.length > max) throw new Error(`${name} is too long`)
  return v
}

const nl = (s) => (s.endsWith('\n') ? s : s + '\n')

// Minimal frontmatter: "---\nkey: value\n---\n". Values may be JSON-quoted
// (what yamlScalar writes) or bare.
export function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text || '')
  if (!m) return { data: {}, body: text || '' }
  const data = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (!kv) continue
    let v = kv[2].trim()
    if (v.startsWith('"')) {
      try {
        v = JSON.parse(v)
      } catch {}
    }
    data[kv[1]] = v
  }
  return { data, body: text.slice(m[0].length) }
}

// A bot name is always a quoted string: names such as - or -1 are not plain
// YAML strings.
export function renderFrontmatter(data) {
  const lines = Object.entries(data).map(([k, v]) => `${k}: ${k !== 'bot' && typeof v === 'string' && /^[\w./:@+-]*$/.test(v) && v !== '' ? v : yamlScalar(v)}`)
  return `---\n${lines.join('\n')}\n---\n`
}

// Evidence that a skill repeats: each line has a date (not in the future) and a
// citation, and the lines span at least two different days.
export function checkEvidence(evidence, today) {
  if (!Array.isArray(evidence)) throw new Error('evidence must be a list of dated lines')
  if (evidence.length > MAX_EVIDENCE) throw new Error(`at most ${MAX_EVIDENCE} evidence lines`)
  const lines = []
  for (const e of evidence) {
    if (typeof e !== 'string' || !e.trim()) continue
    const line = e.trim().replace(/\s*\n\s*/g, ' ')
    if (line.length > 1000) throw new Error('an evidence line is too long')
    const d = DATE.exec(line)
    if (!d) throw new Error(`evidence line has no date (YYYY-MM-DD): ${line.slice(0, 80)}`)
    if (d[1] > today) throw new Error(`evidence line is dated in the future: ${line.slice(0, 80)}`)
    if (!CITE.test(line)) throw new Error(`evidence line has no citation like [chat:<id> YYYY-MM-DD] or [run:<report>]: ${line.slice(0, 80)}`)
    lines.push({ date: d[1], line })
  }
  if (lines.length < 2) throw new Error('a skill proposal needs at least two dated evidence lines showing the work repeats')
  if (new Set(lines.map((l) => l.date)).size < 2) throw new Error('the evidence must show the work on at least two different days')
  return lines.map((l) => l.line)
}

function uniqueRel(home, base, ext, env) {
  let rel = `${base}${ext}`
  for (let i = 2; existsSync(resolveWritable(home, rel, env)); i++) rel = `${base}-${i}${ext}`
  return rel
}

// Where a proposal's status lives, from the path the bot names. Returns
// { rel, kind, name } or throws. Only paths under proposals/ are accepted.
export function proposalStatusFile(path) {
  if (typeof path !== 'string') throw new Error('path is required')
  const p = path.trim().replace(/\/+$/, '')
  let m = /^proposals\/(soul|user-core)\/(\d{4}-\d{2}-\d{2}[a-z0-9-]*)\.md$/.exec(p)
  if (m) return { rel: p, kind: m[1], name: m[2], key: `${m[1]}/${m[2]}.md` }
  m = /^proposals\/skills\/([a-z0-9][a-z0-9-]{0,63})(?:\/(?:SKILL|PROPOSAL)\.md)?$/.exec(p)
  if (m) return skillRef(m[1])
  throw new Error('path must be a proposal under proposals/soul/, proposals/user-core/ or proposals/skills/<name>')
}

function isDir(p) {
  try {
    return lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

export function skillRef(name) {
  return { rel: `proposals/skills/${name}/PROPOSAL.md`, kind: 'skill', name, key: `skills/${name}` }
}

// A phase 1 skill proposal: SKILL.md carries the status frontmatter and an
// "## Evidence it repeats" section, and there is no PROPOSAL.md. Null otherwise.
export function readLegacySkill(home, name) {
  if (readText(join(home, 'proposals', 'skills', name, 'PROPOSAL.md'), null) !== null) return null
  return parseLegacySkillFile(home, name)
}

// SKILL.md still in the phase 1 shape (status frontmatter), whether or not a
// PROPOSAL.md exists yet. A migration interrupted after PROPOSAL.md was written
// leaves exactly that, and migrateLegacySkill finishes it.
function parseLegacySkillFile(home, name) {
  const text = readText(join(home, 'proposals', 'skills', name, 'SKILL.md'), null)
  if (text === null) return null
  const { data, body } = parseFrontmatter(text)
  if (!data.status) return null
  const at = body.search(/^## Evidence it repeats\s*$/m)
  const evidence = at < 0 ? [] : body.slice(at).split('\n').slice(1).map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter((l) => l && !l.startsWith('#'))
  return { data, skillBody: (at < 0 ? body : body.slice(0, at)).replace(/^\n+/, '').replace(/\n+$/, '\n'), evidence }
}

// Status from the files alone: the status file's frontmatter, else a phase 1 SKILL.md.
function fileStatus(home, ref) {
  const text = readText(join(home, ref.rel), null)
  if (text !== null) return parseFrontmatter(text).data
  if (ref.kind === 'skill') {
    const legacy = readLegacySkill(home, ref.name)
    if (legacy) return legacy.data
  }
  return null
}

// The proposal's current status. The state record wins over any file.
// Returns null when there is no such proposal.
export function proposalStatus(home, ref, state) {
  const rec = state && state.proposals ? state.proposals[ref.key] : undefined
  const file = fileStatus(home, ref)
  if (!rec && !file) return null
  if (rec) return { ...rec, status: rec.status, date: rec.date ?? file?.date ?? null, decided: rec.decided ?? null, owner_words: rec.owner_words ?? null, rev: rec.rev || 0 }
  return { status: file.status || 'proposed', date: file.date ?? null, decided: file.decided ?? null, owner_words: file.owner_words ?? null, rev: Number(file.rev) || 0 }
}

function skillApplyInstructions(bot, name) {
  return `In ${bot}'s chat, use \`proposal_decide\` to get an approval card. When it returns \`apply_authorized\`, copy the returned \`history/<rev>/SKILL.md\` path to \`skills/${name}/SKILL.md\`. Approving a rejection marks it rejected.`
}

function refreshSkillApplyInstructions(body, bot, name) {
  const dir = `proposals/skills/${name}`
  const old = [
    `In ${bot}'s chat, use \`proposal_decide\` to get an approval card. Approve the exact change before the bot copies \`${dir}/SKILL.md\` to \`skills/${name}/SKILL.md\`. Approving a rejection marks it rejected.`,
    `Say yes in ${bot}'s chat. ${bot} copies \`${dir}/SKILL.md\` to \`skills/${name}/SKILL.md\` and records it with \`proposal_decide\`. Say no and it is marked rejected and never proposed again.`,
  ]
  for (const line of old) body = body.replace(`\n## To apply\n\n${line}\n`, () => `\n## To apply\n\n${skillApplyInstructions(bot, name)}\n`)
  return body
}

function renderSkillProposal({ name, desc, meta, lines, live, bot }) {
  return [
    renderFrontmatter(meta),
    `# Proposed skill: ${name}`,
    '',
    desc,
    '',
    live ? `A live skill named \`${name}\` already exists; this proposal would replace it.\n` : null,
    '## Evidence it repeats',
    '',
    ...(lines.length ? lines.map((l) => `- ${l}`) : ['- (none recorded)']),
    '',
    '## To apply',
    '',
    skillApplyInstructions(bot, name),
    '',
  ]
    .filter((l) => l !== null)
    .join('\n')
}

// Move a phase 1 skill proposal to the two-file layout, keeping its status,
// decision and evidence. A no-op for anything else.
export function migrateLegacySkill(home, name, env = process.env) {
  const legacy = parseLegacySkillFile(home, name)
  if (!legacy) return false
  const { data, skillBody, evidence } = legacy
  const dir = `proposals/skills/${name}`
  const title = firstHeading(skillBody)
  const desc = data.description || title || name
  // PROPOSAL.md first: once it exists the old SKILL.md is no longer read as a
  // status, and the status stays in force even if the next write fails. A
  // PROPOSAL.md left by an interrupted migration is kept; only SKILL.md is
  // finished.
  if (readText(join(home, dir, 'PROPOSAL.md'), null) === null) {
    const meta = { status: data.status || 'proposed', kind: 'skill', name, date: data.date || null, bot: data.bot || null, migrated: 'phase 1' }
    if (data.decided) meta.decided = data.decided
    if (data.owner_words) meta.owner_words = data.owner_words
    writeInHome(home, `${dir}/PROPOSAL.md`, renderSkillProposal({ name, desc, meta, lines: evidence, live: isDir(join(home, 'skills', name)), bot: data.bot || 'the bot' }), env)
  }
  writeInHome(home, `${dir}/SKILL.md`, legacySkillPayload(name, legacy), env)
  return true
}

function legacySkillPayload(name, { data, skillBody }) {
  const description = data.description || firstHeading(skillBody) || name
  return renderFrontmatter({ name, description }) + '\n' + nl(skillBody || `# ${name}\n`)
}

const recordOf = (home, ref, env) => (readState(home, env).proposals || {})[ref.key]

// Make the status file say what the newest state record says, and stamp it
// with that record's revision (rev). Convergent: after each write it re-reads
// the state and renders again if a newer record committed meanwhile, so the
// last writer to finish always leaves the newest record on disk. It never
// replaces a file stamped with a newer revision than the record it holds.
// Any caller can run it: a write, a decision (also a repeated one), and the
// panel's refresh, so a projection a crash left behind is repaired on the
// next touch. An interrupted phase 1 migration is finished here too.
export function materialize(home, ref, env = process.env) {
  if (ref.kind === 'skill') migrateLegacySkill(home, ref.name, env)
  let skipped = null
  for (let i = 0; i < 20; i++) {
    const rec = recordOf(home, ref, env)
    if (!rec) return false
    const text = readText(join(home, ref.rel), null)
    if (text === null) return false
    const { data, body } = parseFrontmatter(text)
    if (Number(data.rev) > rec.rev) {
      // The file is newer than what we read: read the state again. If the
      // state still says the same older revision (it fell back past a corrupt
      // version), leave the file alone rather than render an older record.
      if (skipped === rec.rev) return false
      skipped = rec.rev
      continue
    }
    const next = { ...data, status: rec.status, rev: rec.rev }
    delete next.decided
    delete next.owner_words
    if (rec.decided) next.decided = rec.decided
    if (rec.owner_words) next.owner_words = rec.owner_words
    const projection = ref.kind === 'skill' ? refreshSkillApplyInstructions(body, data.bot || 'the bot', ref.name) : body
    const out = renderFrontmatter(next) + projection
    if (out !== text) writeInHome(home, ref.rel, out, env)
    const now = recordOf(home, ref, env)
    if (now && now.rev === rec.rev) return true
  }
  throw new Error(`could not bring ${ref.rel} up to date with the state`)
}

// Bring every proposal file of a bot home up to date with the state. For the
// panel's refresh; cheap when nothing is out of date.
export function repairProposals(home, env = process.env) {
  const recs = readState(home, env).proposals || {}
  let repaired = 0
  for (const key of Object.keys(recs)) {
    let ref
    try {
      ref = proposalStatusFile(`proposals/${key}`)
    } catch {
      continue
    }
    const before = readText(join(home, ref.rel), null)
    const legacy = ref.kind === 'skill' && parseLegacySkillFile(home, ref.name)
    materialize(home, ref, env)
    if (legacy || readText(join(home, ref.rel), null) !== before) repaired++
  }
  return repaired
}

// Legacy drafts had no immutable payload identity. Normalize the candidate
// and create a new review revision before any old or new live copy can count.
function pinLegacySkillReview(home, ref, env) {
  updateState(home, state => {
    const current = proposalStatus(home, ref, state)
    if (current?.status !== 'proposed' || current.payloadHash) return state
    const dir = `proposals/skills/${ref.name}`
    const legacy = parseLegacySkillFile(home, ref.name)
    const candidate = legacy ? legacySkillPayload(ref.name, legacy) : readText(join(home, dir, 'SKILL.md'), null)
    if (!candidate?.trim()) throw new Error('legacy skill proposal could not be normalized for review')
    const rev = current.rev + 1
    const archive = `${dir}/history/${rev}/SKILL.md`
    if (!createAtomicExclusiveInHome(home, archive, candidate, env) && readText(join(home, archive), null) !== candidate) {
      throw new Error('the skill proposal changed while preparing its review; retry')
    }
    const live = readText(join(home, 'skills', ref.name, 'SKILL.md'), null)
    const { pendingApply, ...record } = current
    return {
      ...state,
      proposals: { ...state.proposals, [ref.key]: { ...record, rev, payloadHash: hash(candidate), baseHash: live === null ? null : hash(live) } },
    }
  }, env)
}

function terminal(cur, name, payloadHash, baseHash) {
  if (!cur) return
  if (cur.status === 'rejected') throw new Error(`The owner rejected the skill "${name}" on ${cur.decided || 'an earlier day'}; do not propose it again`)
  if (cur.status === 'applied' && (!cur.payloadHash || cur.payloadHash === payloadHash || baseHash === payloadHash)) throw new Error(`the skill "${name}" was already applied; a revision needs a different reviewed payload and a known live base`)
}

export function proposalTools({ bot, home, env = process.env, clock = () => new Date(), session = {}, orca = null }) {
  const proposal_write = {
    name: 'proposal_write',
    description:
      'Write a proposal for the owner to approve. For kind "soul" or "user-core", supply the exact lines to add. To propose a full document replacement, explicitly set core_mode to "replace" and supply the full proposed document as markdown. kind "skill" proposes a new skill crystallized from repeated work: give name (kebab-case), description (one line, when to use it), markdown (the SKILL.md body) and at least two evidence lines, each dated YYYY-MM-DD with a citation, on at least two different days. It writes proposals/skills/<name>/SKILL.md and PROPOSAL.md, never skills/. Use proposal_decide to get an owner item approval before applying a proposal.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: KINDS },
        name: { type: 'string', description: 'skill name, kebab-case (skill only)' },
        description: { type: 'string', description: 'one line: what the skill does and when to use it (skill only)' },
        markdown: { type: 'string' },
        core_mode: { type: 'string', enum: ['replace', 'append'], description: 'SOUL.md or USER-CORE.md only. Defaults to adding the literal Markdown lines.' },
        work_ids: { type: 'array', items: { type: 'string' }, description: 'Optional stable records from work_read; replaces evidence with dated reported outcomes, never observation time.' },
        evidence: { type: 'array', items: { type: 'string' }, description: 'dated, cited evidence lines that show the work repeats (skill only)' },
      },
      required: ['kind', 'markdown'],
    },
    handler: ({ kind, name, description, markdown, evidence, work_ids, core_mode = 'append' }, ownerChat=false) => {
      const md = str(markdown, 'markdown')
      const d = localDate(clock())
      if (kind === 'soul' || kind === 'user-core') {
        if (!['replace', 'append'].includes(core_mode)) throw new Error('core_mode must be replace or append')
        const title = /^#{1,6}\s+([^\r\n]+)/.exec(md.trim())?.[1]
        if (title) requireOwnerVoice(title, 'proposal title')
        const rel = uniqueRel(home, `proposals/${kind}/${d}`, '.md', env)
        const retryAfter = coreProposalRetry(home, md, env)
        const mode = { core_mode, ...(retryAfter ? { inbox_retry_after: `decision:${retryAfter}` } : {}) }
        if (core_mode === 'replace') mode.base_hash = coreBase(readCore(corePath(home, env, kind)))
        writeInHome(home, rel, renderFrontmatter({ status: 'proposed', kind, date: d, bot, ...mode }) + '\n' + nl(md), env)
        session.lastProposalId = enqueueProposal(home, rel, proposalStatusFile(rel).key, env, clock()).id
        return { written: rel, decision: session.lastProposalId }
      }
      if (kind !== 'skill') throw new Error('kind must be soul, user-core or skill')
      if (typeof name !== 'string' || !SKILL_NAME.test(name)) throw new Error('skill name must be kebab-case: lowercase letters, digits and dashes')
      const desc = str(description, 'description', 1000).trim().replace(/\s*\n\s*/g, ' ')
      requireOwnerVoice(desc, 'description')
      const lines = checkEvidence(work_ids === undefined ? evidence : workEvidence(home, work_ids, env, clock()), d)
      const ref = skillRef(name)
      const body = md.replace(/^---\n[\s\S]*?\n---\n?/, '').replace(/^\n+/, '')
      const skillMarkdown = renderFrontmatter({ name, description: desc }) + '\n' + nl(body)
      const payloadHash = hash(skillMarkdown)
      const liveText = readText(join(home, 'skills', name, 'SKILL.md'), null)
      const baseHash = liveText === null ? null : hash(liveText)
      // Repair a projection an earlier crash left behind before deciding.
      if (recordOf(home, ref, env)) materialize(home, ref, env)
      const state = readState(home, env)
      const current = proposalStatus(home, ref, state)
      terminal(current, name, payloadHash, baseHash)
      const retired = state.retiredSuggestions?.[ref.key]
      const retiredPayload = retired?.payloadHash || current?.payloadHash
      if (!ownerChat && payloadHash === retiredPayload && !hasNewEvidence(retired, lines, clock())) {
        session.lastProposalId = retired.decision
        return { written: [], decision: retired.decision, repeated: true }
      }
      const live = isDir(join(home, 'skills', name))
      const preview = { name, desc, lines, live, bot }
      const dir = `proposals/skills/${name}`
      const saved = readText(join(home, ref.rel), null)
      if (current?.status === 'proposed' && current.payloadHash === payloadHash && current.baseHash === baseHash &&
          saved !== null && readText(join(home, dir, 'SKILL.md'), null) === skillMarkdown &&
          parseFrontmatter(saved).body === parseFrontmatter(renderSkillProposal({ ...preview, meta: { status: 'proposed' } })).body) {
        const entry = enqueueProposal(home, ref.rel, ref.key, env, clock())
        if (entry.id !== retired?.decision) {
          session.lastProposalId = entry.id
          return { written: [], decision: entry.id, repeated: true }
        }
      }
      // Claim this revision in the versioned state first. A decision that
      // committed before this read makes the update throw; one that commits
      // after it gets a higher revision and wins in materialize below.
      let rev = 0
      updateState(
        home,
        (s) => {
          const cur = proposalStatus(home, ref, s)
          terminal(cur, name, payloadHash, baseHash)
          const times = skillWindow(s, clock())
          const newDraft = !cur || cur.status!=='proposed' && (cur.payloadHash !== payloadHash || cur.baseHash !== baseHash)
          if (newDraft && !ownerChat && times.length >= 3) throw new Error('rolling 7-day skill proposal limit reached (3); wait for the oldest proposal to age out')
          rev = (cur ? cur.rev : 0) + 1
          const proposals = { ...(s.proposals || {}) }
          const currentLive = readText(join(home, 'skills', name, 'SKILL.md'), null)
          if ((currentLive === null ? null : hash(currentLive)) !== baseHash) throw new Error('live skill changed while preparing the revision; retry against its current content')
          const history = [...(cur?.history || []), ...(cur && cur.status !== 'proposed' ? [{ status: cur.status, rev: cur.rev, date: cur.date, origin:cur.origin, decided: cur.decided, owner_words: cur.owner_words, baseHash: cur.baseHash, payloadHash: cur.payloadHash }] : [])].slice(-20)
          proposals[ref.key] = { status: 'proposed', rev, date: d, origin:(cur?.status==='proposed' && cur.origin==='owner-chat' || ownerChat) ? 'owner-chat':'background', baseHash, payloadHash, history }
          return { ...s, proposals, skillProposalTimes: newDraft && !ownerChat ? [...times, { key: ref.key, at: clock().getTime() }] : times }
        },
        env,
      )
      if (recordOf(home, ref, env)?.rev !== rev) return { superseded: true, written: [] }
      createAtomicExclusiveInHome(home, `${dir}/history/${rev}/SKILL.md`, skillMarkdown, env)
      writeInHome(home, `${dir}/SKILL.md`, skillMarkdown, env)
      const meta = { status: 'proposed', kind: 'skill', name, date: d, bot, rev, base_hash: baseHash, payload_hash: payloadHash }
      if (live) meta.replaces = `skills/${name}`
      writeInHome(home, ref.rel, renderSkillProposal({ ...preview, meta }), env)
      materialize(home, ref, env)
      if (recordOf(home, ref, env)?.rev !== rev) return { superseded: true, written: [] }
      session.lastProposalId = enqueueProposal(home, ref.rel, ref.key, env, clock()).id
      return { written: [`${dir}/SKILL.md`, ref.rel], decision: session.lastProposalId }
    },
  }

  const proposal_decide = {
    name: 'proposal_decide',
    description: 'In an owner chat, request an item approval to apply or reject an exact proposal revision. Use a dedicated Orca review item and post the returned command. Only the owner’s bound button answer authorizes the decision. If the tool returns apply_authorized, follow the reviewed change and call again with the same path and item once the live file reflects it. The owner edits USER-CORE.md. For a core replacement, use the proposal body without its status frontmatter.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        decision: { type: 'string', enum: DECISIONS },
        item: { type: 'integer', minimum: 1, description: 'Orca item where the owner approves the requested decision' },
      },
      required: ['path', 'decision', 'item'],
    },
    handler: async ({ path, decision, item }) => {
      if (!DECISIONS.includes(decision)) throw new Error('decision must be applied or rejected')
      const ref = proposalStatusFile(path)
      if (!Number.isInteger(item) || item < 1) throw new Error('an Orca item number is required for proposal approval')
      const cli = orca || defaultOrca(env)
      const { sessionId } = await requireChat(home, env, { orca: cli })
      const complete = async (approval, repeated = false) => {
        materialize(home, ref, env)
        // Retry an interrupted close only while the original item version is current.
        if (approval?.item === item && approval.session === sessionId && Number.isInteger(approval.closeVersion)) {
          await finishItem(cli, item, undefined, approval.closeVersion)
        }
        return { updated: ref.rel, status: decision, ...(repeated ? { repeated: true } : {}) }
      }
      const now = clock()
      const decided = localDate(now)
      let current = proposalStatus(home, ref, readState(home, env))
      if (decision === 'applied' && ref.kind === 'skill' && current?.status === 'proposed' && !current.payloadHash) {
        pinLegacySkillReview(home, ref, env)
        current = proposalStatus(home, ref, readState(home, env))
      }
      if (!current) throw new Error(`no proposal at ${ref.rel}`)
      if (current.status === decision) return complete(current.approval, true)
      if (current.status !== 'proposed') throw new Error(`this proposal is already ${current.status}`)
      const proposalFile = ref.kind === 'skill' ? `proposals/skills/${ref.name}/SKILL.md` : ref.rel
      const readProposal = () => readText(join(home, proposalFile), '')
      const core = ref.kind !== 'skill' ? coreProposal(readProposal(), ref) : null
      const identity = record => {
        if (ref.kind === 'skill') return record.payloadHash || hash(readProposal())
        return coreProposal(readProposal(), ref).payload
      }
      const payload = core?.payload ?? identity(current)
      let coreInstruction = ''
      if (core && decision === 'applied') {
        if (core.enrollment) coreInstruction = ' Add only the first quoted block to SOUL.md.'
        else if (core.mode === 'append') coreInstruction = ' Add only the proposed lines to the core file.'
        else coreInstruction = ' Replace the core file with the proposal body.'
      }
      const copyPath = current.payloadHash && ref.kind === 'skill'
        ? `proposals/skills/${ref.name}/history/${current.rev}/SKILL.md` : proposalFile
      const checkCopy = () => {
        if (decision === 'applied' && ref.kind === 'skill' && (!current.payloadHash ||
            hash(readText(join(home, copyPath), '')) !== payload)) throw new Error('reviewed proposal payload is missing or changed')
      }
      checkCopy()
      const checked = state => {
        const record = proposalStatus(home, ref, state)
        if (record?.status !== 'proposed' || record.rev !== current.rev || identity(record) !== payload) {
          throw new Error('the proposal changed before the decision was recorded; review the current revision')
        }
        checkCopy()
        return record
      }
      const transition = (state, record, approval, applied) => {
        const { pendingApply, ...rest } = record
        const next = applied
          ? { ...rest, status: decision, rev: record.rev + 1, decided, owner_words: 'Approve', approval }
          : { ...rest, pendingApply: { payload, approval } }
        return { ...state, proposals: { ...state.proposals, [ref.key]: next } }
      }
      const ready = (authorized = false) => {
        if (decision === 'rejected') return true
        if (core) {
          const content = readCore(corePath(home, env, ref.kind))
          if (core.mode === 'append') {
            if (!core.addition?.trim()) throw new Error('the proposed addition is ambiguous; write a proposal with the exact lines to add')
            return content !== null && `\n${content.replace(/\r\n/g, '\n')}\n`.includes(`\n${core.addition}\n`)
          }
          if (core.mode !== 'replace' || !/^(missing|[a-f0-9]{64})$/.test(core.base) || !core.contents.trim()) {
            throw new Error('the core replacement has no valid base or content; write a new proposal')
          }
          const matches = content === core.contents
          if (authorized && matches) return true
          if (coreBase(content) !== core.base) throw new Error('the live core file changed since the proposal was written; write a fresh proposal')
          return matches
        }
        const content = readText(join(home, 'skills', ref.name, 'SKILL.md'), null)
        const liveHash = content === null ? null : hash(content)
        if (liveHash !== payload && liveHash !== current.baseHash) {
          throw new Error('live skill must match the exact reviewed base or approved payload')
        }
        return content !== null && liveHash === payload
      }
      const pending = current.pendingApply
      const authorized = decision === 'applied' && pending?.payload === payload &&
        pending.approval.item === item && pending.approval.session === sessionId &&
        Date.parse(pending.approval.at) + 86400000 > now.getTime()
      ready(authorized)
      if (authorized) {
        let finished = false
        updateState(home, state => {
          const record = checked(state)
          const approval = record.pendingApply?.approval
          if (approval?.event !== pending.approval.event || approval.session !== sessionId ||
              approval.item !== item) throw new Error('proposal application approval changed; retry')
          finished = ready(true)
          return finished ? transition(state, record, approval, true) : state
        }, env)
        if (!finished) return { status: 'apply_authorized', path: copyPath, item }
        return complete(pending.approval)
      }

      let completedApproval
      const result = await gate({
        home, env, clock, orca: cli, item, guardItem: true, buttonsOnly: true,
        verb: decision === 'applied' ? 'apply' : 'reject', target: ref.key,
        params: { revision: current.rev, payload, decision },
        describe: `${decision === 'applied' ? 'Apply' : 'Reject'} the reviewed proposal at ${copyPath} (revision ${current.rev}).${coreInstruction}`,
        commit: (state, approval, reviewItem) => {
          if (!Number.isInteger(reviewItem?.version)) throw new Error('review item version unavailable; retry the proposal decision')
          const record = checked(state)
          const bound = { ...approval, closeVersion: reviewItem.version }
          completedApproval = ready() ? bound : null
          return transition(state, record, bound, Boolean(completedApproval))
        },
      })
      if (!result.approved) {
        const { approved, phrase, ...request } = result
        return { needs_approval: true, item, ...request }
      }
      return completedApproval ? complete(completedApproval) : { status: 'apply_authorized', path: copyPath, item }
    },
  }

  const draftSchema = { ...proposal_write.inputSchema, required: ['name', 'description', 'markdown'] }
  const skill_validate = { name: 'skill_validate', description: 'Read-only static validation of a creator draft. Does not publish, apply, install or grant authority.', inputSchema: draftSchema, handler: validateSkillDraft }
  const skill_draft = { name: 'skill_draft', description: 'Validate a skill-creator draft backed by repeated work, then queue it for owner review through the existing proposal inbox. Never applies or publishes a skill.', inputSchema: draftSchema, handler: args => {
    const validation = validateSkillDraft(args)
    if (!validation.valid) throw new Error(`invalid skill draft: ${validation.errors.join('; ')}`)
    requireOwnerVoice(args.description, 'description')
    const body = args.markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').replace(/^\n+/, '')
    const payload = renderFrontmatter({ name: args.name, description: args.description.trim() }) + '\n' + nl(body)
    // Recheck evidence on repeats too; a creator never supplies its own authority.
    checkEvidence(args.work_ids === undefined ? args.evidence : workEvidence(home, args.work_ids, env, clock()), localDate(clock()))
    const state = readState(home, env)
    const current = state.proposals?.[`skills/${args.name}`]
    const live = readText(join(home, 'skills', args.name, 'SKILL.md'), null)
    const same = current?.status === 'proposed' && current.payloadHash === hash(payload) && current.baseHash === (live === null ? null : hash(live))
    const ref = skillRef(args.name)
    const retired = state.retiredSuggestions?.[ref.key]
    const existing = same ? enqueueProposal(home, ref.rel, ref.key, env, clock()) : null
    const result = existing && existing.id !== retired?.decision ? { written: [], decision: existing.id, repeated: true } : proposal_write.handler({ ...args, markdown: body, kind: 'skill' })
    const finish=result=>{session.lastProposalId=result.decision;return {...result,stage:'owner-review',validation}}
    return result?.then ? result.then(finish) : finish(result)
  } }
  const write=proposal_write.handler
  proposal_write.handler=args=>{
    if(args.kind!=='skill')return write(args)
    if((botAgentOf(home)||'claude')==='claude')return write(args,claudeSessionContext(home,env).chat===true)
    if(!env.ORCA_AGENT_SESSION_ID)return write(args)
    return sessionContext(home,env,{orca,bot}).then(ctx=>write(args,ctx.chat===true))
  }
  return [proposal_write, proposal_decide, skill_validate, skill_draft]
}

function stateOf(home) {
  try {
    return existsSync(join(home, 'mind', 'state')) ? readState(home) : {}
  } catch {
    return {}
  }
}

// Read-only list of proposals still waiting for the owner, for the panel. The
// state record, when there is one, decides the status.
export function pendingProposals(home, state = stateOf(home)) {
  const out = []
  for (const kind of ['soul', 'user-core']) {
    const dir = join(home, 'proposals', kind)
    for (const f of list(dir)) {
      if (!/^\d{4}-\d{2}-\d{2}[a-z0-9-]*\.md$/.test(f)) continue
      const ref = proposalStatusFile(`proposals/${kind}/${f}`)
      const cur = proposalStatus(home, ref, state)
      if (!cur || cur.status !== 'proposed') continue
      const { body } = parseFrontmatter(readText(join(dir, f), ''))
      out.push({ path: ref.rel, kind, title: firstHeading(body) || f.replace(/\.md$/, ''), date: cur.date || f.slice(0, 10) })
    }
  }
  const skills = join(home, 'proposals', 'skills')
  for (const name of list(skills)) {
    if (!SKILL_NAME.test(name) || !isDir(join(skills, name))) continue
    const cur = proposalStatus(home, skillRef(name), state)
    if (!cur || cur.status !== 'proposed') continue
    const live = readText(join(home, 'skills', name, 'SKILL.md'), null)
    const candidate = readText(join(home, 'proposals/skills', name, 'SKILL.md'), '')
    const stale = cur.payloadHash && hash(candidate) !== cur.payloadHash || cur.baseHash !== undefined && (live === null ? null : hash(live)) !== cur.baseHash && (live === null || hash(live) !== cur.payloadHash)
    out.push({ path: `proposals/skills/${name}`, kind: 'skill', title: stale ? `${name} (live skill changed; revise before applying)` : name, date: cur.date || null, ...(stale ? { stale: true } : {}) })
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)))
}

function firstHeading(md) {
  const m = /^#\s+(.+)$/m.exec(md || '')
  return m ? m[1].trim() : null
}

function list(dir) {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}
