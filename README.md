# model-router

タスクの役割(`summarize` / `ask` / `survey` / `edit` / `design` / `gh`)から、委任先の agent・モデル・effort を返す Orca プラグインと MCP サーバーです。

## 必要なもの

- Node.js 22.18 以上(`.ts` を直接読み込むため)
- 次の CLI のうち、使うもの: `claude`、`agy`、`opencode`、`copilot`。入っていないものは自動で候補から外れます
- OpenRouter は任意です。API キーは Orca の secrets に置きます(MCP 経由では使いません)

Orca プラグインとして使うと、残量の表示やパネルが使えます。MCP サーバーだけなら、Orca がなくても Claude Code などから使えます。

モデルの一覧と候補の順番は、2026-12 時点の作者の環境で決めた初期値です。契約やプランに合わせて `config.json` で変えてください。

## インストール

```sh
git clone https://github.com/fatcorn753/model-router.git
cd model-router
```

## セットアップ

AI エージェントに任せる場合は、このリポジトリを開いて「`AGENTS.md` を読んでセットアップして」と頼みます。手動の場合は次を実行します。

```sh
node plugin/scripts/setup.mjs
```

`~/.config/model-router/` に MCP の起動用ファイルと `config.json` を作ります。clone を移動したら、もう一度実行してください。そのあと Orca にプラグインを読み込み直します。Orca を使わない場合は、次で MCP サーバーを登録します。

```sh
claude mcp add -s user model-router -- sh -c 'exec node "$HOME/.config/model-router/mcp-launcher.mjs"'
```

## 設定(`~/.config/model-router/config.json`)

| キー | 内容 |
| --- | --- |
| `secretRepoPatterns` | 秘匿扱いにするパスの部分文字列 |
| `secretsAllowedAgents` | 秘匿リポジトリを渡してよい agent。例: `["copilot"]`(学習利用を無効にしている場合) |
| `disabledModelIds` | 使わないモデル ID |
| `models` | モデルの追加・上書き(`id`、`agent`、`model`、`billing` が必須) |
| `roleChains` | 役割ごとの候補順 |
| `cliPaths` | PATH で見つからない CLI の場所。例: `{"antigravity": "/path/to/agy"}` |

## 委任ルール

MCP をつないだだけでは、AI は委任しません。`templates/delegation-rules.md` を、使っている AI の指示ファイルに追記してください。

## 秘匿リポジトリの扱い

次のどれかに当たると、無料モデルには渡しません。

- 呼び出し元が `hasSecrets: true` を指定した
- パスが `secretRepoPatterns` に一致する
- `.env`、`credentials.json`、`*.pem`、`*.key` などがある(深さ 3 まで。worktree は本体も調べる)
- 調べられない(パスが存在しない、ファイルが多すぎる)、または `config.json` が壊れている
- `workspacePath` が無く、`hasSecrets: false` の指定も無い

この判定は補助です。ファイル名で分からない秘匿情報(ソースに直接書いたキーなど)は検出できません。該当するときは `hasSecrets: true` を指定してください。

## テスト

```sh
npm test
```

## ライセンス

MIT
