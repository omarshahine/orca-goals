// A small, forgiving frontmatter reader and writer for files the owner also edits
// by hand (GOAL.md). Values are JSON strings, numbers, null, or bare words.
import { yamlScalar } from './files.mjs'

const FENCE = /^---\n([\s\S]*?)\n---\n?/

export function parseValue(raw) {
  const v = raw.trim()
  if (v === '' || v === 'null' || v === '~') return null
  if (v.startsWith('"')) {
    try {
      return JSON.parse(v)
    } catch {
      return v
    }
  }
  if (/^-?\d+$/.test(v)) return Number(v)
  return v
}

// Returns { data: {key: value}, body } where body is the text after the fence.
export function parseDoc(text) {
  const m = FENCE.exec(text || '')
  if (!m) return { data: {}, body: text || '' }
  const data = {}
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):(.*)$/.exec(line)
    if (kv) data[kv[1]] = parseValue(kv[2])
  }
  return { data, body: text.slice(m[0].length) }
}

// Bare words stay bare (quiz: off), everything else is a safe YAML scalar.
function scalar(v) {
  if (typeof v === 'string' && /^(on|off)$/.test(v)) return v
  return yamlScalar(v)
}

export function renderDoc(data, body) {
  const lines = Object.entries(data).map(([k, v]) => `${k}: ${scalar(v)}`)
  return `---\n${lines.join('\n')}\n---\n${body.startsWith('\n') ? '' : '\n'}${body}`
}

// Replace the body of one "## heading" section, or append the section.
export function setSection(body, heading, content) {
  const lines = body.split('\n')
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase())
  const block = ['', content.trim(), '']
  if (start < 0) return `${body.replace(/\n*$/, '\n')}\n## ${heading}\n${block.join('\n')}`
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i
      break
    }
  }
  return [...lines.slice(0, start + 1), ...block, ...lines.slice(end)].join('\n')
}

export function getSection(body, heading) {
  const lines = body.split('\n')
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase())
  if (start < 0) return null
  const out = []
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) out.push(lines[i])
  return out.join('\n').trim()
}
