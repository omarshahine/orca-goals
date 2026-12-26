// Loaded with --import: node:sqlite resolves to a DatabaseSync without
// isTransaction, as on Node 22.13 to 22.15, so newer Nodes test that path.
// With KNOWLEDGE_NO_URI=1 it also refuses URI file names, as Node 22.13 and
// 22.14 do.
import { register } from 'node:module'

if (import.meta.url.includes('?hooks')) {
  // Module hooks: this same file, loaded again with ?hooks.
} else {
  register(new URL('?hooks', import.meta.url))
}

export async function resolve(specifier, context, next) {
  if (specifier === 'node:sqlite' || specifier === 'sqlite') return { url: new URL('?sqlite', import.meta.url).href, shortCircuit: true }
  return next(specifier, context)
}

export async function load(url, context, next) {
  if (url.endsWith('?sqlite')) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
const real = process.getBuiltinModule('node:sqlite')
export const constants = real.constants
export const StatementSync = real.StatementSync
export function DatabaseSync(...args) {
  if (process.env.KNOWLEDGE_NO_URI === '1' && (args[0] instanceof URL || String(args[0]).startsWith('file:'))) throw new TypeError('The "path" argument must be a string or Buffer')
  const db = new real.DatabaseSync(...args)
  return new Proxy(db, {
    has: (t, k) => k !== 'isTransaction' && k in t,
    get: (t, k) => {
      if (k === 'isTransaction') return undefined
      const v = t[k]
      return typeof v === 'function' ? v.bind(t) : v
    },
  })
}
export default { ...real, DatabaseSync }
`,
    }
  }
  return next(url, context)
}
