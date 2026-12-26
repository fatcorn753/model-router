import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DEFAULT_MODELS } from '../models.ts'
import { WEEK_MS } from '../pacing.ts'
import { isSafeOpenRouterFreeModel } from '../policy.ts'
import { routeTask, setCooldown } from '../router.ts'
import type { QuotaSnapshot } from '../types.ts'

const emptyQuota: QuotaSnapshot = { buckets: {}, cooldowns: {} }
const config = { secretPatterns: ['private-app'] }

describe('router', () => {
  it('picks free pool first on non-secret repo for summarize/survey/edit', () => {
    for (const role of ['summarize', 'survey', 'edit'] as const) {
      const res = routeTask({ role, workspacePath: '/work/public-app', nowMs: 1000 }, emptyQuota)
      assert.equal(res.ok, true)
      assert.equal(res.selected?.id, role === 'survey' ? 'oc-muse-ember-free' : 'oc-deepseek-free')
    }
  })

  it('skips free pool and copilot on secret repo', () => {
    const res = routeTask(
      { role: 'edit', workspacePath: '/work/private-app', nowMs: 1000 },
      emptyQuota,
      config,
    )
    assert.equal(res.ok, true)
    assert.equal(res.selected?.id, 'agy-helium-high')
    assert.ok(res.skipped.some((s) => s.modelId === 'oc-deepseek-free' && s.reason.includes('secret')))

    const ghRes = routeTask(
      { role: 'gh', workspacePath: '/work/private-app', nowMs: 1000 },
      emptyQuota,
      config,
    )
    assert.equal(ghRes.ok, true)
    // Copilot は既定では秘匿を受け取らない
    assert.equal(ghRes.selected?.id, 'claude-sonnet-low')
  })

  it('rotates free pool on cooldown and recovers after expiry', () => {
    const q1 = setCooldown(emptyQuota, 'oc-deepseek-free', 60_000, 1000)
    const r1 = routeTask({ role: 'edit', workspacePath: '/work/public-app', nowMs: 2000 }, q1)
    assert.equal(r1.selected?.id, 'oc-muse-ember-free')

    const r2 = routeTask({ role: 'edit', workspacePath: '/work/public-app', nowMs: 65_000 }, q1)
    assert.equal(r2.selected?.id, 'oc-deepseek-free')
  })

  it('promotes surplus subscription near weekly reset so quota is not wasted', () => {
    const now = 0
    const surplusQuota: QuotaSnapshot = {
      buckets: {
        'agy:gemini': {
          bucket: 'agy:gemini',
          source: 'agy-cli',
          updatedAtMs: now,
          weekly: { remainingPct: 60, resetAtMs: WEEK_MS / 7, windowMs: WEEK_MS }, // 1 day left, 60% left => surplus
        },
      },
      cooldowns: {},
    }
    const res = routeTask({ role: 'edit', workspacePath: '/work/public-app', nowMs: now }, surplusQuota)
    assert.equal(res.ok, true)
    assert.equal(res.selected?.id, 'agy-helium-high')
    assert.equal(res.pacingBand, 'surplus')
  })

  it('keeps design role on Claude Opus medium (99pt) and falls back to agy 3p when Claude exhausted', () => {
    const now = 0
    const q: QuotaSnapshot = {
      buckets: {
        claude: {
          bucket: 'claude',
          source: 'claude-stream',
          updatedAtMs: now,
          fiveHour: { remainingPct: 4, resetAtMs: 3600_000, windowMs: 5 * 3600_000 },
        },
      },
      cooldowns: {},
    }
    const r = routeTask({ role: 'design', workspacePath: '/work/public-app', nowMs: now }, q)
    assert.equal(r.ok, true)
    assert.equal(r.selected?.id, 'agy-claude-opus-medium')
  })

  it('blocks metered models by default and guards OpenRouter free model IDs', () => {
    assert.equal(isSafeOpenRouterFreeModel('openrouter/free'), true)
    assert.equal(isSafeOpenRouterFreeModel('z-ai/glm-5.3:free'), true)
    assert.equal(isSafeOpenRouterFreeModel('anthropic/claude-sonnet-4.5'), false)

    // Exclude all non-metered design candidates -> should fail when metered is off
    const res = routeTask(
      {
        role: 'design',
        excludeModelIds: ['claude-opus-medium', 'agy-claude-opus-medium', 'agy-orchestrator-neon', 'agy-neon-medium'],
      },
      emptyQuota,
    )
    assert.equal(res.ok, false)
    assert.ok(DEFAULT_MODELS.some((m) => m.id === 'or-metered-default' && !m.enabled))
  })
})
