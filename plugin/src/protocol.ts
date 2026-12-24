import type {
  MeteredOverride,
  PacingBand,
  PacingMode,
  QuotaSnapshot,
  RouteDecision,
  RunLogEntry,
  TaskRole,
} from './core/types.ts'

export interface BucketPacingDto {
  band: PacingBand
  paceRatio: number | null
}

export interface HubStateDto {
  quota: QuotaSnapshot
  mode: PacingMode
  metered: MeteredOverride
  hookEnforceRewrite: boolean
  pacing: Record<string, BucketPacingDto>
  recentRuns: RunLogEntry[]
  lastError: string | null
  lastRefreshedAtMs: number | null
}

export interface LaunchRoleInput {
  role: TaskRole
  prompt: string
  workspacePath?: string
  hasSecrets?: boolean
}

export interface LaunchRoleOutput {
  ok: boolean
  decision: RouteDecision
  launchedVia?: string
  responseText?: string
  detail?: string
}

declare module 'orca' {
  interface PluginRequests {
    'state.get': { input: undefined; output: HubStateDto }
    'quota.refresh': { input: undefined; output: HubStateDto }
    'quota.refreshClaude': { input: undefined; output: HubStateDto }
    'mode.set': { input: { mode: PacingMode }; output: HubStateDto }
    'metered.set': { input: MeteredOverride; output: HubStateDto }
    'hookRewrite.set': { input: { enabled: boolean }; output: HubStateDto }
    'route.preview': {
      input: { role: TaskRole; workspacePath?: string; hasSecrets?: boolean }
      output: RouteDecision
    }
    'route.launch': { input: LaunchRoleInput; output: LaunchRoleOutput }
    'cooldown.clear': { input: undefined; output: HubStateDto }
    'runs.clear': { input: undefined; output: HubStateDto }
  }
  interface PluginPanelEvents {
    'state.changed': HubStateDto
  }
}
