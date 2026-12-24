import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assessSubscriptionBucket, classifyPaceBand, computePaceRatio, FIVE_HOUR_MS, WEEK_MS } from '../pacing.ts'

describe('pacing', () => {
  it('returns 1.0 when resetAtMs is null or already passed', () => {
    assert.equal(computePaceRatio({ remainingPct: 40, resetAtMs: null, windowMs: WEEK_MS }, 1000), 1.0)
    assert.equal(computePaceRatio({ remainingPct: 40, resetAtMs: 1000, windowMs: WEEK_MS }, 1000), 1.0)
    assert.equal(computePaceRatio({ remainingPct: 40, resetAtMs: 500, windowMs: WEEK_MS }, 1000), 1.0)
  })

  it('computes accurate weekly pace ratio', () => {
    const now = 0
    // Halfway through week (ideal = 50%), 25% remaining => 0.5
    const ratio = computePaceRatio({ remainingPct: 25, resetAtMs: WEEK_MS / 2, windowMs: WEEK_MS }, now)
    assert.ok(Math.abs(ratio - 0.5) < 1e-6)
    assert.equal(classifyPaceBand(ratio, 'standard'), 'conserve')
  })

  it('classifies surplus near end of week when quota remains', () => {
    const now = 0
    // 1 day left (ideal ~14.3%), 35% remaining => ~2.45 (surplus)
    const ratio = computePaceRatio({ remainingPct: 35, resetAtMs: WEEK_MS / 7, windowMs: WEEK_MS }, now)
    assert.ok(ratio > 2.0)
    assert.equal(classifyPaceBand(ratio, 'standard'), 'surplus')
  })

  it('skips subscription bucket below 5h hard floor', () => {
    const res = assessSubscriptionBucket(
      {
        bucket: 'claude',
        source: 'claude-stream',
        updatedAtMs: 0,
        fiveHour: { remainingPct: 5, resetAtMs: FIVE_HOUR_MS / 2, windowMs: FIVE_HOUR_MS },
        weekly: { remainingPct: 80, resetAtMs: WEEK_MS / 2, windowMs: WEEK_MS },
      },
      0,
      'standard',
    )
    assert.equal(res.usable, false)
    assert.match(res.reason ?? '', /5h quota low/)
  })

  it('applies early-week overspend brake unless boost mode', () => {
    const state = {
      bucket: 'claude',
      source: 'claude-stream' as const,
      updatedAtMs: 0,
      weekly: { remainingPct: 30, resetAtMs: WEEK_MS * 0.8, windowMs: WEEK_MS }, // ideal 80%, pace 0.375
    }
    assert.equal(assessSubscriptionBucket(state, 0, 'standard').usable, false)
    assert.equal(assessSubscriptionBucket(state, 0, 'boost').usable, true)
  })
})
