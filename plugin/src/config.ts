/**
 * 利用者ごとの設定(~/.config/model-router/config.json)を読み、RouterConfig に変換する。
 * ファイルシステムに触れる処理はここに置き、core/ は純粋なまま保つ。
 */

import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { DEFAULT_MODELS, DEFAULT_ROLE_CHAINS } from './core/models.ts'
import { isSafeOpenRouterFreeModel } from './core/policy.ts'
import type { RouterConfig } from './core/router.ts'
import type { AgentId, ModelSpec, TaskRole } from './core/types.ts'

export const CONFIG_PATH = join(homedir(), '.config', 'model-router', 'config.json')

export interface UserConfig {
  secretRepoPatterns?: string[]
  secretsAllowedAgents?: AgentId[]
  disabledModelIds?: string[]
  models?: ModelSpec[]
  roleChains?: Partial<Record<TaskRole, string[]>>
  /** PATH で見つからない CLI の場所。 */
  cliPaths?: Partial<Record<AgentId, string>>
}

const CLI_NAMES: Partial<Record<AgentId, string>> = {
  claude: 'claude',
  antigravity: 'agy',
  opencode: 'opencode',
  copilot: 'copilot',
}

const AGENTS: readonly string[] = ['claude', 'antigravity', 'opencode', 'copilot', 'openrouter', 'sakana']
const BILLINGS: readonly string[] = ['free', 'subscription', 'metered']

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}

function validate(raw: unknown): UserConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be a JSON object')
  const c = raw as Record<string, unknown>
  for (const key of ['secretRepoPatterns', 'secretsAllowedAgents', 'disabledModelIds']) {
    if (c[key] !== undefined && !isStringArray(c[key])) throw new Error(`${key} must be a string array`)
  }
  for (const m of (c.models ?? []) as ModelSpec[]) {
    const ok =
      typeof m?.id === 'string' &&
      typeof m.model === 'string' &&
      AGENTS.includes(m.agent) &&
      BILLINGS.includes(m.billing)
    if (!ok) throw new Error('models[] needs id, model, agent, billing')
  }
  for (const [role, ids] of Object.entries((c.roleChains ?? {}) as Record<string, unknown>)) {
    if (!(role in DEFAULT_ROLE_CHAINS) || !isStringArray(ids)) throw new Error(`roleChains.${role} is invalid`)
  }
  return c as UserConfig
}

/** ファイルが無いのは正常。壊れているときは error を返し、呼び出し側は全て秘匿扱いにする。 */
export function loadUserConfig(path: string = CONFIG_PATH): { config: UserConfig; error: string | null } {
  if (!existsSync(path)) return { config: {}, error: null }
  try {
    return { config: validate(JSON.parse(readFileSync(path, 'utf-8'))), error: null }
  } catch (e) {
    return { config: {}, error: `${path}: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 追加モデルは同じ id を上書きする。無料モデルに秘匿は渡さず、OpenRouter の有料モデル(opencode 経由も)は従量扱いにする。 */
export function mergeCatalog(config: UserConfig): ModelSpec[] {
  const byId = new Map(DEFAULT_MODELS.map((m) => [m.id, m]))
  for (const m of config.models ?? []) {
    byId.set(m.id, { ...m, enabled: m.enabled ?? true, label: m.label ?? m.id, quotaBucket: m.quotaBucket ?? m.agent, allowsSecrets: m.allowsSecrets === true })
  }
  return [...byId.values()].map((m) => {
    const viaOpenRouter = m.agent === 'openrouter' ? m.model : /^openrouter\/(.+)$/.exec(m.model)?.[1]
    const paid = viaOpenRouter !== undefined && !isSafeOpenRouterFreeModel(viaOpenRouter)
    const billing = paid ? 'metered' : m.billing
    const allowsSecrets =
      billing !== 'free' && (m.allowsSecrets || Boolean(config.secretsAllowedAgents?.includes(m.agent)))
    return { ...m, billing, allowsSecrets }
  })
}

const SECRET_FILE = /^(\.env(\..+)?|credentials\.json|id_rsa|id_ed25519|.+\.(pem|key|p12))$/i
const SAMPLE_FILE = /\.(example|sample|template)$/i
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__'])
const MAX_DEPTH = 3
const MAX_ENTRIES = 20_000

/** サブディレクトリならリポジトリの root、linked worktree ならその本体も返す。 */
function repoRootsOf(start: string): string[] {
  for (let dir = start; ; dir = dirname(dir)) {
    const dotGit = join(dir, '.git')
    if (existsSync(dotGit)) {
      if (statSync(dotGit).isDirectory()) return [dir]
      // linked worktree には gitignore 対象の .env が無いので、本体の作業ツリーも調べる。
      const gitdir = resolve(dir, readFileSync(dotGit, 'utf-8').replace(/^gitdir:/, '').trim())
      const commonDir = dirname(dirname(gitdir))
      return basename(commonDir) === '.git' ? [dir, dirname(commonDir)] : [dir]
    }
    if (dirname(dir) === dir) return []
  }
}

/** パターン照合に使う別表記。解決できない場合は `..` を畳んだ形だけ返す(走査側が秘匿にする)。 */
export function pathAliases(workspacePath: string): string[] {
  const resolved = resolve(workspacePath)
  try {
    const real = realpathSync(resolved)
    return [resolved, real, ...repoRootsOf(real)]
  } catch {
    return [resolved]
  }
}

/** 調べきれない場合(存在しない・読めない・多すぎる)は true。深さ MAX_DEPTH より下は見ない。 */
export function scanSecretFiles(workspacePath: string): boolean {
  try {
    const root = realpathSync(resolve(workspacePath))
    const queue = [...new Set([root, ...repoRootsOf(root)])].map((dir) => ({ dir, depth: 0 }))
    let seen = 0
    while (queue.length > 0) {
      const { dir, depth } = queue.shift()!
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (++seen > MAX_ENTRIES) return true
        if (entry.isDirectory()) {
          if (depth < MAX_DEPTH && !SKIP_DIRS.has(entry.name)) queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
        } else if (SECRET_FILE.test(entry.name) && !SAMPLE_FILE.test(entry.name)) {
          return true
        }
      }
    }
    return false
  } catch {
    return true
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findUnavailableAgents(config: UserConfig, envPath: string = process.env.PATH ?? ''): AgentId[] {
  // GUI から起動すると PATH が短いことがあるので、よくある場所も見る。
  const dirs = [...envPath.split(delimiter), join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  return (Object.entries(CLI_NAMES) as Array<[AgentId, string]>)
    .filter(([agent, name]) => {
      const explicit = config.cliPaths?.[agent]
      if (explicit) return !isExecutable(explicit)
      return !dirs.some((d) => d && isExecutable(join(d, name)))
    })
    .map(([agent]) => agent)
}

export interface LoadedRouterConfig {
  router: RouterConfig & { catalog: ModelSpec[] }
  error: string | null
}

export function loadRouterConfig(
  opts: { path?: string; extraSecretPatterns?: readonly string[]; hasOpenRouterKey?: boolean } = {},
): LoadedRouterConfig {
  const { config, error } = loadUserConfig(opts.path)
  const unavailableAgents = findUnavailableAgents(config)
  if (!opts.hasOpenRouterKey) unavailableAgents.push('openrouter')
  return {
    error,
    router: {
      forceSecrets: error !== null,
      catalog: mergeCatalog(config),
      roleChains: config.roleChains,
      secretPatterns: [...(config.secretRepoPatterns ?? []), ...(opts.extraSecretPatterns ?? [])],
      pathAliases,
      scanSecretFiles,
      disabledModelIds: config.disabledModelIds,
      unavailableAgents,
    },
  }
}
