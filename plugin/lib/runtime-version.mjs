// An MCP server keeps the code it started with. Once a release with a higher
// version is installed in the bot home, its writes could undo what the new one
// did, so it refuses every tool. Only two readable versions with a higher
// installed one count: a rollback, a rebuild of the same version or an
// unreadable marker never blocks a session.
const numbers = version => /^(\d+)\.(\d+)\.(\d+)(?=\+|$)/.exec(version)?.slice(1).map(Number)

export function supersededBy(own, installed) {
  const a = numbers(own)
  const b = numbers(installed)
  if (!a || !b) return null
  const i = a.findIndex((n, k) => n !== b[k])
  if (i < 0 || b[i] < a[i]) return null
  return `Restart this session: Goals ${b.join('.')} is installed, but this session still runs ${a.join('.')}. The tool did not run and nothing was written.`
}
