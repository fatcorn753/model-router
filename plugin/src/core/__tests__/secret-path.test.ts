import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { pathAliases, scanSecretFiles } from '../../config.ts'
import { resolveHasSecrets } from '../policy.ts'

const base = mkdtempSync(join(tmpdir(), 'mr-secret-'))
const repo = join(base, 'private-app')
mkdirSync(join(repo, '.git'), { recursive: true })
mkdirSync(join(repo, 'src'))
mkdirSync(join(base, 'public'))
symlinkSync(repo, join(base, 'link'))
after(() => rmSync(base, { recursive: true, force: true }))

const check = (workspacePath: string, hasSecrets?: boolean) =>
  resolveHasSecrets({ hasSecrets, workspacePath, patterns: ['/private-app/'], pathAliases, scanSecretFiles })

describe('secret path detection', () => {
  it('matches patterns through `..` and symlinks', () => {
    assert.equal(check(`${base}/public/../private-app`), true)
    assert.equal(check(join(base, 'link')), true)
    assert.equal(check(join(base, 'public')), false)
  })

  it('treats a non-boolean hasSecrets as secret', () => {
    assert.equal(check(join(base, 'public'), 'true' as unknown as boolean), true)
  })

  it('finds the repository root .env from a subdirectory', () => {
    assert.equal(scanSecretFiles(join(repo, 'src')), false)
    writeFileSync(join(repo, '.env'), 'X=1')
    assert.equal(scanSecretFiles(join(repo, 'src')), true)
  })
})
