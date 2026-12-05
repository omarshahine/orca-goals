import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { scanText, collectPrText, collectPushText, loadDenylist } from '../check-personal-data.mjs'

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
  assert.deepEqual(collectPrText(event, args => { assert.deepEqual(args, ['log', '--format=%B', `${base}..${head}`, '--']); return 'Subject\n\nCommit body' }), ['Synthetic title', 'Synthetic body', 'Subject\n\nCommit body'])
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
  assert.deepEqual(calls, [['cat-file', '-e', `${before}^{commit}`], ['log', '--format=%B', `${before}..${after}`, '--']])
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
      ['log', '--format=%B', `${base}..${after}`, '--'],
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
test('standard noreply mailboxes pass while personal mailboxes remain blocked', () => {
  for (const mailbox of ['noreply', 'no-reply', 'NOREPLY']) {
    assert.deepEqual(scanText(`Co-authored-by: Example Agent <${mailbox + '@' + 'notifications.test'}>`), [])
  }
  for (const mailbox of ['alex', 'alex-noreply', 'noreply-alex']) {
    assert.equal(scanText(mailbox + '@notifications.test')[0].rule, 'email')
  }
})
