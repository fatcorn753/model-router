import { DEFAULT_MODELS, DEFAULT_ROLE_CHAINS, getModelById } from './models.ts'
import { assessSubscriptionBucket, classifyPaceBand } from './pacing.ts'
import { checkModelPolicy, resolveHasSecrets } from './policy.ts'
import type {
  AgentId,
  ModelSpec,
  PacingBand,
  QuotaSnapshot,
  RouteDecision,
  RouteRequest,
  SkippedCandidate,
  TaskRole,
} from './types.ts'

export interface RouterConfig {
  catalog?: readonly ModelSpec[]
  roleChains?: Partial<Record<TaskRole, readonly string[]>>
  /** Path substrings of repositories that contain secrets. */
  secretPatterns?: readonly string[]
  /** Returns true when the workspace holds secret files (injected: needs the filesystem). */
  scanSecretFiles?: (workspacePath: string) => boolean
  disabledModelIds?: readonly string[]
  /** Treat every request as secret (e.g. the user config is unreadable). */
  forceSecrets?: boolean
  /** Agents that cannot be used here (CLI not installed, no API key). */
  unavailableAgents?: readonly AgentId[]
}

/**
 * Reorder candidate IDs based on pacing mode & subscription surplus:
 * - In `boost` mode or when a subscription bucket has surplus (paceRatio > 1.15, e.g. near weekly reset),
 *   promote subscription candidates ahead of free pool so unused weekly quota isn't wasted.
 * - In `eco` mode or `conserve`, keep free pool first.
 */
function orderCandidates(
  ids: readonly string[],
  catalog: readonly ModelSpec[],
  quota: QuotaSnapshot,
  nowMs: number,
  mode: 'eco' | 'standard' | 'boost',
): string[] {
  if (mode === 'eco') return [...ids]

  const specs = ids.map((id) => getModelById(id, catalog)).filter((m): m is ModelSpec => Boolean(m))
  const hasSurplusSub = specs.some((m) => {
    if (m.billing !== 'subscription') return false
    const a = assessSubscriptionBucket(quota.buckets[m.quotaBucket], nowMs, mode)
    return a.usable && a.band === 'surplus'
  })

  if (mode === 'boost' || hasSurplusSub) {
    const subs = ids.filter((id) => getModelById(id, catalog)?.billing === 'subscription')
    const rest = ids.filter((id) => getModelById(id, catalog)?.billing !== 'subscription')
    return [...subs, ...rest]
  }
  return [...ids]
}

export function routeTask(
  req: RouteRequest,
  quota: QuotaSnapshot,
  config: RouterConfig = {},
): RouteDecision {
  const nowMs = req.nowMs ?? Date.now()
  const mode = req.mode ?? 'standard'
  const catalog = config.catalog ?? DEFAULT_MODELS
  const chain = config.roleChains?.[req.role] ?? DEFAULT_ROLE_CHAINS[req.role]
  const hasSecrets = resolveHasSecrets({
    hasSecrets: config.forceSecrets || req.hasSecrets,
    workspacePath: req.workspacePath,
    patterns: config.secretPatterns,
    pathAliases: config.pathAliases,
    scanSecretFiles: config.scanSecretFiles,
  })
  const disabledModelIds = [...(config.disabledModelIds ?? []), ...(req.disabledModelIds ?? [])]
  const excluded = new Set(req.excludeModelIds ?? [])

  const skipped: SkippedCandidate[] = []
  // Drop unavailable agents before ordering so their quota does not influence pacing.
  const available = chain.filter((id) => {
    const agent = getModelById(id, catalog)?.agent
    if (!agent || !config.unavailableAgents?.includes(agent)) return true
    skipped.push({ modelId: id, reason: `${agent} is not available on this machine` })
    return false
  })
  const orderedIds = orderCandidates(available, catalog, quota, nowMs, mode)

  for (const id of orderedIds) {
    if (excluded.has(id)) {
      skipped.push({ modelId: id, reason: 'excluded by cascade retry' })
      continue
    }

    const spec = getModelById(id, catalog)
    if (!spec) {
      skipped.push({ modelId: id, reason: 'unknown model id' })
      continue
    }

    const policy = checkModelPolicy(spec, {
      hasSecrets,
      disabledModelIds,
      meteredOverride: req.meteredOverride,
      workspacePath: req.workspacePath,
    })
    if (!policy.allowed) {
      skipped.push({ modelId: id, reason: policy.reason })
      continue
    }

    const cooldownUntil = quota.cooldowns[id] ?? 0
    if (cooldownUntil > nowMs) {
      const secs = Math.ceil((cooldownUntil - nowMs) / 1000)
      skipped.push({ modelId: id, reason: `in cooldown (${secs}s left)` })
      continue
    }

    if (spec.billing === 'subscription') {
      const assessment = assessSubscriptionBucket(quota.buckets[spec.quotaBucket], nowMs, mode)
      if (!assessment.usable) {
        skipped.push({ modelId: id, reason: assessment.reason ?? 'quota exhausted' })
        continue
      }
      return {
        ok: true,
        selected: spec,
        pacingBand: assessment.band,
        paceRatio: assessment.paceRatio,
        reason: `selected ${spec.label} (${assessment.band}${assessment.paceRatio !== null ? `, pace ${assessment.paceRatio.toFixed(2)}` : ''})`,
        skipped,
      }
    }

    // Free or enabled metered candidate
    const band: PacingBand = classifyPaceBand(null, mode)
    return {
      ok: true,
      selected: spec,
      pacingBand: band,
      paceRatio: null,
      reason: `selected ${spec.label} (${spec.billing})`,
      skipped,
    }
  }

  return {
    ok: false,
    selected: null,
    pacingBand: classifyPaceBand(null, mode),
    paceRatio: null,
    reason: `no eligible candidate for role '${req.role}' (${skipped.length} skipped)`,
    skipped,
  }
}

export function setCooldown(
  quota: QuotaSnapshot,
  modelId: string,
  durationMs: number,
  nowMs: number = Date.now(),
): QuotaSnapshot {
  return {
    ...quota,
    cooldowns: {
      ...quota.cooldowns,
      [modelId]: nowMs + durationMs,
    },
  }
}
