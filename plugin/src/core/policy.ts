import type { MeteredOverride, ModelSpec } from './types.ts'

function normalizePath(value: string): string {
  return value.normalize('NFC').toLowerCase()
}

/**
 * Secret detection fails closed: anything we cannot judge is treated as secret.
 * `hasSecrets: false` from a caller never overrides a positive detection.
 */
export function resolveHasSecrets(opts: {
  hasSecrets?: boolean
  workspacePath?: string
  patterns?: readonly string[]
  /** 同じ場所を指す別表記(`..` の解決、symlink の実体、worktree の本体)。 */
  pathAliases?: (workspacePath: string) => readonly string[]
  scanSecretFiles?: (workspacePath: string) => boolean
}): boolean {
  // MCP の引数は型が保証されない。"true" などの false 以外の値は秘匿とみなす。
  if (opts.hasSecrets !== undefined && opts.hasSecrets !== false) return true
  if (!opts.workspacePath) return opts.hasSecrets !== false
  // Trailing slash so that a '/dir/name/' pattern also matches the directory itself.
  const paths = [opts.workspacePath, ...(opts.pathAliases?.(opts.workspacePath) ?? [])]
  const targets = paths.map((p) => `${normalizePath(p)}/`)
  if ((opts.patterns ?? []).some((p) => p && targets.some((t) => t.includes(normalizePath(p))))) return true
  return opts.scanSecretFiles?.(opts.workspacePath) ?? false
}

/**
 * Strict safety guard: OpenRouter free pool may ONLY invoke `:free` models or `openrouter/free`.
 * Prevents accidental metered charges if someone misconfigures a model ID.
 */
export function isSafeOpenRouterFreeModel(modelId: string): boolean {
  return modelId === 'openrouter/free' || modelId.endsWith(':free')
}

export function isMeteredAllowed(
  override: MeteredOverride | undefined,
  workspacePath?: string,
): boolean {
  if (!override || !override.enabled || override.scope === 'off') return false
  if (override.scope === 'project') {
    return Boolean(override.projectPath && workspacePath && workspacePath.startsWith(override.projectPath))
  }
  return true
}

export function checkModelPolicy(
  spec: ModelSpec,
  opts: {
    hasSecrets: boolean
    disabledModelIds?: readonly string[]
    meteredOverride?: MeteredOverride
    workspacePath?: string
  },
): { allowed: true } | { allowed: false; reason: string } {
  if (!spec.enabled) {
    return { allowed: false, reason: 'model disabled in catalog' }
  }
  if (opts.disabledModelIds?.includes(spec.id)) {
    return { allowed: false, reason: 'model disabled by user setting' }
  }
  if (spec.billing === 'metered' && !isMeteredAllowed(opts.meteredOverride, opts.workspacePath)) {
    return { allowed: false, reason: 'metered billing is off' }
  }
  if (spec.agent === 'openrouter' && spec.billing === 'free' && !isSafeOpenRouterFreeModel(spec.model)) {
    return { allowed: false, reason: `unsafe non-free OpenRouter model id: ${spec.model}` }
  }
  if (opts.hasSecrets && !spec.allowsSecrets) {
    return { allowed: false, reason: 'skipped on secret workspace' }
  }
  return { allowed: true }
}
