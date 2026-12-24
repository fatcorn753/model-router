## 他の AI への委任(model-router)

- 次の作業は、自分で始める前に委任を検討する。任せなかったときは理由を一言添える。
  - `survey`: まだ読んでいないファイルを 3 つ以上読む下調べ
  - `summarize`: 長いログや資料の要約・抽出
  - `ask`: ライブラリの使い方やエラーの意味の調べもの
  - `gh`: issue・PR・CI の一覧や要約
  - `edit`: 1〜2 ファイルの機械的な編集
- 手順
  1. MCP の `route_task(role, workspacePath)` を呼ぶ。秘匿情報を扱うときは `hasSecrets: true` を付ける。
  2. 返った `agent`・`model`・`effort` で実行する。`effort` が無いときは指定を省く。
     - `claude`: `claude -p "<依頼>" --model <model> --effort <effort>`
     - `antigravity`: `agy -p "<依頼>" --model <model> --effort <effort>`
     - `opencode`: `opencode run -m <model> "<依頼>"`
     - `copilot`: `copilot -p "<依頼>" --model <model>`
  3. `report_outcome` で結果を報告する。レート制限のときは `rate_limited` にする。
  4. 失敗したら、その ID を `excludeModelIds` に入れて `route_task` を呼び直す。
- 権限を全て許可するフラグは、利用者の指示なしに付けない。
- 委任しない: 設計判断、最終的な検証、公開物の文面。
- 委任の結果は、重要な点をコードやテストで確かめてから使う。
- 自分が委任された側のときは、さらに委任しない。
