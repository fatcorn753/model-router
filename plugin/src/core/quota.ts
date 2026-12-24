import { FIVE_HOUR_MS, WEEK_MS } from './pacing.ts'
import type { QuotaBucketState } from './types.ts'

/**
 * Parse the JSON output of `agy usage --json`.
 * Extracts both `agy:gemini` and `agy:3p` (Claude and GPT models) buckets.
 */
export function parseAgyUsageJson(rawJson: string, nowMs: number = Date.now()): Record<string, QuotaBucketState> {
  const parsed = JSON.parse(rawJson) as {
    command?: {
      data?: {
        groups?: Array<{
          name?: string
          buckets?: Array<{
            id?: string
            window?: string
            remaining_fraction?: number
            reset_time?: string
          }>
        }>
      }
    }
  }

  const out: Record<string, QuotaBucketState> = {}
  const groups = parsed.command?.data?.groups ?? []

  for (const group of groups) {
    const groupName = (group.name ?? '').toLowerCase()
    const bucketKey = groupName.includes('gemini')
      ? 'agy:gemini'
      : groupName.includes('claude') || groupName.includes('gpt')
        ? 'agy:3p'
        : `agy:${groupName.replace(/\s+/g, '-') || 'unknown'}`

    const state: QuotaBucketState = {
      bucket: bucketKey,
      source: 'agy-cli',
      updatedAtMs: nowMs,
    }

    for (const b of group.buckets ?? []) {
      if (typeof b.remaining_fraction !== 'number') continue
      const remainingPct = Math.max(0, Math.min(100, b.remaining_fraction * 100))
      const resetAtMs = b.reset_time ? Date.parse(b.reset_time) : null
      const validReset = resetAtMs !== null && Number.isFinite(resetAtMs) ? resetAtMs : null

      if (b.window === 'weekly' || b.id?.includes('weekly')) {
        state.weekly = { remainingPct, resetAtMs: validReset, windowMs: WEEK_MS }
      } else if (b.window === '5h' || b.id?.includes('5h')) {
        state.fiveHour = { remainingPct, resetAtMs: validReset, windowMs: FIVE_HOUR_MS }
      }
    }

    out[bucketKey] = state
  }

  return out
}

/**
 * Parse NDJSON lines from `claude -p --output-format stream-json --verbose`
 * looking for `type: "rate_limit_event"`.
 */
export function parseClaudeRateLimitStream(ndjson: string, nowMs: number = Date.now()): QuotaBucketState | null {
  for (const line of ndjson.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('rate_limit_event')) continue
    try {
      const ev = JSON.parse(trimmed) as {
        type?: string
        rate_limit_info?: {
          unifiedWindows?: {
            five_hour?: { utilization?: number; resetsAt?: number }
            seven_day?: { utilization?: number; resetsAt?: number }
          }
        }
      }
      if (ev.type !== 'rate_limit_event') continue
      const windows = ev.rate_limit_info?.unifiedWindows
      if (!windows) continue

      const state: QuotaBucketState = {
        bucket: 'claude',
        source: 'claude-stream',
        updatedAtMs: nowMs,
      }
      if (typeof windows.five_hour?.utilization === 'number') {
        state.fiveHour = {
          remainingPct: Math.max(0, Math.min(100, (1 - windows.five_hour.utilization) * 100)),
          resetAtMs: typeof windows.five_hour.resetsAt === 'number' ? windows.five_hour.resetsAt * 1000 : null,
          windowMs: FIVE_HOUR_MS,
        }
      }
      if (typeof windows.seven_day?.utilization === 'number') {
        state.weekly = {
          remainingPct: Math.max(0, Math.min(100, (1 - windows.seven_day.utilization) * 100)),
          resetAtMs: typeof windows.seven_day.resetsAt === 'number' ? windows.seven_day.resetsAt * 1000 : null,
          windowMs: WEEK_MS,
        }
      }
      return state
    } catch {
      // Ignore malformed lines
    }
  }
  return null
}

/**
 * Parse OpenRouter `GET /api/v1/key` JSON response.
 */
export function parseOpenRouterKeyJson(rawJson: string, nowMs: number = Date.now()): QuotaBucketState | null {
  try {
    const parsed = JSON.parse(rawJson) as {
      data?: {
        usage?: number
        usage_monthly?: number
        limit?: number | null
        limit_remaining?: number | null
      }
    }
    const d = parsed.data
    if (!d) return null
    return {
      bucket: 'openrouter:metered',
      source: 'openrouter-api',
      updatedAtMs: nowMs,
      usdUsed: typeof d.usage_monthly === 'number' ? d.usage_monthly : d.usage,
      usdLimitRemaining: typeof d.limit_remaining === 'number' ? d.limit_remaining : null,
    }
  } catch {
    return null
  }
}
