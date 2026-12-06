import assert from 'node:assert/strict'
import { test } from 'node:test'
import { githubActions } from '../lib/github-actions.mjs'

test('refused redirects are definitive and never reach a redirected target', async () => {
  const previous = globalThis.fetch; const calls = []
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return new Response(null, { status: 301, headers: { location: 'https://api.github.com/repos/example/renamed/issues/1/comments' } }) }
  try {
    await assert.rejects(githubActions({ GH_TOKEN: 'synthetic-token' }).request('POST', 'repos/example/project/issues/1/comments', { body: 'Example' }), err => err.definitive === true && err.status === 301)
    assert.equal(calls.length, 1); assert.equal(calls[0].options.redirect, 'manual')
  } finally { globalThis.fetch = previous }
})

test('GitHub transport pins its credential snapshot, refuses redirects and paginates only its endpoint', async () => {
  const previous = globalThis.fetch
  const environment = { GH_TOKEN: 'synthetic-token' }
  const provider = githubActions(environment)
  environment.GH_TOKEN = 'switched-token'
  const calls = []
  globalThis.fetch = async (url, options) => {
    if (new URL(url).pathname === '/user') return new Response('{"login":"fixture-owner"}')
    calls.push({ url: String(url), ...options })
    return new Response(JSON.stringify([{ id: calls.length }]), { headers: calls.length === 1 ? { link: '<https://api.github.com/repos/example/project/issues/12/comments?page=2>; rel="next"' } : {} })
  }
  try {
    const client = await provider.forAccount('fixture-owner')
    assert.deepEqual(await client.request('GET', 'repos/example/project/issues/12/comments', null, true), [{ id: 1 }, { id: 2 }])
    assert.ok(calls.every(call => call.headers.Authorization === 'Bearer synthetic-token' && call.redirect === 'manual'))
    globalThis.fetch = async () => new Response('[]', { headers: { link: '<https://other.example/collect>; rel="next"' } })
    await assert.rejects(client.request('GET', 'repos/example/project/issues/12/comments', null, true), /approved endpoint/)
  } finally { globalThis.fetch = previous }
})

test('transport preserves unicode across chunks and masks provider error bodies', async () => {
  const previous = globalThis.fetch
  const client = githubActions({ GH_TOKEN: 'synthetic-token' })
  const bytes = new TextEncoder().encode(JSON.stringify({ body: 'Fixture 🐋' }))
  globalThis.fetch = async () => new Response(new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close() } }))
  try {
    assert.equal((await client.request('GET', 'user')).body, 'Fixture 🐋')
    globalThis.fetch = async () => new Response('private provider error text', { status: 403 })
    await assert.rejects(client.request('POST', 'repos/example/project/issues/12/comments', { body: 'Fixture' }), error => /403/.test(error.message) && !error.message.includes('private provider'))
  } finally { globalThis.fetch = previous }
})


test('stored credentials are selected for the approved account without changing global auth', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, delimiter } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'github-action-auth-'))
  writeFileSync(join(root, 'gh'), '#!/usr/bin/env node\nif (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["auth","token","--hostname","github.com","--user","fixture-owner"])) process.exit(2); process.stdout.write("synthetic-stored-token");\n', { mode: 0o755 })
  const previous = globalThis.fetch
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer synthetic-stored-token')
    return new Response('{"login":"fixture-owner"}')
  }
  try {
    const client = await githubActions({ PATH: root + delimiter + process.env.PATH }).forAccount('fixture-owner')
    assert.equal((await client.request('GET', 'user')).login, 'fixture-owner')
  } finally { globalThis.fetch = previous }
})

test('pagination accepts GitHub repository-id aliases only for the original repository', async () => {
  const previous = globalThis.fetch
  const client = githubActions({ GH_TOKEN: 'synthetic-token' })
  let wrong = false
  globalThis.fetch = async url => {
    const path = new URL(url).pathname
    if (path === '/repos/example/project') return new Response('{"id":123,"full_name":"example/project"}')
    if (path.startsWith('/repositories/')) return new Response('[{"id":2}]')
    return new Response('[{"id":1}]', { headers: { link: `<https://api.github.com/repositories/${wrong ? 999 : 123}/issues/12/comments?page=2>; rel="next"` } })
  }
  try {
    assert.deepEqual(await client.request('GET', 'repos/example/project/issues/12/comments', null, true), [{ id: 1 }, { id: 2 }])
    wrong = true
    await assert.rejects(client.request('GET', 'repos/example/project/issues/12/comments', null, true), /approved endpoint|repository/)
  } finally { globalThis.fetch = previous }
})


test('a wrong-login environment token cannot shadow the approved mixed-case stored login', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, delimiter } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'github-action-shadow-'))
  writeFileSync(join(root, 'gh'), '#!/usr/bin/env node\nif (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["auth","token","--hostname","github.com","--user","Fixture-Owner"])) process.exit(2); process.stdout.write("synthetic-approved-token");\n', { mode: 0o755 })
  const previous = globalThis.fetch
  globalThis.fetch = async (_url, options) => new Response(JSON.stringify({ login: options.headers.Authorization === 'Bearer synthetic-approved-token' ? 'fixture-owner' : 'other-login' }))
  try {
    const client = await githubActions({ PATH: root + delimiter + process.env.PATH, GH_TOKEN: 'synthetic-other-login' }).forAccount('Fixture-Owner')
    assert.equal((await client.request('GET', 'user')).login, 'fixture-owner')
  } finally { globalThis.fetch = previous }
})

test('only definitive missing/gone and validation rejections are classified as failed', async () => {
  const previous = globalThis.fetch
  const client = githubActions({ GH_TOKEN: 'synthetic-token' })
  try {
    for (const [status, body, definitive] of [[404, {}, true], [410, {}, true], [422, { message: 'Validation Failed' }, true], [422, { message: 'Unknown outcome' }, false], [503, {}, false]]) {
      globalThis.fetch = async () => new Response(JSON.stringify(body), { status })
      await assert.rejects(client.request('POST', 'repos/example/project/issues/12/comments', { body: 'Fixture' }), error => error.status === status && error.definitive === definitive)
    }
  } finally { globalThis.fetch = previous }
})
