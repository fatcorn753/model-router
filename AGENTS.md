# AI エージェント向けのセットアップ手順

利用者に「セットアップして」と頼まれたら、次の順で進めます。

利用者に聞くのは **3 つだけ** です(手順 4 と 5)。調べれば分かることは聞かずに調べます。

## 1. 前提を確認する

- `node -v` が 22.18 以上であること。満たさない場合は、更新が必要と伝えて止めます。勝手にインストールしません。
- `claude`、`agy`、`opencode`、`copilot` のうち、入っているものを `command -v` で調べます。足りない CLI は自動で候補から外れるので、インストールは不要です。

## 2. setup を実行する

```sh
node plugin/scripts/setup.mjs
```

`~/.config/model-router/` に起動用ファイルを作ります。`config.json` は無いときだけ作ります。

## 3. 使える AI を調べる(質問しない)

```sh
for c in claude agy opencode copilot codex gemini ollama; do printf '%s: ' "$c"; command -v "$c" || echo なし; done
```

- **model-router が振り分けられる**: `claude`、`agy`、`opencode`、`copilot`、OpenRouter(Orca のパネルからのみ。MCP の `route_task` は返しません)
- **見つかっても振り分けられない**: `codex`、`gemini`、`ollama` など。対応にはコードの変更が必要だと伝えるだけにし、勝手に実装しません。

## 4. 調べた結果を伝えて、質問 1 と 2 をまとめて聞く

推測で決めずに、必ず利用者の回答を待ちます。

### 質問 1: 秘匿情報があるフォルダと、それを渡してよい AI

- フォルダやリポジトリは `secretRepoPatterns`(パスの部分文字列)に入れます。
- 渡してよい agent は `secretsAllowedAgents` に入れます。そのサービスで入力内容の学習利用を無効にしているかを、利用者自身に確認してもらいます。回答が無い、または分からない場合は追加しません。
- `claude` と `agy` は既定で秘匿情報を受け取る設定です。それを伝え、外したいモデルがあれば `disabledModelIds` に入れます。

### 質問 2: 無料枠を使うか

無料枠を知らない利用者もいるので、次を紹介してから聞きます。条件は変わるので、**説明する前に公式ページを読み直します**。読めない場合は、数値を言わずに URL だけ渡します。

| サービス | 内容(2026-12-24 時点) | 公式ページ |
| --- | --- | --- |
| OpenCode Zen | 期間限定の無料モデルがある。モデルごとに、入力の保存や学習利用の扱いが違う | https://opencode.ai/docs/zen/ |
| OpenRouter `:free` | 購入クレジットが 10 未満なら 1 日 50 回、10 以上なら 1 日 1000 回。どちらも 1 分 20 回まで | https://openrouter.ai/docs/api-reference/limits |

必ず次を伝えます。

- 無料モデルには、入力を保存・記録したり、改善に使ったりするものがあります。個人情報や秘密の情報は渡さないでください。
- 登録、クレジット購入、CLI のインストールは利用者自身が行います。AI は代行しません。

使わない場合は、`billing` が `free` のモデルの `id` をすべて `disabledModelIds` に入れます。

## 5. 変更案をまとめて見せて、質問 3 を聞く

### 質問 3: この内容を実行してよいか

次を一度に見せて、了承を得ます。除きたい項目があれば、その項目だけ外します。

- 試し呼びをする CLI(**利用枠を少し消費します**)。失敗したモデルは無効にすること
- `~/.config/model-router/config.json` に書く内容
- `templates/delegation-rules.md` を追記するファイル(Claude Code なら `~/.claude/CLAUDE.md`)と、その内容
- Orca の外の Claude Code で使う場合は、`claude mcp add` の実行

## 6. 了承された内容を実行する

### 試し呼び

入っている CLI が実際に使えるか(ログイン、契約プラン、モデル名)を確かめます。リポジトリの中身が送られないように、空のディレクトリで実行します。

```sh
cd "$(mktemp -d)"
claude -p "Reply with OK only" --model haiku --tools "" --no-session-persistence </dev/null
agy -p "Reply with OK only" --model gemini-helium --effort low </dev/null
opencode run -m opencode/deepseek-v4.1-flash-free "Reply with OK only" </dev/null
copilot -p "Reply with OK only" --model auto </dev/null
```

調べるモデルの一覧は、clone のディレクトリで次を実行して出します。`model` と `effort` を上のコマンドに当てはめ、agent と model の組ごとに 1 回だけ試します。

```sh
node -e "import('./plugin/src/core/models.ts').then(m=>console.table(m.DEFAULT_MODELS.map(x=>({id:x.id,agent:x.agent,model:x.model,effort:x.effort}))))"
```

- 失敗した場合はエラーを読みます。ログインが必要なら利用者に頼みます。モデルが使えない場合は、その `id` を `disabledModelIds` に入れます。
- レート制限や通信エラーは一時的なので、無効にしません。

### 新しいモデルを足す(任意)

`opencode models` などで、一覧にないモデルが見つかった場合に使います。`models` に足すだけでは選ばれません。`roleChains` にも `id` を入れます。`roleChains` は役割ごとの**置き換え**なので、次で出る既定の順番をもとに書きます。

```sh
node -e "import('./plugin/src/core/models.ts').then(m=>console.log(m.DEFAULT_ROLE_CHAINS))"
```

OpenRouter の無料モデルを `opencode` 経由で使う場合は、利用者が `opencode` に OpenRouter を登録したうえで、次の形にします。モデル名は `:free` で終わるものだけです。

```json
{ "id": "oc-or-example-free", "agent": "opencode", "model": "openrouter/<vendor>/<model>:free", "billing": "free" }
```

### 設定を書く

- 既存の値は消さず、回答と試し呼びの結果を反映します。
- 使えるキーは `README.md` の「設定」を参照してください。
- 書いたあとに JSON として読めることを確認します。壊れていると、全ての workspace が秘匿扱いになります。

```sh
node -e "JSON.parse(require('fs').readFileSync(require('os').homedir()+'/.config/model-router/config.json','utf8'))"
```

### 委任ルールを追記する

MCP をつないだだけでは、AI はいつ委任するかを知りません。`templates/delegation-rules.md` を、質問 3 で示したファイルに追記します。

- 使わない CLI の行は削ります。
- 同じ内容がすでにある場合や、別の委任ルールと矛盾する場合は、追記せずに利用者に相談します。

### 動作を確認する

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"route_task","arguments":{"role":"ask","hasSecrets":false}}}' \
  | sh -c 'exec node "$HOME/.config/model-router/mcp-launcher.mjs"'
```

応答に `"ok": true` があり、`configError` が無ければ成功です。Orca を使う場合は、プラグインを読み込み直すよう利用者に伝えます。Orca の外の Claude Code で使う場合は、質問 3 で了承されていれば次を実行します。

```sh
claude mcp add -s user model-router -- sh -c 'exec node "$HOME/.config/model-router/mcp-launcher.mjs"'
```

最後に、実行した内容と失敗したモデルを報告します。

## してはいけないこと

- API キーや認証情報を聞き出す、ファイルに書く。OpenRouter のキーは利用者が Orca の secrets に登録します。
- 利用者の確認なしに `secretsAllowedAgents` を追加する。
- セットアップ中にリポジトリのコードを変更する。
