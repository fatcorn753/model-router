import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  assessSubscriptionBucket,
  isSafeOpenRouterFreeModel,
  parseAgyUsageJson,
  parseClaudeRateLimitStream,
  parseOpenRouterKeyJson,
  rewriteLaunchCommand,
  routeTask,
  setCooldown,
  type MeteredOverride,
  type PacingMode,
  type QuotaSnapshot,
  type RunLogEntry,
  type TaskRole,
} from './core/index.ts'
import { loadRouterConfig } from './config.ts'
import type { BucketPacingDto, HubStateDto, LaunchRoleInput, LaunchRoleOutput } from './protocol.ts'

const STORAGE_QUOTA = 'modelRouter.quota'
const STORAGE_METERED = 'modelRouter.metered'
const STORAGE_RUNS = 'modelRouter.runs'
const SHARED_STATE_DIR = join(homedir(), '.cache', 'model-router')
const SHARED_STATE_FILE = join(SHARED_STATE_DIR, 'state.json')
const SHARED_RUNS_FILE = join(SHARED_STATE_DIR, 'runs.jsonl')

const DEFAULT_QUOTA: QuotaSnapshot = { buckets: {}, cooldowns: {} }
const DEFAULT_METERED: MeteredOverride = { enabled: false, scope: 'off' }

function execFileAsync(
  file: string,
  args: string[],
  timeoutMs = 25_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout ?? '', stderr: err ? `${err.message}\n${stderr ?? ''}` : (stderr ?? '') })
    })
  })
}

function toPlainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

async function readMcpRuns(): Promise<RunLogEntry[]> {
  if (!existsSync(SHARED_RUNS_FILE)) return []
  try {
    const raw = await readFile(SHARED_RUNS_FILE, 'utf-8')
    const out: RunLogEntry[] = []
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t) continue
      try {
        out.push(JSON.parse(t) as RunLogEntry)
      } catch {
        // skip malformed line
      }
    }
    return out.slice(-50)
  } catch {
    return []
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let quota: QuotaSnapshot = { ...DEFAULT_QUOTA }
  let mode: PacingMode = 'standard'
  let metered: MeteredOverride = { ...DEFAULT_METERED }
  let hookEnforceRewrite = false
  let extraSecretPatterns: string[] = []
  let recentRuns: RunLogEntry[] = []
  let lastError: string | null = null
  let lastRefreshedAtMs: number | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let runsWatchTimer: ReturnType<typeof setInterval> | null = null
  let lastRunsMtimeMs = 0

  async function syncFromMcpFiles(): Promise<void> {
    // Sync cooldowns written by MCP report_outcome
    if (existsSync(SHARED_STATE_FILE)) {
      try {
        const parsed = JSON.parse(await readFile(SHARED_STATE_FILE, 'utf-8')) as {
          quota?: { cooldowns?: Record<string, number> }
        }
        const extCd = parsed.quota?.cooldowns
        if (extCd && typeof extCd === 'object') {
          const merged = { ...quota.cooldowns }
          for (const [k, v] of Object.entries(extCd)) {
            if (typeof v === 'number' && v > (merged[k] ?? 0)) {
              merged[k] = v
            }
          }
          quota = { ...quota, cooldowns: merged }
        }
      } catch {
        // ignore
      }
    }
  }

  async function buildSnapshotDto(skipMcpSync = false): Promise<HubStateDto> {
    if (!skipMcpSync) {
      await syncFromMcpFiles()
    }
    const mcpRuns = await readMcpRuns()
    const mergedMap = new Map<string, RunLogEntry>()
    for (const r of [...recentRuns, ...mcpRuns]) {
      mergedMap.set(r.id, r)
    }
    const mergedRuns = [...mergedMap.values()].sort((a, b) => b.atMs - a.atMs).slice(0, 30)

    const now = Date.now()
    const pacing: Record<string, BucketPacingDto> = {}
    for (const key of ['agy:gemini', 'agy:3p', 'claude']) {
      const a = assessSubscriptionBucket(quota.buckets[key], now, mode)
      pacing[key] = { band: a.band, paceRatio: a.paceRatio }
    }

    return toPlainJson({
      quota,
      mode,
      metered,
      hookEnforceRewrite,
      pacing,
      recentRuns: mergedRuns,
      lastError,
      lastRefreshedAtMs,
    })
  }

  async function resolveActiveWorkspacePath(explicitPath?: string): Promise<string | undefined> {
    if (explicitPath) return explicitPath
    try {
      const ctx = await orca.host.call('workspace.readContext')
      const wsId = ctx?.workspaceId
      if (!wsId) return undefined
      const list = await orca.host.call('workspace.list')
      const match = list.workspaces.find((w) => w.id === wsId)
      return match?.path
    } catch {
      return undefined
    }
  }

  async function mirrorSharedState(): Promise<void> {
    try {
      await mkdir(SHARED_STATE_DIR, { recursive: true })
      await writeFile(
        SHARED_STATE_FILE,
        JSON.stringify(
          {
            updatedAtMs: Date.now(),
            quota,
            mode,
            metered,
            extraSecretPatterns,
          },
          null,
          2,
        ),
        'utf-8',
      )
    } catch (err) {
      orca.log(`model-router: failed to mirror shared state: ${String(err)}`)
    }
  }

  async function updateStatusBar(): Promise<void> {
    const now = Date.now()
    const gem = quota.buckets['agy:gemini']
    const tp = quota.buckets['agy:3p']
    const cl = quota.buckets['claude']

    const parts: string[] = []
    if (gem?.weekly) parts.push(`G:${Math.round(gem.weekly.remainingPct)}%`)
    if (tp?.weekly) parts.push(`3p:${Math.round(tp.weekly.remainingPct)}%`)
    if (cl?.weekly) parts.push(`C:${Math.round(cl.weekly.remainingPct)}%`)

    const text = parts.length > 0 ? `Hub ${parts.join(' ')}` : `Hub (${mode})`
    const gemAssess = assessSubscriptionBucket(gem, now, mode)
    const tone =
      mode === 'boost'
        ? 'accent'
        : gemAssess.band === 'conserve'
          ? 'warning'
          : gemAssess.band === 'surplus'
            ? 'success'
            : 'neutral'

    try {
      await orca.host.call('statusBar.update', {
        id: 'quota-summary',
        text,
        tone,
        tooltip: `Model Router (${mode}) — click to refresh quota`,
      })
    } catch {
      // statusBar.update is desktop-only; ignore when headless
    }
  }

  async function broadcastState(skipMcpSync = false): Promise<HubStateDto> {
    const dto = await buildSnapshotDto(skipMcpSync)
    orca.panels.post('state.changed', dto)
    await Promise.all([updateStatusBar(), mirrorSharedState()])
    return dto
  }

  function schedulePoll(pollMs: number): void {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = setInterval(() => {
      void refreshQuota()
    }, pollMs)
    pollTimer.unref?.()
  }

  function startRunsWatcher(): void {
    if (runsWatchTimer) clearInterval(runsWatchTimer)
    runsWatchTimer = setInterval(() => {
      if (!existsSync(SHARED_RUNS_FILE)) return
      void stat(SHARED_RUNS_FILE)
        .then((st) => {
          if (st.mtimeMs > lastRunsMtimeMs) {
            lastRunsMtimeMs = st.mtimeMs
            return broadcastState()
          }
        })
        .catch(() => {})
    }, 5_000)
    runsWatchTimer.unref?.()
  }

  async function loadSettings(): Promise<number> {
    const s = await orca.settings.get()
    const m = s.pacingMode
    if (m === 'eco' || m === 'standard' || m === 'boost') mode = m
    hookEnforceRewrite = Boolean(s.hookEnforceRewrite)
    const rawPat = typeof s.extraSecretPatterns === 'string' ? s.extraSecretPatterns : ''
    extraSecretPatterns = rawPat
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
    const sec = typeof s.pollIntervalSec === 'number' && s.pollIntervalSec >= 60 ? s.pollIntervalSec : 300
    return sec * 1000
  }

  async function getOpenRouterKey(): Promise<string | null> {
    return (await orca.secrets.get('openrouterApiKey')) ?? process.env.OPENROUTER_API_KEY ?? null
  }

  async function refreshQuota(): Promise<HubStateDto> {
    const now = Date.now()
    const errors: string[] = []

    const agyRes = await execFileAsync('agy', ['usage', '--json'])
    if (agyRes.ok && agyRes.stdout.trim()) {
      try {
        const parsed = parseAgyUsageJson(agyRes.stdout, now)
        quota = { ...quota, buckets: { ...quota.buckets, ...parsed } }
      } catch (e) {
        errors.push(`agy parse: ${String(e)}`)
      }
    } else if (agyRes.stderr.trim()) {
      errors.push(`agy usage: ${agyRes.stderr.trim().slice(0, 120)}`)
    }

    const orKey = await getOpenRouterKey()
    if (orKey) {
      try {
        const resp = await fetch('https://openrouter.ai/api/v1/key', {
          headers: { Authorization: `Bearer ${orKey}` },
        })
        if (resp.ok) {
          const parsed = parseOpenRouterKeyJson(await resp.text(), now)
          if (parsed) {
            quota = { ...quota, buckets: { ...quota.buckets, [parsed.bucket]: parsed } }
          }
        }
      } catch (e) {
        errors.push(`openrouter: ${String(e)}`)
      }
    }

    lastRefreshedAtMs = now
    lastError = errors.length > 0 ? errors.join('; ') : null
    await orca.storage.set(STORAGE_QUOTA, quota as unknown as Record<string, unknown>)
    return broadcastState()
  }

  /**
   * On-demand Claude quota probe via official `claude -p --output-format stream-json --verbose`
   * (reads `rate_limit_event` without touching any private API).
   */
  async function refreshClaudeQuota(): Promise<HubStateDto> {
    const now = Date.now()
    const res = await execFileAsync(
      'claude',
      ['-p', 'ok', '--model', 'haiku', '--no-session-persistence', '--tools', '', '--output-format', 'stream-json', '--verbose'],
      30_000,
    )
    const parsed = parseClaudeRateLimitStream(res.stdout, now)
    if (parsed) {
      quota = { ...quota, buckets: { ...quota.buckets, claude: parsed } }
      lastError = null
      lastRefreshedAtMs = now
      await orca.storage.set(STORAGE_QUOTA, quota as unknown as Record<string, unknown>)
    } else {
      lastError = `claude quota probe: ${res.stderr.trim().slice(0, 120) || 'no rate_limit_event'}`
    }
    return broadcastState()
  }

  async function appendRun(entry: RunLogEntry): Promise<void> {
    const clean = toPlainJson(entry)
    recentRuns = [...recentRuns.slice(-99), clean]
    await orca.storage.set(STORAGE_RUNS, recentRuns as unknown as Record<string, unknown>[])
  }

  async function launchRole(input: LaunchRoleInput): Promise<LaunchRoleOutput> {
    const resolvedPath = await resolveActiveWorkspacePath(input.workspacePath)
    const orKey = await getOpenRouterKey()

    const decision = routeTask(
      {
        role: input.role,
        workspacePath: resolvedPath,
        hasSecrets: input.hasSecrets,
        mode,
        meteredOverride: metered,
      },
      quota,
      routerConfig(Boolean(orKey)),
    )

    if (!decision.ok || !decision.selected) {
      return toPlainJson({ ok: false, decision, detail: decision.reason })
    }

    const sel = decision.selected
    const runId = `run_${Date.now().toString(36)}`
    const t0 = Date.now()

    if (sel.billing === 'metered' && metered.scope === 'next-task') {
      metered = { enabled: false, scope: 'off' }
      await orca.storage.set(STORAGE_METERED, metered as unknown as Record<string, unknown>)
    }

    // Direct HTTP path for OpenRouter (:free strictly guarded unless metered explicitly approved)
    if (sel.agent === 'openrouter' && sel.directHttp && orKey) {
      if (sel.billing === 'free' && !isSafeOpenRouterFreeModel(sel.model)) {
        return toPlainJson({ ok: false, decision, detail: `blocked unsafe non-free OpenRouter model: ${sel.model}` })
      }
      try {
        const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${orKey}`,
            'Content-Type': 'application/json',
            'X-Title': 'Model Router (Orca)',
          },
          body: JSON.stringify({
            model: sel.model,
            messages: [{ role: 'user', content: input.prompt.trim() }],
          }),
        })
        const durationMs = Date.now() - t0
        if (!resp.ok) {
          if (resp.status === 429) {
            quota = setCooldown(quota, sel.id, 10 * 60 * 1000)
            await orca.storage.set(STORAGE_QUOTA, quota as unknown as Record<string, unknown>)
          }
          const errBody = (await resp.text()).slice(0, 160)
          await appendRun({
            id: runId,
            atMs: Date.now(),
            role: input.role,
            modelId: sel.id,
            agent: sel.agent,
            model: sel.model,
            billing: sel.billing,
            outcome: resp.status === 429 ? 'rate_limited' : 'failed',
            durationMs,
            note: `HTTP ${resp.status}: ${errBody}`,
          })
          await broadcastState()
          return toPlainJson({ ok: false, decision, detail: `OpenRouter HTTP ${resp.status}: ${errBody}` })
        }
        const json = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
        const content = json.choices?.[0]?.message?.content ?? ''
        await appendRun({
          id: runId,
          atMs: Date.now(),
          role: input.role,
          modelId: sel.id,
          agent: sel.agent,
          model: sel.model,
          billing: sel.billing,
          outcome: 'success',
          durationMs,
          note: `OpenRouter HTTP (${Math.round(durationMs / 100) / 10}s)`,
        })
        await broadcastState()
        return toPlainJson({ ok: true, decision, launchedVia: 'OpenRouter HTTP', responseText: content, detail: decision.reason })
      } catch (e) {
        return toPlainJson({ ok: false, decision, detail: String(e) })
      }
    }

    if (sel.agent === 'claude' || sel.agent === 'antigravity' || sel.agent === 'opencode' || sel.agent === 'copilot') {
      const args = ['agent', 'launch', '--agent', sel.agent, '--model', sel.model]
      if (sel.effort && sel.agent !== 'opencode') {
        args.push('--effort', sel.effort)
      }
      if (input.workspacePath) {
        args.push('--worktree', `path:${input.workspacePath}`)
      } else {
        args.push('--worktree', 'active')
      }
      if (input.prompt.trim()) {
        args.push('--prompt', input.prompt.trim())
      }
      args.push('--json')

      const res = await execFileAsync('orca', args, 30_000)
      if (!res.ok) {
        if (/rate|limit|quota|429/i.test(res.stderr + res.stdout)) {
          quota = setCooldown(quota, sel.id, 10 * 60 * 1000)
          await orca.storage.set(STORAGE_QUOTA, quota as unknown as Record<string, unknown>)
        }
        await appendRun({
          id: runId,
          atMs: Date.now(),
          role: input.role,
          modelId: sel.id,
          agent: sel.agent,
          model: sel.model,
          effort: sel.effort,
          billing: sel.billing,
          outcome: 'failed',
          durationMs: Date.now() - t0,
          note: (res.stderr || res.stdout).slice(0, 160),
        })
        await broadcastState()
        return toPlainJson({ ok: false, decision, detail: (res.stderr || res.stdout).slice(0, 200) })
      }

      await appendRun({
        id: runId,
        atMs: Date.now(),
        role: input.role,
        modelId: sel.id,
        agent: sel.agent,
        model: sel.model,
        effort: sel.effort,
        billing: sel.billing,
        outcome: 'launched',
        durationMs: Date.now() - t0,
        note: decision.reason,
      })
      await broadcastState()
      return toPlainJson({ ok: true, decision, launchedVia: `orca agent launch (${sel.agent})`, detail: decision.reason })
    }

    return toPlainJson({ ok: false, decision, detail: `unsupported agent '${sel.agent}'` })
  }

  function routerConfig(hasOpenRouterKey: boolean) {
    const { router, error } = loadRouterConfig({ extraSecretPatterns, hasOpenRouterKey })
    if (error) orca.log(`model-router config error (treating all workspaces as secret): ${error}`)
    return router
  }

  orca.hooks.on('agent.launch.before', (event, next) => {
    if (!hookEnforceRewrite) return
    const inferredRole: TaskRole = event.agent === 'claude' ? 'design' : event.agent === 'copilot' ? 'gh' : 'survey'
    const decision = routeTask({ role: inferredRole, mode, meteredOverride: metered }, quota, routerConfig(false))
    if (!decision.ok || !decision.selected) return
    if (decision.selected.agent !== event.agent) return

    const rewritten = rewriteLaunchCommand({
      agent: event.agent,
      command: event.command,
      model: decision.selected.model,
      effort: decision.selected.effort,
    })
    if (rewritten.changed) {
      orca.log(`model-router hook rewrote ${event.agent}: ${rewritten.command}`)
      return next({ ...event, command: rewritten.command })
    }
  })

  orca.commands.register('model-router.refreshQuota', async () => {
    await refreshQuota()
    return 'Model Router quota refreshed'
  })

  orca.panels.handle('state.get', async () => buildSnapshotDto())
  orca.panels.handle('quota.refresh', async () => refreshQuota())
  orca.panels.handle('quota.refreshClaude', async () => refreshClaudeQuota())

  orca.panels.handle('mode.set', async ({ mode: nextMode }) => {
    mode = nextMode
    await orca.settings.set('pacingMode', nextMode)
    return broadcastState()
  })

  orca.panels.handle('metered.set', async (nextMetered) => {
    metered = nextMetered
    await orca.storage.set(STORAGE_METERED, metered as unknown as Record<string, unknown>)
    return broadcastState()
  })

  orca.panels.handle('hookRewrite.set', async ({ enabled }) => {
    hookEnforceRewrite = enabled
    await orca.settings.set('hookEnforceRewrite', enabled)
    return broadcastState()
  })

  orca.panels.handle('route.preview', async (input) => {
    const resolvedPath = await resolveActiveWorkspacePath(input.workspacePath)
    const orKey = await getOpenRouterKey()
    return toPlainJson(
      routeTask(
        {
          role: input.role,
          workspacePath: resolvedPath,
          hasSecrets: input.hasSecrets,
          mode,
          meteredOverride: metered,
        },
        quota,
        routerConfig(Boolean(orKey)),
      ),
    )
  })

  orca.panels.handle('route.launch', async (input) => launchRole(input))

  orca.panels.handle('cooldown.clear', async () => {
    quota = { ...quota, cooldowns: {} }
    await orca.storage.set(STORAGE_QUOTA, quota as unknown as Record<string, unknown>)
    return broadcastState(true)
  })

  orca.panels.handle('runs.clear', async () => {
    recentRuns = []
    await orca.storage.set(STORAGE_RUNS, [])
    try {
      await mkdir(SHARED_STATE_DIR, { recursive: true })
      await writeFile(SHARED_RUNS_FILE, '', 'utf-8')
    } catch {
      // ignore
    }
    return broadcastState()
  })

  void (async () => {
    const [storedQuota, storedMetered, storedRuns, pollMs] = await Promise.all([
      orca.storage.get(STORAGE_QUOTA),
      orca.storage.get(STORAGE_METERED),
      orca.storage.get(STORAGE_RUNS),
      loadSettings(),
    ])
    if (storedQuota && typeof storedQuota === 'object') {
      quota = storedQuota as unknown as QuotaSnapshot
    }
    if (storedMetered && typeof storedMetered === 'object') {
      metered = storedMetered as unknown as MeteredOverride
    }
    if (Array.isArray(storedRuns)) {
      recentRuns = storedRuns as unknown as RunLogEntry[]
    }
    await refreshQuota()
    schedulePoll(pollMs)
    startRunsWatcher()
  })()

  orca.settings.onDidChange(() => {
    void loadSettings().then((pollMs) => {
      schedulePoll(pollMs)
      return broadcastState()
    })
  })
}
