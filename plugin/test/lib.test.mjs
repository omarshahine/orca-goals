import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, symlinkSync, mkdtempSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { writeInHome, moveExclusiveInHome, appendAtomicInHome } from '../lib/files.mjs'
import { GuardError, resolveWritable } from '../lib/guard.mjs'
import { claudeProjectDir } from '../lib/paths.mjs'
import { fakeWorld, SYMLINK_SKIP } from './helpers.mjs'

test('guard refuses Orca and owner files (R2, R3)', () => {
  const { home } = fakeWorld()
  for (const rel of ['SOUL.md', 'AGENTS.md', 'CLAUDE.md', 'bot.json', 'MEMORY.md', 'skills/x/SKILL.md', 'memory/topic.md', '.claude/skills/x', 'soul.md']) {
    assert.throws(() => resolveWritable(home, rel), GuardError, rel)
  }
})

test('guard refuses paths outside the bot home or the allowed roots', () => {
  const { home } = fakeWorld()
  for (const rel of ['../other/USER.md', '/etc/passwd', 'notes.md', 'USER.md/x', 'dreams/../SOUL.md', '']) {
    assert.throws(() => resolveWritable(home, rel), GuardError, rel)
  }
})

test('guard refuses a symlink that escapes', { skip: SYMLINK_SKIP }, () => {
  const { home } = fakeWorld()
  const outside = mkdtempSync(join(tmpdir(), 'orca-goals-outside-'))
  symlinkSync(outside, join(home, 'dreams'))
  assert.throws(() => resolveWritable(home, 'dreams/alignment/latest.md'), /symlink/)
  mkdirSync(join(home, 'goals'))
  symlinkSync(join(home, 'SOUL.md'), join(home, 'goals', 'evil.md'))
  assert.throws(() => resolveWritable(home, 'goals/evil.md'), GuardError)
})

test('guard allows the orca-goals roots', () => {
  const { home } = fakeWorld()
  for (const rel of ['USER.md', 'dreams/alignment/2026-11-30.md', 'goals/x/GOAL.md', 'cron.d/a.yaml', 'proposals/soul/a.md', 'mind/state/000000000001.json']) {
    assert.doesNotThrow(() => resolveWritable(home, rel), rel)
  }
})

test('an allowed write is atomic and leaves no temp file', () => {
  const { home } = fakeWorld()
  writeInHome(home, 'dreams/alignment/latest.md', 'one\n')
  writeInHome(home, 'dreams/alignment/latest.md', 'two\n')
  assert.equal(readFileSync(join(home, 'dreams/alignment/latest.md'), 'utf8'), 'two\n')
  assert.deepEqual(readdirSync(join(home, 'dreams/alignment')), ['latest.md'])
})

test('claude project folder encoding matches Claude Code', () => {
  assert.equal(claudeProjectDir('/srv/fixture/.orca/bots/alphabot', { ORCA_GOALS_CLAUDE_PROJECTS: '/p' }, 'darwin'), '/p/-srv-fixture--orca-bots-alphabot')
})

test('input moves and atomic note appends refuse unrelated hard links', () => {
  const { home, env } = fakeWorld()
  const original = readFileSync(join(home, 'MEMORY.md'), 'utf8')
  mkdirSync(join(home, 'goals/pending'), { recursive: true })
  linkSync(join(home, 'MEMORY.md'), join(home, 'goals/pending/linked.md'))
  assert.throws(() => moveExclusiveInHome(home, 'goals/pending/linked.md', 'goals/processed/linked.md', env), /hard link/)
  assert.throws(() => appendAtomicInHome(home, 'goals/pending/linked.md', 'changed', env), /hard link/)
  assert.equal(readFileSync(join(home, 'MEMORY.md'), 'utf8'), original)
})
