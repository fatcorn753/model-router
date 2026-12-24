#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for Model Router.
 * Exposes `route_task`, `get_quota`, and `report_outcome` so Orca chat/coordinator
 * agents can query Model Router's pacing/routing policy and log delegation outcomes.
 */

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as readline from 'node:readline'
import { loadRouterConfig } from './config.ts'
import { parseAgyUsageJson, routeTask, setCooldown } from './core/index.ts'

const SHARED_STATE_DIR = join(homedir(), '.cache', 'model-router')
const SHARED_STATE_FILE = join(SHARED_STATE_DIR, 'state.json')
const SHARED_RUNS_FILE = join(SHARED_STATE_DIR, 'runs.jsonl')

function ensureCacheDir() {
  mkdirSync(SHARED_STATE_DIR, { recursive: true })
}

function loadState() {
  if (existsSync(SHARED_STATE_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(SHARED_STATE_FILE, 'utf-8'))
      if (parsed && parsed.quota) {
        return parsed
      }
    } catch {
      // fall through to live fetch
    }
  }
  const quota = { buckets: {}, cooldowns: {} }
  try {
    const out = execFileSync('agy', ['usage', '--json'], {
      encoding: 'utf-8',
      timeout: 15_000,
      // 未ログインのエラー文は利用者に見せない
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    quota.buckets = parseAgyUsageJson(out)
  } catch {
    // ignore if agy unavailable
  }
  return { quota, mode: 'standard', metered: { enabled: false, scope: 'off' }, extraSecretPatterns: [] }
}

function saveState(state) {
  try {
    ensureCacheDir()
    writeFileSync(SHARED_STATE_FILE, JSON.stringify({ ...state, updatedAtMs: Date.now() }, null, 2), 'utf-8')
  } catch {
    // ignore write failures
  }
}

function appendRunLog(entry) {
  try {
    ensureCacheDir()
    appendFileSync(SHARED_RUNS_FILE, `${JSON.stringify(entry)}\n`, 'utf-8')
  } catch {
    // ignore log failures
  }
}

const TOOLS = [
  {
    name: 'route_task',
    description:
      'Choose the best agent, model, and effort for a task role (summarize, ask, survey, edit, design, gh) using Model Router role-based routing, weekly time-pacing, free-pool rotation, and secret-repo safety.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ['summarize', 'ask', 'survey', 'edit', 'design', 'gh'] },
        workspacePath: { type: 'string', description: 'Absolute path of the target repository/workspace' },
        hasSecrets: { type: 'boolean', description: 'Set true if the task involves credentials or secret files' },
        mode: { type: 'string', enum: ['eco', 'standard', 'boost'] },
        excludeModelIds: { type: 'array', items: { type: 'string' }, description: 'Previously failed model IDs to skip' },
      },
      required: ['role'],
    },
  },
  {
    name: 'get_quota',
    description: 'Return current Model Router quota snapshot, pacing mode, and active cooldowns.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'report_outcome',
    description:
      'Report the outcome of a delegated task (success, failed, rate_limited, escalated). When rate_limited, Model Router puts the model into cooldown automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ['summarize', 'ask', 'survey', 'edit', 'design', 'gh'] },
        modelId: { type: 'string', description: 'ModelSpec.id returned by route_task (e.g. oc-deepseek-free)' },
        outcome: { type: 'string', enum: ['success', 'failed', 'rate_limited', 'escalated'] },
        durationMs: { type: 'number', description: 'Elapsed milliseconds (optional)' },
        cooldownSec: { type: 'number', description: 'Cooldown seconds on rate_limited (default 600)' },
        note: { type: 'string', description: 'Short summary or error note (optional)' },
      },
      required: ['role', 'modelId', 'outcome'],
    },
  },
]

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }

  const { id, method, params } = msg
  if (method === 'notifications/initialized') return

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'model-router', version: '0.1.1' },
    })
    return
  }

  if (method === 'tools/list') {
    reply(id, { tools: TOOLS })
    return
  }

  if (method === 'tools/call') {
    const toolName = params?.name
    const args = params?.arguments ?? {}
    const state = loadState()

    if (toolName === 'get_quota') {
      reply(id, {
        content: [{ type: 'text', text: JSON.stringify(state, null, 2) }],
      })
      return
    }

    if (toolName === 'route_task') {
      // MCP の呼び出し元は OpenRouter の直接 HTTP を使えないので、常に候補から外す
      const { router, error: configError } = loadRouterConfig({ extraSecretPatterns: state.extraSecretPatterns })
      const decision = routeTask(
        {
          role: args.role,
          workspacePath: args.workspacePath,
          hasSecrets: args.hasSecrets,
          mode: args.mode ?? state.mode,
          excludeModelIds: args.excludeModelIds,
          meteredOverride: state.metered,
        },
        state.quota,
        router,
      )
      if (decision.ok && decision.selected) {
        appendRunLog({
          id: `mcp_${Date.now().toString(36)}`,
          atMs: Date.now(),
          role: args.role,
          modelId: decision.selected.id,
          agent: decision.selected.agent,
          model: decision.selected.model,
          effort: decision.selected.effort,
          billing: decision.selected.billing,
          outcome: 'launched',
          note: `MCP route_task (${decision.pacingBand})`,
        })
      }
      reply(id, {
        content: [{ type: 'text', text: JSON.stringify(configError ? { ...decision, configError } : decision, null, 2) }],
      })
      return
    }

    if (toolName === 'report_outcome') {
      const now = Date.now()
      const spec = loadRouterConfig().router.catalog.find((m) => m.id === args.modelId)
      if (!spec) {
        replyError(id, -32602, `Unknown modelId: ${String(args.modelId)}`)
        return
      }
      if (args.outcome === 'rate_limited') {
        const cdMs = (typeof args.cooldownSec === 'number' && args.cooldownSec > 0 ? args.cooldownSec : 600) * 1000
        state.quota = setCooldown(state.quota, args.modelId, cdMs, now)
        saveState(state)
      }
      appendRunLog({
        id: `out_${now.toString(36)}`,
        atMs: now,
        role: args.role,
        modelId: args.modelId,
        agent: spec.agent,
        model: spec.model,
        effort: spec.effort,
        billing: spec.billing,
        outcome: args.outcome,
        durationMs: typeof args.durationMs === 'number' ? args.durationMs : undefined,
        note: args.note ? String(args.note).slice(0, 160) : `MCP ${args.outcome}`,
      })
      reply(id, {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, cooldownApplied: args.outcome === 'rate_limited' }) }],
      })
      return
    }

    replyError(id, -32601, `Unknown tool: ${String(toolName)}`)
    return
  }

  if (id !== undefined) {
    replyError(id, -32601, `Method not found: ${String(method)}`)
  }
})
