import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { loadRouterConfig, loadUserConfig, mergeCatalog, scanSecretFiles } from '../../config.ts'
import { resolveHasSecrets } from '../policy.ts'
import { routeTask } from '../router.ts'
import type { ModelSpec } from '../types.ts'

const root = mkdtempSync(join(tmpdir(), 'model-router-test-'))
after(() => rmSync(root, { recursive: true, force: true }))

function file(path: string, body = ''): string {
  const full = join(root, path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, body)
  return full
}

describe('secret detection', () => {
  it('fails closed', () => {
    assert.equal(resolveHasSecrets({}), true)
    assert.equal(resolveHasSecrets({ hasSecrets: false }), false)
    assert.equal(resolveHasSecrets({ hasSecrets: false, workspacePath: '/a/x', patterns: ['/a/x/'] }), true)
    assert.equal(scanSecretFiles(join(root, 'missing')), true)
  })

  it('finds secret files but ignores samples', () => {
    file('clean/.env.example')
    file('clean/src/app.ts')
    assert.equal(scanSecretFiles(join(root, 'clean')), false)
    file('dirty/config/.env.production')
    assert.equal(scanSecretFiles(join(root, 'dirty')), true)
  })

  it('checks the main checkout of a linked worktree', () => {
    file('main/.env')
    mkdirSync(join(root, 'main/.git/worktrees/wt'), { recursive: true })
    file('wt/.git', `gitdir: ${join(root, 'main/.git/worktrees/wt')}\n`)
    assert.equal(scanSecretFiles(join(root, 'wt')), true)
  })
})

describe('user config', () => {
  it('treats a missing file as empty and a broken file as all-secret', () => {
    assert.equal(loadUserConfig(join(root, 'none.json')).error, null)
    const { router, error } = loadRouterConfig({ path: file('broken.json', '{') })
    assert.ok(error)
    const res = routeTask(
      { role: 'edit', hasSecrets: false },
      { buckets: {}, cooldowns: {} },
      { ...router, unavailableAgents: [] },
    )
    assert.equal(res.selected?.allowsSecrets, true)
  })

  it('never lets free or paid OpenRouter entries bypass the guards', () => {
    const base = { enabled: true, label: 'x', quotaBucket: 'x', allowsSecrets: true }
    const models: ModelSpec[] = [
      { ...base, id: 'f', agent: 'opencode', model: 'm', billing: 'free' },
      { ...base, id: 'p', agent: 'openrouter', model: 'vendor/paid', billing: 'subscription' },
      { ...base, id: 'op', agent: 'opencode', model: 'openrouter/vendor/paid', billing: 'free' },
      { ...base, id: 'of', agent: 'opencode', model: 'openrouter/vendor/x:free', billing: 'free' },
    ]
    const catalog = mergeCatalog({ models, secretsAllowedAgents: ['copilot'] })
    assert.equal(catalog.find((m) => m.id === 'f')?.allowsSecrets, false)
    assert.equal(catalog.find((m) => m.id === 'p')?.billing, 'metered')
    assert.equal(catalog.find((m) => m.id === 'op')?.billing, 'metered')
    assert.equal(catalog.find((m) => m.id === 'of')?.billing, 'free')
    assert.equal(catalog.find((m) => m.id === 'copilot-auto')?.allowsSecrets, true)
  })

  it('skips agents that are not available', () => {
    const res = routeTask(
      { role: 'edit', hasSecrets: false },
      { buckets: {}, cooldowns: {} },
      { unavailableAgents: ['opencode', 'antigravity', 'copilot'] },
    )
    assert.equal(res.selected?.id, 'claude-sonnet-low')
  })
})
