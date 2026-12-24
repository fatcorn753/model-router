export type AgentId = 'claude' | 'antigravity' | 'opencode' | 'copilot' | 'openrouter' | 'sakana'

export type BillingKind = 'free' | 'subscription' | 'metered'

export type EffortLevel = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type TaskRole =
  | 'summarize'
  | 'ask'
  | 'survey'
  | 'edit'
  | 'design'
  | 'gh'

export type PacingMode = 'eco' | 'standard' | 'boost'

export type PacingBand = 'conserve' | 'balanced' | 'surplus'

export interface ModelSpec {
  id: string
  agent: AgentId
  /** Provider/CLI model flag value (e.g. 'gemini-helium', 'claude-opus-5-5', 'opencode/deepseek-v4.1-flash-free'). */
  model: string
  effort?: EffortLevel
  billing: BillingKind
  /** Whether this model may receive repositories/prompts containing secrets. */
  allowsSecrets: boolean
  /** Quota bucket key in QuotaSnapshot (e.g. 'agy:gemini', 'agy:3p', 'claude', 'openrouter:free'). */
  quotaBucket: string
  /** True when this entry can be called directly via worker HTTP without launching an agent CLI. */
  directHttp?: boolean
  enabled: boolean
  label: string
}

export interface QuotaWindow {
  /** Remaining quota as 0..100 percentage. */
  remainingPct: number
  /** Reset timestamp in epoch milliseconds, or null if unknown. */
  resetAtMs: number | null
  /** Window duration in milliseconds (e.g. 7 days or 5 hours). */
  windowMs: number
}

export interface QuotaBucketState {
  bucket: string
  source: 'agy-cli' | 'claude-stream' | 'claude-statusline' | 'openrouter-api' | 'estimated'
  updatedAtMs: number
  weekly?: QuotaWindow
  fiveHour?: QuotaWindow
  /** Optional USD balance/usage info (OpenRouter). */
  usdUsed?: number
  usdLimitRemaining?: number | null
}

export interface QuotaSnapshot {
  buckets: Record<string, QuotaBucketState>
  /** Map of modelSpec.id -> epoch ms until which the model is in cooldown (rate limit / transient error). */
  cooldowns: Record<string, number>
}

export interface MeteredOverride {
  enabled: boolean
  scope: 'off' | 'next-task' | 'session' | 'project'
  projectPath?: string
}

export interface RouteRequest {
  role: TaskRole
  workspacePath?: string
  hasSecrets?: boolean
  mode?: PacingMode
  /** Model spec IDs already attempted and failed in this cascade chain. */
  excludeModelIds?: string[]
  /** Override candidate order or disabled flags. */
  disabledModelIds?: string[]
  meteredOverride?: MeteredOverride
  nowMs?: number
}

export interface SkippedCandidate {
  modelId: string
  reason: string
}

export interface RouteDecision {
  ok: boolean
  selected: ModelSpec | null
  pacingBand: PacingBand
  paceRatio: number | null
  reason: string
  skipped: SkippedCandidate[]
}

export interface RunLogEntry {
  id: string
  atMs: number
  role: TaskRole
  modelId: string
  agent: AgentId
  model: string
  effort?: EffortLevel
  billing: BillingKind
  outcome: 'launched' | 'success' | 'failed' | 'rate_limited' | 'escalated' | 'denied'
  durationMs?: number
  note?: string
}
