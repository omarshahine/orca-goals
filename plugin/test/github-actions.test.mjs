import assert from 'node:assert/strict'
import { test } from 'node:test'
import { githubActions } from '../lib/github-actions.mjs'

test('GitHub transport pins its credential snapshot, refuses redirects and paginates only its endpoint', async () => {
  const previous = globalThis.fetch
  const environment = { GH_TOKEN: 'synthetic-token' }
  const client = await githubActions(environment).forAccount('fixture-owner')
  environment.GH_TOKEN = 'switched-token'
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), ...options })
    return new Response(JSON.stringify([{ id: calls.length }]), { headers: calls.length === 1 ? { link: '<https://api.github.com/repos/example/project/issues/12/comments?page=2>; rel="next"' } : {} })
  }
  try {
    assert.deepEqual(await client.request('GET', 'repos/example/project/issues/12/comments', null, true), [{ id: 1 }, { id: 2 }])
    assert.ok(calls.every(call => call.headers.Authorization === 'Bearer synthetic-token' && call.redirect === 'error'))
    globalThis.fetch = async () => new Response('[]', { headers: { link: '<https://other.example/collect>; rel="next"' } })
    await assert.rejects(client.request('GET', 'repos/example/project/issues/12/comments', null, true), /approved endpoint/)
  } finally { globalThis.fetch = previous }
})

test('transport preserves unicode across chunks and masks provider error bodies', async () => {
  const previous = globalThis.fetch
  const client = await githubActions({ GH_TOKEN: 'synthetic-token' }).forAccount('fixture-owner')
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
