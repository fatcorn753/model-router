import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { rewriteLaunchCommand } from '../command-rewriter.ts'

describe('command-rewriter', () => {
  it('injects --model and --effort into claude before -- prompt separator', () => {
    const r = rewriteLaunchCommand({
      agent: 'claude',
      command: "claude '--dangerously-skip-permissions' '--' 'mention --model foo in prompt'",
      model: 'opus',
      effort: 'medium',
    })
    assert.equal(r.changed, true)
    assert.equal(
      r.command,
      "claude '--model' 'opus' '--effort' 'medium' '--dangerously-skip-permissions' '--' 'mention --model foo in prompt'",
    )
  })

  it('replaces existing --model and --effort in antigravity (agy)', () => {
    const r = rewriteLaunchCommand({
      agent: 'antigravity',
      command: "agy '--dangerously-skip-permissions' '--model' 'gemini-4-neon' '--effort' 'high'",
      model: 'gemini-helium',
      effort: 'low',
    })
    assert.equal(r.changed, true)
    assert.equal(r.command, "agy '--model' 'gemini-helium' '--effort' 'low' '--dangerously-skip-permissions'")
  })

  it('uses --reasoning-effort for copilot', () => {
    const r = rewriteLaunchCommand({
      agent: 'copilot',
      command: "copilot '--yolo' '--model' 'auto'",
      model: 'gpt-5',
      effort: 'medium',
    })
    assert.equal(r.changed, true)
    assert.equal(r.command, "copilot '--model' 'gpt-5' '--reasoning-effort' 'medium' '--yolo'")
  })

  it('does not inject top-level --model into interactive opencode, but rewrites opencode run', () => {
    const interactive = rewriteLaunchCommand({
      agent: 'opencode',
      command: "opencode '--standalone'",
      model: 'opencode/deepseek-v4.1-flash-free',
    })
    assert.equal(interactive.changed, false)

    const nonInteractive = rewriteLaunchCommand({
      agent: 'opencode',
      command: "opencode run '--archived' 'fix bug'",
      model: 'opencode/deepseek-v4.1-flash-free',
    })
    assert.equal(nonInteractive.changed, true)
    assert.equal(
      nonInteractive.command,
      "opencode run '--model' 'opencode/deepseek-v4.1-flash-free' '--archived' 'fix bug'",
    )
  })
})

describe('command-rewriter quoting', () => {
  it('removes a quoted value containing a single quote as one word', () => {
    const r = rewriteLaunchCommand({ agent: 'claude', command: `claude '--model' 'a'\\''; touch x; '\\''b' '--yolo'`, model: 'opus' })
    assert.equal(r.command, "claude '--model' 'opus' '--yolo'")
  })

  it('leaves commands with shell operators or unterminated quotes untouched', () => {
    for (const command of ['claude --model x; rm y', "claude --model 'x", 'claude --model $(id)']) {
      assert.equal(rewriteLaunchCommand({ agent: 'claude', command, model: 'opus' }).changed, false)
    }
  })
})
