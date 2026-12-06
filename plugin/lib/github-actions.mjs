// Credentials stay inside closures/child environments, never argv or reports.
// Fetch refuses redirects so an approved repository cannot redirect a write.
import { execFile } from 'node:child_process'

export function githubActions(environment = process.env) {
  const env = { ...environment }
  return {
    async forAccount(account) {
      if (env.GH_TOKEN || env.GITHUB_TOKEN) {
        const candidate = githubActions(env)
        try { if ((await candidate.request('GET', 'user'))?.login?.toLowerCase() === account.toLowerCase()) return candidate } catch {}
      }
      // gh gives environment tokens precedence even with --user. Remove them
      // while looking up this exact saved login; never switch global auth.
      const storedEnv = { ...env }; delete storedEnv.GH_TOKEN; delete storedEnv.GITHUB_TOKEN
      const token = await new Promise((resolve, reject) => {
        execFile('gh', ['auth', 'token', '--hostname', 'github.com', '--user', account], { env: storedEnv, timeout: 20000, maxBuffer: 16384 }, (err, stdout) => {
          if (err || !stdout.trim()) reject(new Error('approved GitHub account credentials unavailable'))
          else resolve(stdout.trim())
        })
      })
      return githubActions({ ...storedEnv, GH_TOKEN: token })
    },
    async request(method, path, body, paginate = false) {
      const token = env.GH_TOKEN || env.GITHUB_TOKEN
      if (!token) throw new Error('GitHub account must be pinned before use')
      let url = new URL(path, 'https://api.github.com/')
      const initial = url.pathname
      const deadline = AbortSignal.timeout(20000)
      const pages = []; let bytes = 0; let repositoryId = null
      const repository = /^\/repos\/([^/]+\/[^/]+)(\/issues\/\d+\/(?:comments|labels))$/.exec(initial)
      do {
        if (url.origin !== 'https://api.github.com') throw new Error('GitHub pagination left the approved endpoint')
        if (url.pathname !== initial) {
          if (!repository || !/^\/repositories\/\d+\//.test(url.pathname)) throw new Error('GitHub pagination left the approved endpoint')
          if (repositoryId === null) {
            const metadata = await this.request('GET', `repos/${repository[1]}`)
            if (!Number.isSafeInteger(metadata?.id) || metadata.full_name?.toLowerCase() !== repository[1].toLowerCase()) throw new Error('GitHub repository identity unavailable')
            repositoryId = metadata.id
          }
          if (url.pathname !== `/repositories/${repositoryId}${repository[2]}`) throw new Error('GitHub pagination left the approved repository endpoint')
        }
        let response
        try { response = await fetch(url, { method, redirect: 'manual', signal: deadline, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'orca-goals', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }) }
        catch { throw new Error(`GitHub ${method} request failed; verify the approved account and inspect uncertain writes`) }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel().catch(() => {})
          throw Object.assign(new Error('GitHub redirect refused; no request reached the redirected target'), { status: response.status, definitive: true })
        }
        let text = ''; const decoder = new TextDecoder()
        if (response.body) for await (const part of response.body) {
          bytes += part.byteLength
          if (bytes > 2 * 1024 * 1024) { await response.body.cancel().catch(() => {}); throw new Error('GitHub response budget exceeded') }
          text += decoder.decode(part, { stream: true })
        }
        text += decoder.decode()
        if (!response.ok) {
          let validation = false
          try { const error = JSON.parse(text); validation = /^validation failed/i.test(error.message || '') || (Array.isArray(error.errors) && error.errors.length > 0) } catch {}
          throw Object.assign(new Error(`GitHub ${method} request failed (${response.status})`), { status: response.status, definitive: [404, 410].includes(response.status) || response.status === 422 && validation })
        }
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
