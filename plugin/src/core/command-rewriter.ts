import type { EffortLevel } from './types.ts'

export interface RewriteOptions {
  agent: string
  command: string
  model?: string
  effort?: EffortLevel
}

export interface RewriteResult {
  changed: boolean
  command: string
  note?: string
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

interface ShellWord {
  start: number
  end: number
  value: string
}

/** Split into shell words. Returns null for anything we cannot safely edit (unterminated quote, operators, expansion). */
function shellWords(command: string): ShellWord[] | null {
  const words: ShellWord[] = []
  const re = /\s*((?:'[^']*'|"(?:\\[\s\S]|[^"\\$`])*"|\\[^\n]|[^\s'"\\;&|<>()$`])+)/y
  let pos = 0
  while (command.slice(pos).trim() !== '') {
    re.lastIndex = pos
    const m = re.exec(command)
    if (!m) return null
    const raw = m[1]!
    pos = re.lastIndex
    const value = raw.replace(
      /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\(.)/g,
      (_, single, double, escaped) => single ?? double ?? escaped,
    )
    words.push({ start: pos - raw.length, end: pos, value })
  }
  return words
}

/**
 * Remove an existing flag + its single value (e.g. `--model 'foo'` or `--model=foo`)
 * ONLY before a `--` separator so prompt text after `--` is never touched.
 */
function stripFlagBeforeSeparator(command: string, flag: string): string {
  const words = shellWords(command) ?? []
  const cuts: Array<[number, number]> = []
  for (let i = 1; i < words.length && words[i]!.value !== '--'; i++) {
    const word = words[i]!
    const separate = word.value === flag && i + 1 < words.length
    if (!separate && !word.value.startsWith(`${flag}=`)) continue
    cuts.push([words[i - 1]!.end, words[separate ? ++i : i]!.end])
  }
  return cuts.reduceRight((cmd, [from, to]) => cmd.slice(0, from) + cmd.slice(to), command)
}

/**
 * Insert CLI flags immediately after the executable token so they always appear
 * before any `--` prompt separator.
 *
 * Verified live against Orca v1.4.316 `agent.launch.before` (2026-12-21):
 * - claude:      claude '--dangerously-skip-permissions' '--' '<prompt>'
 * - antigravity: agy '--dangerously-skip-permissions' '--model' 'gemini-helium' '--effort' 'low'
 * - copilot:     copilot '--yolo' '--model' 'auto'
 * - opencode:    opencode / opencode '--standalone' (interactive opencode has NO top-level --model flag)
 */
export function rewriteLaunchCommand(opts: RewriteOptions): RewriteResult {
  const { agent, model, effort } = opts
  if (!model && !effort) {
    return { changed: false, command: opts.command }
  }
  if (!shellWords(opts.command)) {
    return { changed: false, command: opts.command, note: 'command is too complex to rewrite safely' }
  }

  // Interactive `opencode` does not take `--model` on the top-level CLI (`opencode run -m` does).
  if (agent === 'opencode') {
    const isRunSubcommand = /^opencode\s+run\b/.test(opts.command)
    if (!isRunSubcommand) {
      return {
        changed: false,
        command: opts.command,
        note: 'interactive opencode does not accept top-level --model; skipped rewrite',
      }
    }
    let cmd = opts.command
    if (model) {
      cmd = stripFlagBeforeSeparator(cmd, '--model')
      cmd = stripFlagBeforeSeparator(cmd, '-m')
      cmd = cmd.replace(/^opencode\s+run\b/, `opencode run '--model' ${shellQuote(model)}`)
    }
    return { changed: cmd !== opts.command, command: cmd }
  }

  let exePattern: RegExp
  let effortFlag: string

  if (agent === 'claude') {
    exePattern = /^claude\b/
    effortFlag = '--effort'
  } else if (agent === 'antigravity') {
    exePattern = /^agy\b/
    effortFlag = '--effort'
  } else if (agent === 'copilot') {
    exePattern = /^copilot\b/
    effortFlag = '--reasoning-effort'
  } else {
    return { changed: false, command: opts.command, note: `unsupported agent '${agent}' for command rewrite` }
  }

  if (!exePattern.test(opts.command)) {
    return { changed: false, command: opts.command, note: `command does not start with expected executable for '${agent}'` }
  }

  let cmd = opts.command
  const inject: string[] = []

  if (model) {
    cmd = stripFlagBeforeSeparator(cmd, '--model')
    inject.push(`'--model' ${shellQuote(model)}`)
  }
  if (effort) {
    cmd = stripFlagBeforeSeparator(cmd, effortFlag)
    inject.push(`'${effortFlag}' ${shellQuote(effort)}`)
  }

  if (inject.length === 0) {
    return { changed: false, command: opts.command }
  }

  const next = cmd.replace(exePattern, (m) => `${m} ${inject.join(' ')}`)
  return { changed: next !== opts.command, command: next }
}
