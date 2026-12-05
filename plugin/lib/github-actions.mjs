// Credentials stay inside closures/child environments, never argv or reports.
// Fetch refuses redirects so an approved repository cannot redirect a write.
import { execFile } from 'node:child_process'

export function githubActions(environment = process.env) {
  const env = { ...environment }
  return {
    async forAccount(account) {
      if (env.GH_TOKEN || env.GITHUB_TOKEN) return githubActions(env)
      const token = await new Promise((resolve, reject) => {
        execFile('gh', ['auth', 'token', '--hostname', 'github.com', '--user', account], { env, timeout: 20000, maxBuffer: 16384 }, (err, stdout) => {
          if (err || !stdout.trim()) reject(new Error('approved GitHub account credentials unavailable'))
          else resolve(stdout.trim())
        })
      })
      return githubActions({ ...env, GH_TOKEN: token })
    },
    async request(method, path, body, paginate = false) {
      const token = env.GH_TOKEN || env.GITHUB_TOKEN
      if (!token) throw new Error('GitHub account must be pinned before use')
      let url = new URL(path, 'https://api.github.com/')
      const initial = url.pathname
      const deadline = AbortSignal.timeout(20000)
      const pages = []; let bytes = 0
      do {
        if (url.origin !== 'https://api.github.com' || url.pathname !== initial) throw new Error('GitHub pagination left the approved endpoint')
        let response
        try { response = await fetch(url, { method, redirect: 'error', signal: deadline, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'orca-goals', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }) }
        catch { throw new Error(`GitHub ${method} request failed; verify the approved account and inspect uncertain writes`) }
        if (!response.ok) { await response.body?.cancel(); throw new Error(`GitHub ${method} request failed (${response.status})`) }
        let text = ''; const decoder = new TextDecoder()
        if (response.body) for await (const part of response.body) {
          bytes += part.byteLength
          if (bytes > 2 * 1024 * 1024) { await response.body.cancel().catch(() => {}); throw new Error('GitHub response budget exceeded') }
          text += decoder.decode(part, { stream: true })
        }
        text += decoder.decode()
        let result
        try { result = JSON.parse(text) } catch { throw new Error('GitHub returned invalid JSON') }
        if (!paginate) return result
        if (!Array.isArray(result)) throw new Error('GitHub pagination response is not a list')
        pages.push(...result)
        const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') || '')?.[1]
        url = next ? new URL(next) : null
      } while (url)
      return pages
    },
  }
}
