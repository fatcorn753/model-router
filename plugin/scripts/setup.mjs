#!/usr/bin/env node
/**
 * model-router の初期設定。Orca の mcpServers は相対パスを使えないため、
 * この clone の場所を指す起動用ファイルを ~/.config/model-router に作る。
 * config.json は無いときだけ雛形を書く。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dir = join(homedir(), '.config', 'model-router')
const launcher = join(dir, 'mcp-launcher.mjs')
const config = join(dir, 'config.json')
const server = fileURLToPath(new URL('../src/mcp-server.mjs', import.meta.url))

mkdirSync(dir, { recursive: true })
writeFileSync(launcher, `import ${JSON.stringify(pathToFileURL(server).href)}\n`)
console.log(`wrote ${launcher}`)

if (!existsSync(config)) {
  writeFileSync(config, `${JSON.stringify({ secretRepoPatterns: [], secretsAllowedAgents: [] }, null, 2)}\n`)
  console.log(`wrote ${config}`)
} else {
  console.log(`kept ${config}`)
}
