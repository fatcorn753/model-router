import type { PacingBand, PacingMode, QuotaBucketState, QuotaWindow } from './types.ts'

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000
export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000

/** Hard floor below which a subscription bucket is treated as exhausted (avoid hitting 0%). */
export const HARD_FLOOR_PCT = 10

/** Pace ratio thresholds for weekly stability. */
export const CONSERVE_THRESHOLD = 0.85
export const SURPLUS_THRESHOLD = 1.15

/**
 * Compute remaining_pct / ideal_remaining_pct.
 * - If resetAtMs is missing or already passed (<= nowMs), returns 1.0 (fresh window).
 * - Clamps ideal_pct to a minimum of 2% so the final ~3 hours before reset don't divide by ~0.
 */
export function computePaceRatio(window: QuotaWindow, nowMs: number): number {
  if (window.resetAtMs === null || window.resetAtMs <= nowMs) {
    return 1.0
  }
  const timeLeftMs = Math.min(window.resetAtMs - nowMs, window.windowMs)
  const idealPct = Math.max(2.0, (timeLeftMs / window.windowMs) * 100.0)
  return window.remainingPct / idealPct
}

export function classifyPaceBand(ratio: number | null, mode: PacingMode = 'standard'): PacingBand {
  if (mode === 'eco') return 'conserve'
  if (mode === 'boost') return 'surplus'
  if (ratio === null) return 'balanced'
  if (ratio < CONSERVE_THRESHOLD) return 'conserve'
  if (ratio > SURPLUS_THRESHOLD) return 'surplus'
  return 'balanced'
}

export interface BucketAssessment {
  usable: boolean
  reason?: string
  paceRatio: number | null
  band: PacingBand
}

/**
 * Evaluate whether a subscription bucket should be used right now, considering:
 * 1. Hard floor on 5-hour or weekly window (< 10% remaining -> skip unless boost & > 2%).
 * 2. Weekly time-pacing ratio (prevent early-week burnout).
 */
export function assessSubscriptionBucket(
  state: QuotaBucketState | undefined,
  nowMs: number,
  mode: PacingMode = 'standard',
): BucketAssessment {
  if (!state) {
    // Unknown quota -> allow optimistically under balanced band.
    return { usable: true, paceRatio: null, band: classifyPaceBand(null, mode) }
  }

  const floor = mode === 'boost' ? 3 : HARD_FLOOR_PCT

  if (state.fiveHour && state.fiveHour.remainingPct < floor) {
    return {
      usable: false,
      reason: `5h quota low (${Math.round(state.fiveHour.remainingPct)}% < ${floor}%)`,
      paceRatio: computePaceRatio(state.fiveHour, nowMs),
      band: 'conserve',
    }
  }

  if (state.weekly) {
    const ratio = computePaceRatio(state.weekly, nowMs)
    const band = classifyPaceBand(ratio, mode)

    if (state.weekly.remainingPct < floor) {
      return {
        usable: false,
        reason: `weekly quota low (${Math.round(state.weekly.remainingPct)}% < ${floor}%)`,
        paceRatio: ratio,
        band: 'conserve',
      }
    }

    // In eco mode or severe early-week overspend (ratio < 0.65 and < 40% left), hold back subscription.
    if (mode !== 'boost' && ratio < 0.65 && state.weekly.remainingPct < 40) {
      return {
        usable: false,
        reason: `weekly overspend (remaining ${Math.round(state.weekly.remainingPct)}%, pace ${ratio.toFixed(2)})`,
        paceRatio: ratio,
        band: 'conserve',
      }
    }

    return { usable: true, paceRatio: ratio, band }
  }

  return { usable: true, paceRatio: null, band: classifyPaceBand(null, mode) }
}
