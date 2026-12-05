import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JOB_TEMPLATES, pluginVersion, runtimeFiles, runtimeStamp } from '../lib/enroll.mjs'

test('runtime manifest paths and stamps are canonical on Windows and macOS', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const hash = createHash('sha256')
  for (const [rel, src] of runtimeFiles(root)) {
    assert.ok(rel.startsWith('mind/'))
    assert.ok(!rel.includes('\\'))
    const windowsRel = win32.normalize(rel)
    hash.update(windowsRel.replaceAll('\\', '/')).update('\0').update(readFileSync(src)).update('\0')
  }
  for (const job of JOB_TEMPLATES) hash.update(job).update(readFileSync(join(root, `templates/jobs/${job}.md`)))
  assert.equal(runtimeStamp(root), `${pluginVersion(root)}+${hash.digest('hex')}`)
})
