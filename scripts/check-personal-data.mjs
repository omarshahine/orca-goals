import { execFileSync } from 'node:child_process'
import { readFileSync, existsSync, lstatSync, readlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// These are the only identity-bearing public identifiers approved for this repo.
const publicIdentifiers = ['https://github.com/omarshahine/orca-goals', 'omarshahine.goals']
publicIdentifiers.push(publicIdentifiers[0].split('/').slice(-2).join('/'))
const serviceNoreply=new Set(['noreply@github.com','noreply@anthropic.com','noreply@openai.com'])
export function scanText(text, denylist = []) {
  for (const identifier of publicIdentifiers) text = text.replaceAll(identifier, '')
  const findings = []
  const add = (rule, offset) => findings.push({ rule, line: text.slice(0, offset).split('\n').length })
  for (const match of text.matchAll(/[A-Z0-9][A-Z0-9.!#$%&'*+/=?^_`{|}~-]*@([A-Z0-9-]+(?:\.[A-Z0-9-]+)+)/gi)) {
    if (serviceNoreply.has(match[0].toLowerCase())) continue
    if (/^\d+(?:\.\d+)+$/.test(match[1])) continue
    if (!/^(example\.(com|org|net)|(?:users\.)?noreply\.github\.com)$/i.test(match[1])) add('email', match.index)
  }
  for (const match of text.matchAll(/\/(?:Users|home)\/[\w.-]+/g)) add('home-path', match.index)
  for (const match of text.matchAll(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g)) {
    const octets = match[0].split('.').map(Number)
    if (octets.some(value => value > 255)) continue
    const [a, b, c] = octets
    // Reserve the conventional 10.0.0.0/24 example subnet for synthetic tests.
    if ((a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 168) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 10 && !(b === 0 && c === 0))) add('private-ip', match.index)
  }
  for (const word of denylist.filter(Boolean)) {
    const literal = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, 'giu')
    for (const match of text.matchAll(pattern)) add('denylist', match.index)
  }
  return findings
}

export function loadDenylist(env = process.env, root = process.cwd()) {
  const local = resolve(root, '.personal-data-denylist')
  const parts = [env.PERSONAL_DATA_DENYLIST ?? '']
  if (existsSync(local)) {
    // Refuse a local private list unless Git confirms it cannot be committed normally.
    execFileSync('git', ['check-ignore', '-q', '--', '.personal-data-denylist'], { cwd: root })
    parts.push(readFileSync(local, 'utf8'))
  }
  return parts.join('\n').split(/\r?\n/).map(word => word.trim()).filter(Boolean)
}

export function collectPrText(event, git = args => execFileSync('git', args, { encoding: 'utf8' })) {
  if (!event.pull_request) return []
  const pr = event.pull_request
  const sha = /^[a-f0-9]{40,64}$/i
  if (!sha.test(pr.base?.sha ?? '') || !sha.test(pr.head?.sha ?? '')) throw new Error('Invalid PR range')
  return [pr.title ?? '', pr.body ?? '', git(['log', '--format=%B%n%an <%ae>%n%cn <%ce>', `${pr.base.sha}..${pr.head.sha}`, '--'])]
}

export function collectPushText(event, git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })) {
  const sha = /^[a-f0-9]{40,64}$/i
  if (!sha.test(event.before ?? '') || !sha.test(event.after ?? '')) throw new Error('Invalid push range')
  if (/^0+$/.test(event.after)) return [] // A deleted ref introduces no commits.
  const published = () => {
    const branch=event.repository?.default_branch
    if(typeof branch!=='string' || !branch)throw new Error('Missing default branch')
    git(['check-ref-format',`refs/heads/${branch}`])
    const tip=git(['rev-parse','--verify',`refs/remotes/origin/${branch}^{commit}`]).trim()
    if(!sha.test(tip))throw new Error('Invalid default branch revision')
    return {tip,branch}
  }
  let base = event.before
  let available = !/^0+$/.test(base)
  if (available) {
    try { git(['cat-file', '-e', `${base}^{commit}`]) } catch { available = false }
  }
  let baseline=null
  if(!available){baseline=published();base=baseline.tip}
  // A replacement default tip must scan reachable history, never head..head.
  // Feature pushes introduce no already-published default-branch commits.
  const replacement=!available && event.ref===`refs/heads/${baseline.branch}`
  const range=replacement && base===event.after ? event.after : `${base}..${event.after}`
  const feature=available && typeof event.ref==='string' && event.repository?.default_branch && event.ref!==`refs/heads/${event.repository.default_branch}`
  const exclude=feature?['--not',published().tip]:[]
  return [git(['log', '--format=%B%n%an <%ae>%n%cn <%ce>', range, ...exclude, '--'])]

}

export function main({cwd=process.cwd(),env=process.env,log=console.log,error=console.error}={}) {
  const root=execFileSync('git',['rev-parse','--show-toplevel'],{cwd,encoding:'utf8'}).trim()
  const git=args=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']})
  const denylist = loadDenylist(env,root)
  if (!denylist.length) log('::notice::PERSONAL_DATA_DENYLIST is absent or empty; running pattern checks only.')
  const paths = git(['ls-files', '-z']).split('\0').filter(Boolean)
  let count = 0
  const check = (text, label) => {
    for (const finding of scanText(text, denylist)) {
      error(`${label}:${finding.line}: ${finding.rule}`)
      count++
    }
  }
  paths.forEach((path, index) => {
    if (path === 'LICENSE') return
    check(path, `tracked filename #${index + 1}`)
    const full=resolve(root,path)
    let stat
    try { stat=lstatSync(full) } catch(e) { if(e.code==='ENOENT')return;throw e }
    if(stat.isSymbolicLink())check(readlinkSync(full),`tracked link #${index + 1}`)
    else if(stat.isFile())check(readFileSync(full, 'utf8'), `tracked file #${index + 1}`)
  })
  if (env.GITHUB_ACTIONS === 'true') {
    if (!env.GITHUB_EVENT_PATH) throw new Error('Missing Actions event payload')
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
    if (env.GITHUB_EVENT_NAME === 'push') {
      collectPushText(event,git).forEach(text => check(text, 'Push commit messages'))
    } else {
      collectPrText(event,git).forEach((text, index) => check(text, ['PR title', 'PR body', 'PR commit messages'][index]))
    }
  }
  if (count) {
    error(`Personal data check failed: ${count} finding(s). Values are omitted for privacy.`)
  } else log('Personal data check passed.')
  return count ? 1 : 0
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode=main() } catch { console.error('Personal data check could not complete. Check repository and PR range availability.'); process.exitCode = 1 }
}
