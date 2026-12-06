import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, symlinkSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { scanText, collectPrText, collectPushText, loadDenylist, main } from '../check-personal-data.mjs'

test('reserved examples and ordinary references pass', () => {
  assert.deepEqual(scanText('alex@example.com alex@example.org alex@example.net 123+alex@users.noreply.github.com @AGENTS.md 10.0.0.1'), [])
})
test('email domains are exact and case insensitive', () => {
  for (const domain of ['invalid.test', 'example.com.invalid.test', 'notnoreply.github.com']) {
    assert.equal(scanText('alex@' + domain)[0].rule, 'email')
  }
  assert.deepEqual(scanText('Alex@EXAMPLE.COM'), [])
})
test('home directories are blocked', () => {
  for (const prefix of ['Users', 'home']) assert.equal(scanText('/' + prefix + '/alex-example/data')[0].rule, 'home-path')
})
test('private address boundaries and synthetic subnet', () => {
  const ip = (...octets) => octets.join('.')
  for (const address of [ip(100,64,0,1), ip(100,127,255,254), ip(192,168,1,1), ip(10,1,2,3), ip(172,16,0,1), ip(172,31,255,254)]) {
    assert.equal(scanText(address)[0].rule, 'private-ip')
  }
  for (const address of [ip(100,63,0,1), ip(100,128,0,1), ip(172,32,0,1), ip(192,168,300,1), ip(10,0,0,4)]) assert.deepEqual(scanText(address), [])
})
test('denylist is newline separated and findings omit values', () => {
  assert.deepEqual(loadDenylist({ PERSONAL_DATA_DENYLIST: 'Alex Example\r\n\nExample Private' }), ['Alex Example', 'Example Private'])
  assert.deepEqual(scanText('first\nALEX EXAMPLE', ['Alex Example']), [{ rule: 'denylist', line: 2 }])
})
test('PR title, body and full commit messages are collected using validated SHAs', () => {
  const base = 'a'.repeat(40), head = 'b'.repeat(40)
  const event = { pull_request: { title: 'Synthetic title', body: 'Synthetic body', base: { sha: base }, head: { sha: head } } }
  assert.deepEqual(collectPrText(event, args => { assert.deepEqual(args, ['log', '--format=%B%n%an <%ae>%n%cn <%ce>', `${base}..${head}`, '--']); return 'Subject\n\nCommit body' }), ['Synthetic title', 'Synthetic body', 'Subject\n\nCommit body'])
  assert.deepEqual(collectPrText({}), [])
  assert.throws(() => collectPrText({ pull_request: { base: { sha: '--invalid' } } }), /Invalid PR range/)
})

test('denylist matches complete tokens and phrases without substring false positives', () => {
  assert.deepEqual(scanText('maximum study example token_name préalex', ['max', 'stu', 'alex', 'token']), [])
  assert.equal(scanText('MAX, Alex Example; (a+b)', ['max', 'Alex Example', 'a+b']).length, 3)
  assert.deepEqual(scanText('axb', ['a+b']), [])
  assert.equal(scanText('alex-example', ['alex']).length, 1)
})
test('approved public identifiers pass with the repository handle denied', () => {
  // Read the existing approved identifier rather than duplicate its identity in fixtures.
  const source = readFileSync(new URL('../check-personal-data.mjs', import.meta.url), 'utf8')
  const url = source.match(/https:\/\/github\.com\/[^' ]+/)[0]
  const short = url.split('/').slice(-2).join('/')
  const handle = short.split('/')[0]
  assert.deepEqual(scanText(`${url}/issues/1 ${url}.git orca plugin install ${short}`, [handle]), [])
  assert.equal(scanText(handle, [handle]).length, 1)
})
test('push commits use the previous tip when available', () => {
  const before = 'a'.repeat(40), after = 'b'.repeat(40)
  const calls = []
  const messages = collectPushText({ before, after }, args => {
    calls.push(args)
    return args[0] === 'log' ? 'Synthetic subject\n\nAlex Example' : ''
  })
  assert.deepEqual(calls, [['cat-file', '-e', `${before}^{commit}`], ['log', '--format=%B%n%an <%ae>%n%cn <%ce>', `${before}..${after}`, '--']])
  assert.equal(scanText(messages[0], ['Alex Example']).length, 1)
})
test('new refs and unavailable force-push tips exclude default-branch history', () => {
  const after = 'b'.repeat(40), base = 'c'.repeat(40)
  for (const before of ['0'.repeat(40), 'a'.repeat(40)]) {
    const calls = []
    const messages = collectPushText({ before, after, repository: { default_branch: 'stable' } }, args => {
      calls.push(args)
      if (args[0] === 'cat-file') throw new Error('unavailable previous tip')
      if (args[0] === 'rev-parse') return base + '\n'
      if (args[0] === 'log') return 'Synthetic subject'
      return ''
    })
    assert.deepEqual(calls.filter(args => args[0] !== 'cat-file'), [
      ['check-ref-format', 'refs/heads/stable'],
      ['rev-parse', '--verify', 'refs/remotes/origin/stable^{commit}'],
      ['log', '--format=%B%n%an <%ae>%n%cn <%ce>', `${base}..${after}`, '--'],
    ])
    assert.deepEqual(messages, ['Synthetic subject'])
  }
})
test('deleted refs do not read commits and invalid push ranges fail closed', () => {
  const before = 'a'.repeat(40), after = 'b'.repeat(40)
  assert.deepEqual(collectPushText({ before, after: '0'.repeat(40) }, () => assert.fail('deleted ref')), [])
  assert.throws(() => collectPushText({ before: '--invalid', after }), /Invalid push range/)
  assert.throws(() => collectPushText({ before: '0'.repeat(40), after }), /Missing default branch/)
  assert.throws(() => collectPushText({ before: '0'.repeat(40), after, repository: { default_branch: 'stable' } }, () => 'invalid'), /Invalid default branch revision/)
})
test('noreply mailboxes on unapproved domains stay blocked', () => {
  for (const mailbox of ['noreply', 'no-reply', 'NOREPLY']) {
    assert.equal(scanText(`Co-authored-by: Example Agent <${mailbox + '@' + 'notifications.test'}>`)[0].rule, 'email')
  }
  for (const mailbox of ['alex', 'alex-noreply', 'noreply-alex']) {
    assert.equal(scanText(mailbox + '@notifications.test')[0].rule, 'email')
  }
})

test('numeric dependency versions are not email addresses',()=>{
 assert.deepEqual(scanText('package@1.2.3 tool@26.12.5'),[])
})
test('an unavailable default-branch old tip scans reachable replacement history',()=>{
 const head='b'.repeat(40), calls=[]
 collectPushText({before:'a'.repeat(40),after:head,ref:'refs/heads/main',repository:{default_branch:'main'}},args=>{
  calls.push(args);if(args[0]==='cat-file')throw new Error('missing');if(args[0]==='rev-parse')return head;return ''
 })
 assert.ok(calls.some(a=>a[0]==='log' && a.at(-2)===head),'must not scan head..head')
})

test('main resolves the repository root and handles deleted and non-regular tracked paths',()=>{
 const root=mkdtempSync(join(tmpdir(),'public-guard-')), logs=[]
 execFileSync('git',['init','-q'],{cwd:root})
 mkdirSync(join(root,'nested'));writeFileSync(join(root,'ordinary.txt'),'safe text')
 execFileSync('git',['add','ordinary.txt'],{cwd:root})
 const options={cwd:join(root,'nested'),env:{GITHUB_ACTIONS:'false'},log:s=>logs.push(s),error:s=>logs.push(s)}
 assert.equal(main(options),0)
 renameSync(join(root,'ordinary.txt'),join(root,'untracked.txt'))
 assert.equal(main(options),0,'a tracked deletion is valid')
 if(process.platform!=='win32'){
  symlinkSync('untracked.txt',join(root,'link'));execFileSync('git',['add','link'],{cwd:root})
  assert.equal(main(options),0,'a symlink is scanned as a target name, never opened')
 }
 const denied='Synthetic Forbidden';writeFileSync(join(root,'ordinary.txt'),denied)
 assert.equal(main({...options,env:{...options.env,PERSONAL_DATA_DENYLIST:denied}}),1)
 assert.ok(logs.every(line=>!line.includes(denied)),'diagnostics must omit private values')
})

test('main scans author and committer identities in Actions commit ranges',()=>{
 const root=mkdtempSync(join(tmpdir(),'public-guard-')),logs=[],denied='Synthetic Forbidden'
 const git=args=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']})
 git(['init','-q','-b','main']);writeFileSync(join(root,'safe.txt'),'safe');git(['add','safe.txt'])
 git(['-c',`user.name=${denied}`,'-c','user.email=author@example.com','commit','-qm','Synthetic commit'])
 const head=git(['rev-parse','HEAD']).trim();git(['update-ref','refs/remotes/origin/main',head])
 const payload=join(root,'event.json');writeFileSync(payload,JSON.stringify({before:'0'.repeat(40),after:head,ref:'refs/heads/main',repository:{default_branch:'main'}}))
 const count=main({cwd:root,env:{PERSONAL_DATA_DENYLIST:denied,GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'push',GITHUB_EVENT_PATH:payload},log:s=>logs.push(s),error:s=>logs.push(s)})
 assert.equal(count,1);assert.ok(logs.some(l=>l.includes('Push commit messages')))
 assert.ok(logs.every(l=>!l.includes(denied)))
})

test('feature pushes exclude commits already published on the default branch',()=>{
 const before='a'.repeat(40),after='b'.repeat(40),tip='c'.repeat(40),calls=[]
 collectPushText({before,after,ref:'refs/heads/feature',repository:{default_branch:'main'}},args=>{calls.push(args);return args[0]==='rev-parse'?tip:''})
 assert.ok(calls.some(a=>a[0]==='log' && a.includes('--not') && a.includes(tip)))
})
test('a new feature branch at the default tip introduces no historical commits',()=>{
 const tip='b'.repeat(40),calls=[]
 collectPushText({before:'0'.repeat(40),after:tip,ref:'refs/heads/feature',repository:{default_branch:'main'}},args=>{calls.push(args);return args[0]==='rev-parse'?tip:''})
 assert.ok(calls.some(a=>a[0]==='log' && a.includes(`${tip}..${tip}`)))
})

test('hosted web-merge and agent noreply identities pass while personal mailboxes fail',()=>{
 const address=(local,domain)=>[local,domain].join('@')
 const hosted=[`GitHub <${address('noreply','github.com')}>`,`Example Contributor <${address('123+example-contributor','users.noreply.github.com')}>`,`Co-authored-by: Claude <${address('noreply','anthropic.com')}>`,`Co-authored-by: Codex <${address('noreply','openai.com')}>`].join('\n')
 assert.deepEqual(scanText(hosted),[])
 for(const email of [address('person','github.com'),address('person','private.test'),address('noreply','unknown.test'),address('noreply','github.com.invalid.test')])assert.equal(scanText(email)[0].rule,'email')
})
test('main accepts a hosted merge committer and agent trailers but rejects a personal author',()=>{
 const root=mkdtempSync(join(tmpdir(),'hosted-identity-')),logs=[]
 const address=(local,domain)=>[local,domain].join('@')
 const git=(args,env={})=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,...env}})
 git(['init','-q','-b','main']);writeFileSync(join(root,'safe.txt'),'safe');git(['add','safe.txt'])
 const service={GIT_AUTHOR_NAME:'Example Contributor',GIT_AUTHOR_EMAIL:address('123+example-contributor','users.noreply.github.com'),GIT_COMMITTER_NAME:'GitHub',GIT_COMMITTER_EMAIL:address('noreply','github.com')}
 const message=`Synthetic web merge\n\nCo-authored-by: Claude <${address('noreply','anthropic.com')}>\nCo-authored-by: Codex <${address('noreply','openai.com')}>`
 git(['-c','user.name=Example Contributor','-c',`user.email=${address('123+example-contributor','users.noreply.github.com')}`,'commit','-qm',message],service)
 const first=git(['rev-parse','HEAD']).trim(),payload=join(root,'event.json')
 const check=(before,after)=>{
  git(['update-ref','refs/remotes/origin/main',after])
  writeFileSync(payload,JSON.stringify({before,after,ref:'refs/heads/main',repository:{default_branch:'main'}}))
  return main({cwd:root,env:{GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'push',GITHUB_EVENT_PATH:payload},log:s=>logs.push(s),error:s=>logs.push(s)})
 }
 assert.equal(check('0'.repeat(40),first),0)
 writeFileSync(join(root,'safe.txt'),'another safe change');git(['add','safe.txt'])
 git(['-c','user.name=Example Contributor','-c',`user.email=${address('person','private.test')}`,'commit','-qm','Synthetic personal-author fixture'],{...service,GIT_AUTHOR_EMAIL:address('person','private.test')})
 assert.equal(check(first,git(['rev-parse','HEAD']).trim()),1)
 assert.ok(logs.some(l=>l.includes('email')))
})
