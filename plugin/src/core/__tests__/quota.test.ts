import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseAgyUsageJson, parseClaudeRateLimitStream, parseOpenRouterKeyJson } from '../quota.ts'

describe('quota parsers', () => {
  it('parses real agy usage --json output', () => {
    const sample = JSON.stringify({
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.7055, reset_time: '2026-12-27T02:24:05Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.96, reset_time: '2026-12-20T20:27:55Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.36, reset_time: '2026-12-24T05:53:12Z' },
                { id: '3p-5h', window: '5h', remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    })
    const buckets = parseAgyUsageJson(sample, 1000)
    assert.ok(Math.abs((buckets['agy:gemini']?.weekly?.remainingPct ?? 0) - 70.55) < 0.01)
    assert.equal(buckets['agy:gemini']?.fiveHour?.remainingPct, 96)
    assert.equal(buckets['agy:3p']?.weekly?.remainingPct, 36)
    assert.equal(buckets['agy:3p']?.fiveHour?.resetAtMs, null)
  })

  it('parses real claude stream-json rate_limit_event', () => {
    const ndjson = [
      '{"type":"system","subtype":"init"}',
      '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","unifiedWindows":{"five_hour":{"utilization":0.3,"resetsAt":1797784800},"seven_day":{"utilization":0.2,"resetsAt":1798268400}}}}',
      '{"type":"result","subtype":"success"}',
    ].join('\n')
    const state = parseClaudeRateLimitStream(ndjson, 2000)
    assert.ok(state)
    assert.equal(state.bucket, 'claude')
    assert.ok(Math.abs((state.fiveHour?.remainingPct ?? 0) - 70) < 0.01)
    assert.ok(Math.abs((state.weekly?.remainingPct ?? 0) - 80) < 0.01)
    assert.equal(state.fiveHour?.resetAtMs, 1797784800 * 1000)
  })

  it('parses OpenRouter /api/v1/key response', () => {
    const state = parseOpenRouterKeyJson(
      JSON.stringify({ data: { usage: 1.25, usage_monthly: 0.45, limit: 10, limit_remaining: 9.55 } }),
      3000,
    )
    assert.ok(state)
    assert.equal(state.usdUsed, 0.45)
    assert.equal(state.usdLimitRemaining, 9.55)
  })
})
