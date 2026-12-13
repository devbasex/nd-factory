# スキーマの正本と DPoP の部品の詳細設計（#399）

入口は [design-detail.md](design-detail.md)、設計は [design.md](design.md) にある。決定 1〜14 は設計書のもの、決定 200〜221 は [remote.md](../../docs/design/remote.md) のものである。

この文書は、サーバー・nd ランタイム・フロントエンドが同じ形を読む部品を持つ。`packages/contracts` のスキーマの正本（操作の表の行・エンドポイント `machine` の要求と応答とメタデータ・`db-local` の行のキー・セッションの状態の形 `LocalSessionStatus`・版と量の上限の応答・サブエージェントの会話の印）と、`packages/core` の DPoP の部品（nd ランタイムの署名とサーバーの照合の両方が使う）である。

## スキーマの正本

満たす決定: 決定 1・3・5・6・8・10・11・12・13・14・20・21・23・24・26・27・28・30、受け入れ条件 1〜9

分け方の理由: エンドポイント `machine` の 2 ルートは操作の表に行として置き、ルートの生成物（`routes.json`）とスタックの経路はそこから作る（今の `machine-endpoint.ts` と同じ）。2 行（行の作り手 `self`）は操作の表の入力と結果の形を決めないでおき、要求と応答とメタデータと WebSocket の通知の形は同じファイルの zod の値として別に持つ。nd ランタイムのリクエストは `dispatch` を通らず、操作の表の「要素の配列」の決まり（I12）に当てはまらないためである。`LOCAL_READ_OPERATIONS` を `local.ts` に置くのは、`core` の認可（範囲が空の委任の判定）とモジュールの両方が同じ並びを読むためである。セッションの状態の形 `LocalSessionStatus` は、NDF の statusline が書くファイル・nd ランタイム・サーバー・フロントエンドの 4 者が読むので、エンドポイント `machine` の形と分けて `local-session-status.ts` の 1 か所に置く（設計書の決定 21）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `machineKey` | `packages/contracts/src/rows/local.ts` | 新設 | `(row: MachineRow) => RowKey` | `USER#<持ち主>` / `MACHINE#<マシン>` を返す |
| `connectionKey` | 同上 | 新設 | `(row: ConnectionRow) => RowKey` | `USER#<持ち主>` / `CONNECTION#<マシン>` を返す |
| `localSessionKey` | 同上 | 新設 | `(row: LocalSessionRow) => RowKey` | `MACHINE#<マシン>` / `SESSION#<コンテナの ID>#<ラッパーの ID>` を返す。サブエージェントの会話（`agent_id` がある行）は `SESSION#<コンテナの ID>#<ラッパーの ID>#SUB#<エージェントの ID>` を返す（本体の行と本体のチャンクの行の後ろに並ぶ。決定 20） |
| `chunkKey` | 同上 | 新設 | `(row: ChunkRow) => RowKey` | `MACHINE#<マシン>` / `<その手元の会話の行のソートキー>#CHUNK#<連番を 16 桁で 0 詰め>` を返す（本体は `SESSION#<コンテナの ID>#<ラッパーの ID>#CHUNK#…`、サブエージェントの会話は `SESSION#<コンテナの ID>#<ラッパーの ID>#SUB#<エージェントの ID>#CHUNK#…`） |
| `tailKey` | 同上 | 新設 | `(row: TailRow) => RowKey` | `MACHINE#<マシン>` / `TAIL#<コンテナの ID>#<ラッパーの ID>#<会話ログの ID>` を返す（末尾の行。手元の会話の行と TTL を分けるため別の行にする） |
| `purgeMarkKey` | 同上 | 新設 | `(row: PurgeMarkRow) => RowKey` | `MACHINE#<マシン>` / `PURGE` を返す |
| `readMarkKey` | 同上 | 新設 | `(row: ReadMarkRow) => RowKey` | `USER#<利用者>` / `LOCAL_READ` を返す（最終閲覧時刻。設計書の決定 11） |
| `parseLocalSessionStatus` | `packages/contracts/src/local-session-status.ts` | 新設 | `(value: unknown) => LocalSessionStatus \| null` | 受けた値を `LocalSessionStatus` に読む。`schema` が 1 でないか物でなければ `null`。知らない項目は落とし、形に外れた項目はその項目だけを落とす（ほかの項目は残す）。値を書き換えない（丸め・切り詰めをしない） |

操作の表に足す・直す行は次のとおりにする。「行の作り手」の列の関数（`read`・`human`・`self`）と、その引数の意味は `marks.ts` のとおりである。

| 操作 | 行の作り手 | 結果の形 |
| --- | --- | --- |
| `machine_downloads.list` | `read(…, ["F18"])` | `okList`（`url`・`sha256`・`api_endpoint`）。値が無ければ空の一覧 |
| `machines.create`（直す） | `human(…, ["F18"], "machines.list", IDEMPOTENT)` | `okItem`（`machine_id`・`token`・`register_command`）。入力は `fingerprint`・`name`。チームの ID を受けない。登録を解除していないマシン（登録待ちを含む）が利用者ごとの上限（`LOCAL_LIMIT_DEFAULTS` のマシンの台数）に達していれば 409 `machine_limit_reached`（時間で解けないので 429 にしない。決定 28）。`token` は `onceOnly` にして、冪等のキーの 2 回目は `null` を返す（委任の発行と同じ） |
| `machines.list`（直す） | `read(…, ["F18"])` | 人のログインと委任から呼べる（`human_only` にしない）。入力からチームの ID を外す。行は `machine_id`・`name`・`state`・`last_heartbeat_at`・`key_storage`（`secure_enclave`・`tpm`・`file`）・`collector_state`（`running`・`not_running`・`docker_unavailable`・`not_used`。最後のハートビートの値）・`suspended_reason`・`runtime_version`・`clock_skew_seconds`・`paused`（最後のハートビートの値。設計書の決定 26）・`runtime_outdated`（最後のハートビートの `runtime_version` が最小の版より古いか）と `min_runtime_version`（最小の版。決定 30）・`quota_state`（`storage_full`・`requests_limited`・`none`）と `stored_bytes_30d`（30 日の保存した量）と `max_stored_bytes`（上限。決定 28）・`places`（集めているコンテナの一覧。`container_id`・`container_name`・`state`（`running`・`stopped`・`removed`）・`last_seen_at`・`removed_at`。決定 24）。導き方は [サーバーの詳細設計](design-detail-server.md#手元のマシンのモジュール) の `machineView`。`max_lanes` は #7 がチームへ結ぶときに足す |
| `machines.delete`（直す） | `human(…, ["F18"], "machines.list", IDEMPOTENT)` | 入力からチームの ID を外す。入力は `machine_id`・`removal_kind`・`reason` |
| `local_sessions.list` | `read(…, ["F27"])` | `okList`（`machine_id`・`container_id`・`place`・`place_state`・`session_id`・`agent_id`・`parent_file_id`・`tool_use_id`・`name`・`role`・`started_at`・`last_chunk_at`・`status`・`status_received_at`）。`container_id` はホストなら `host`。`place` は置き場の表示（`{ kind: "host"; name: null }` か `{ kind: "container"; name: string \| null }`。`name` は `container.json` の名前で、無ければ `null`）。`place_state` は置き場の状態（`online`・`offline`・`running`・`stopped`・`removed`・`unknown`。導き方はサーバーの詳細設計）。`agent_id` はサブエージェントの会話なら Claude Code のエージェントの ID、本体なら `null`。`parent_file_id` はサブエージェントの会話の親（本体）の会話ログの ID、`tool_use_id` は親の会話の中の呼び出し（`Agent` の `tool_use`）の ID で、どちらも本体なら `null`（決定 20）。`status` は最後に受けた `LocalSessionStatus`（無ければ `null`。サブエージェントの会話は常に `null`）。入力は `machine_id`（任意。1 台に絞る）と、`container_id` と `session_id`（任意。両方を渡すと、その手元の会話の本体とサブエージェントの会話だけを返す。渡さなければ本体だけを返す。R2 は渡さず、R17 は渡す） |
| `local_messages.list` | `read(…, ["F27"])` | `okList`（`seq`・`file_id`・`offset`・`length`・`read_at`・`gap`・`gap_reason`・`body`）。`body` は本文のバイト列の base64 で、欠落範囲のマーカーでは `null`。`gap_reason` は欠落範囲のマーカーの理由（`missing`・`paused`）で、本文のあるチャンクでは `null`。入力は `machine_id`・`container_id`・`session_id`・`agent_id`（任意。サブエージェントの会話を読むとき）・`direction`（`newer` が既定、`older`）・`pageItem`（`cursor` は連番）。`newer` はカーソルの次から新しい方へ読む（カーソルが無ければ最も古い端から）。`older` はカーソルの前から古い方へ読む（カーソルが無ければ最も新しい端から）。どちらも 50 チャンクか本文の合計 4 MB の早い方で切り、古い順に並べて返す。`next_cursor` は、続きがあるときだけ、`newer` なら返した最も新しい連番、`older` なら返した最も古い連番を入れる。`limit` の上限は 50 |
| `machine.heartbeats.create`（形を埋める） | 今のまま | 形は `heartbeatRequest`・`heartbeatResponse` |
| `machine.local_messages.create` | `self("machine", …, "write")` | 形は `chunkRequest`・`chunkResponse` |

表の `F18`・`F27` は remote.md の機能の番号である（F18: 手元のマシンを登録し、登録解除する。F27: 手元の会話をマシンごとに読む）。`machines.*` の 3 つは、どれも呼んだ人（`machines.list` を委任から呼んだときは委任した人）のマシンだけを対象にし（対象の種類は `{ kind: "none" }`）、ほかの人のマシンは 404 `not_found` にする。チームの持ち主だけに許す指定（`OWNER_ONLY`）は外す。

`machine.local_messages.create` の応答のチャンクごとの結果として、`offset_gap`（`expected_offset` を添える）と `log_changed`（`expected_offset` を添える）を足す。この 2 つは要求の全体を 409 にせず、200 の応答の中のそのチャンクの結果として返す。404 `not_found` と 403 `human_only` は、ほかの操作と共通の理由のコードを使う。エンドポイント `machine` のすべての要求（WebSocket の `$connect` を含む）は、ヘッダ `ND-Runtime-Version`（`RUNTIME_VERSION_HEADER`）に nd ランタイムの版を載せる。API は、token と proof を照合する前に版を確認し、最小の版（`ND_RUNTIME_MIN_VERSION`）より古いか、ヘッダが無いか読めなければ、426 と `machineProblem`（理由 `runtime_outdated` と `min_version`）とヘッダ `ND-Runtime-Min-Version` を返し、何も書かない（決定 30）。照合の後に量の上限を確認し、超えていれば 429 と `machineProblem`（理由 `request_limit` か `storage_limit`）とヘッダ `Retry-After`（秒の整数）を返し、何も書かない（`jti` も記さない。決定 28）。どちらもマシンの状態を変えず、マシンを止めない。版の比べ方（`checkRuntimeVersion`）と上限の判定は[サーバーの詳細設計](design-detail-server.md#手元のマシンのモジュール)にある。426 と 429 の要求も、nd ランタイムが 600 秒に送る本数の数に入る（nd ランタイムは送る前に送る時刻を書くため）。

`machines.create` の 409 `machine_key_retired` は machine.md のとおり #7 が全マシンの止めたキーの行と共に足す（この課題は止めたキーの行を作らない。[サーバーの詳細設計の「手元のマシンのモジュール」](design-detail-server.md#手元のマシンのモジュール)）。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| ラッパーの ID とコンテナの ID を持つキーの関数（`localSessionKey`・`chunkKey`・`tailKey`） | ラッパーの ID かコンテナの ID に `#` が入る | 形の外の値 | `rows/local.ts` の行の形（`session_id`・`container_id` の正規表現） | 呼び出し元へ返す（行の形の検査で投げる） | 無し（受け取りの前にメタデータの形の検査で 400 にする） | 無し |
| 操作の表の読み込み | 経路の重なり・エンドポイントの形の違い | 定義の誤り | `indexOperations`・`splitName` | 止める（モジュールの読み込みで投げる） | `npm run check` が落ちる | 定義を直す |
| `parseLocalSessionStatus` | 物でない・`schema` が 1 でない | statusline の形の変化・壊れたファイル | 関数の中 | 既定値で続ける（`null`。その回の status を送らない・置かない） | R17 の見出しの status が出ない（前の値が残っていれば古い印つきで出る） | statusline が次に正しく書いたら戻る |
| `parseLocalSessionStatus` | 項目の一部が形の外（数でない使用率・長すぎる文字列） | 版の違い | 項目ごとの検査 | 既定値で続ける（その項目だけを落とす） | その項目だけが出ない | 無し |
| `machineProblem` | 理由のコードの並びに無い理由 | 定義の誤り | zod の列挙 | 止める（形の検査で投げる） | `npm run check` が落ちる | 定義を直す |

ラッパーの ID は `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` に限る。コンテナの ID は `host` か `^[a-z0-9][a-z0-9_.-]{0,63}$` に限る（`host` は開発コンテナの ID には使わない）。どちらも、ソートキーの区切りの `#` と重ならないようにするためである。NDF のラッパーの ID の決まりはこの形より広いかもしれない（未確認: NDF のリポジトリ devbasex/ai-plugins の変更を受け持つ並列開発のレーン（ai-plugins のレーン）で、この課題の実装と同時に決まる）。形に外れたセッションファイルは、nd ランタイムが送らずに操作の記録へ残す。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `chunkEnvelope` | 型 | `operations/machine-endpoint.ts` | `container_id`（ホストで直に動くラッパーなら `host`、開発コンテナなら、セッションファイルの置かれた `/nd-relay/<コンテナの ID>/` のコンテナの ID。nd ランタイムが決め、セッションファイルの値は使わない。表示のための情報で、認可に使わない。設計書の決定 13）・`session_id`・`role`（`organizer`・`conductor`。どちらも受ける）・`file_id`（会話ログの絶対パスの SHA-256 の先頭 16 字の 16 進と、世代の番号を `-` でつないだ文字列。世代は 0 から始め、書き換え・縮み・置き換えのたびに 1 進める。nd ランタイムが世代をパスごとに状態ファイルに持つ）・`offset`（0 以上の整数）・`length`（1 以上 262,144 以下）・`sha256`（本文の SHA-256 の 16 進）・`prev_tail_sha256`（`offset` の直前の 4,096 バイト（`offset` が 4,096 より小さければ 0 からの全部）の SHA-256。`offset` が 0 なら空の文字列）・`read_at`（nd ランタイムが会話ログからそのチャンクを読んだ時刻。最終閲覧時刻の行の `read_at` とは別のもの）・`agent_id`（サブエージェントの会話のチャンクだけ。会話ログのファイルの名前 `agent-<エージェントの ID>.jsonl` から nd ランタイムが決める。`^[A-Za-z0-9_-]{1,64}$`）・`parent_file_id`（サブエージェントの会話だけ。そのファイルを置く本体の会話ログの `file_id`）・`tool_use_id`（サブエージェントの会話だけで任意。Claude Code が隣に置く `agent-<エージェントの ID>.meta.json` の `toolUseId` の値。読めなければ載せない）。3 つとも表示のための情報で、認可に使わない（決定 20） |
| `chunkItem` | 型 | 同上 | `envelope` と、`body`（本文を base64 で。復号した長さが `length` と等しく 256 KB まで）・`gap: true`（「欠落範囲」のマーカー。本文を持たない。会話ログから読めなくなった範囲を、メタデータの `offset` と `length` で指す。`sha256` は空の文字列）のどちらか 1 つ。`gap` には `gap_reason`（`missing`: 手元に残っていない・`paused`: 送るのを止めていた間に書かれた。決定 26）を添える |
| `chunkRequest` | 型 | 同上 | `chunks`（`chunkItem` の並び。0 個以上 `BATCH_MAX_CHUNKS` 個まで、復号した本文の合計が `BATCH_BODY_LIMIT` まで。同じ手元の会話（`container_id`・`session_id`・`agent_id` の組）は 1 つまで。設計書の決定 14）・`statuses`（`statusItem` の並び。0 個以上 `STATUS_BATCH_MAX` 個まで。同じ組は 1 つまで。決定 21）。`chunks` と `statuses` の少なくとも片方は 1 個以上 |
| `statusItem` | 型 | 同上 | `container_id`・`session_id`（本体の手元の会話だけ。サブエージェントの会話は status を持たない）・`status`（`LocalSessionStatus`。nd ランタイムが status のファイルを読んだまま、加工せずに載せる）・`read_at`（nd ランタイムがファイルを読んだ時刻）。チャンクとは別の小さなメタデータで、会話ログのオフセットに関わらない |
| `LocalSessionStatus` | 型 | `packages/contracts/src/local-session-status.ts` | 下の「セッションの状態の形」の表 |
| `RUNTIME_VERSION_HEADER` | 定数 | `operations/machine-endpoint.ts` | `ND-Runtime-Version`（要求のヘッダ）。426 の応答のヘッダは `ND-Runtime-Min-Version` |
| `ND_RUNTIME_MIN_VERSION` | 定数 | 同上 | サーバーが受ける最小の版の既定。この課題の最初の nd ランタイムの版で始め、形の互換を外す変更のときだけ人が上げる（反映のたびの nd ランタイムの版にしない）。設置の設定で上げられる |
| `machineProblem` | 型 | 同上 | エンドポイント `machine` の 426・429 の本文。`{ type: "about:blank", status: 426 \| 429, reason: "runtime_outdated" \| "request_limit" \| "storage_limit", min_version?: string }`。`min_version` は 426 のときだけ。待つ秒はヘッダ `Retry-After` だけに置く |
| `LOCAL_LIMIT_DEFAULTS` | 定数 | `packages/contracts/src/settings.ts` | 保存の量 1,073,741,824 バイト（1 GB。マシンごと、30 日の窓の中のチャンクの本文の合計）・要求 120 本（マシンごと、1 分）・マシン 10 台（利用者ごと）。設置の設定で変えられる（受け方はサーバーの詳細設計） |
| `LOCAL_STATUS_MAX_BYTES` | 定数 | `local-session-status.ts` | 4,096 バイト（status のファイルの大きさの上限。超えたファイルは読まない） |
| `LOCAL_STATUS_STALE_SECONDS` | 定数 | 同上 | 300 秒（`updated_at` からこれを過ぎた status を画面で「古い」として出す） |
| `STATUS_BATCH_MAX` | 定数 | `operations/machine-endpoint.ts` | 16（`statuses` の個数の上限。サーバーはチャンクより先にトランザクションへ入れる） |
| `chunkResponse` | 型 | 同上 | `results`（`chunks` と同じ順の並び。要素は `result`（`stored`・`duplicate`・`offset_gap`・`log_changed`・`deferred`）と、`stored`・`duplicate` なら `next_offset`、`offset_gap`・`log_changed` なら `expected_offset`。`deferred` はこの要求では書かなかったことを示し、nd ランタイムは同じチャンクを次の要求で送る）・`inputs`（画面から手元のオーガナイザーへ送る入力。後の課題 #400 が中身を入れる。この課題では常に空の配列）・`request_interval_seconds` |
| `request_interval_seconds` | 型 | 同上 | 秒の整数。`heartbeatResponse`・`chunkResponse` のどちらにも入れる。値は 2 か 60（設計書の決定 11） |
| `heartbeatRequest` に足す項目 | 型 | 同上 | `sessions`（セッションファイルの `container_id`・`container_name`（ホストは無し）・`session_id`・`name`・`role`・`started_at`・`ndf_version` の並び。ホストと全コンテナで最大 50。`relay: false` のセッションと、一時停止の間のすべてのセッションは載せない。決定 26）・`places`（集めているコンテナの一覧。`container_id`・`container_name`・`state`（`running`・`stopped`・`removed`。nd ランタイムが `container.json` の Docker のコンテナの ID を `docker ps -a` と照合して決める）・`last_seen_at`（そのコンテナのセッションファイルか会話ログが最後に変わった時刻）。`/nd-relay` の下のコンテナごとに 1 つで、32 個まで。ホストは載せない（ホストの置き場は常にある）。収集コンテナを使えなかった回（`collector` が `running` でない）は載せない（サーバーは前の値を保つ）。1 つの置き場のセッションの数を限らない。決定 24）・`statuses`（`statusItem` の並び。`chunkRequest` と同じ形と上限。60 秒のハートビートの回に変わった status を載せてよい）・`paused`（`nd-runtime pause` の間は真で、`sessions`・`statuses` を空にし、`places` を載せない。`sessions` か `statuses` が空でないか `places` があれば 400。サーバーは前の `places` を保つ。決定 26）・`collector`（`running`・`not_running`・`docker_unavailable`・`not_used`。`not_used` は収集コンテナを置いていないとき）・`no_organizer`（役割 `organizer` のセッションファイルがホストにもコンテナにも無いか）・`rejected_sessions`（`checkTranscriptPath` で読まなかったセッションファイルの件数。0 以上の整数）・`key_storage`（`secure_enclave`・`tpm`・`file`）・`registration_jwk`（登録待ちの最初のハートビートだけ。端末キーの公開鍵）。#400 が、セッションファイルの「答えを待つ問いの ID」を `sessions` の要素に足す |
| `heartbeatResponse` に足す項目 | 型 | 同上 | `owner_name`（持ち主の呼び名。登録待ちからの最初のハートビートの応答にだけ載せ、`register` が表示して確認させる。remote.md の決定 218）・`socket_url`（WebSocket API の URL） |
| `socketMessage` | 型 | 同上 | `{ type: "wake" }`。#400 が `input` を足す |
| `collectRequest` | 型 | 同上（nd ランタイムと収集コンテナの間の形。サービスへは送らない） | `op`（`collect`・`sweep`）。`collect` は `cursors`（会話ログごとの `container_id`・`agent_id`（サブエージェントの会話ログだけ）・実パス・device・inode・送信済みのオフセット）と `max_bytes`（合計の上限。`BATCH_BODY_LIMIT`）と `changed_since`（一時停止の記録を変換する回だけ。ミリ秒）。`sweep` は `docker_ids`（`docker ps -a --no-trunc` の ID の並び）と `now`（ミリ秒） |
| `collectResponse` | 型 | 同上 | `collect` は `containers`（`/nd-relay` の下のコンテナの ID と、`container.json` を読めたか・`container.json` の `name`・最後に変わった時刻）・`sessions`（コンテナの ID を付けたセッションファイルの中身と、その本体の会話ログの隣のサブエージェントの会話ログ（実パス・エージェントの ID・`tool_use_id`）。読まなかったものは理由の種類だけ）・`statuses`（コンテナの ID とラッパーの ID を付けた status のファイルの中身。`LOCAL_STATUS_MAX_BYTES` を超えたものと JSON として読めないものは理由の種類だけ）・`reads`（`cursors` の会話ログごとの、device・inode・大きさと、`readChunk` の結果（本文は base64）と、`prev_tail_sha256`）・`changed_logs`（`changed_since` を受けたときだけ。コンテナごとの、その時刻から後に書かれた会話ログの実パス・大きさ・最後に書かれた時刻・作られた時刻。本文は読まない）。`sweep` は消したコンテナの ID の並び |
| `AGENT_ID_PATTERN` | 定数 | `rows/local.ts` | `^[A-Za-z0-9_-]{1,64}$`（エージェントの ID。ソートキーの区切りの `#` と重ならない。Claude Code の今の ID は 17 字の英数字） |
| `BATCH_MAX_CHUNKS` | 定数 | 同上 | 16 |
| `BATCH_BODY_LIMIT` | 定数 | 同上 | 1,048,576 バイト（1 MB。復号した本文の合計） |
| `SWEEP_AFTER_DAYS` | 定数 | 同上 | 30 日（消したコンテナのディレクトリを消すまで） |
| `LOCAL_READ_OPERATIONS` | 定数 | `packages/contracts/src/operations/local.ts` | `machines.list`・`local_sessions.list`・`local_messages.list`（範囲が空の委任が呼べる操作） |
| `machineToken` | 値 | `packages/contracts/src/tokens.ts` | `ndfm_<利用者の ID>.<マシンの ID>.<秘密>`（`tokenPattern("ndfm", "usr", "mch")`） |
| マシンの行の列 | 型 | `rows/local.ts` の `machineRow` | `user_id`（持ち主）・`machine_id`・`name`・`fingerprint`・`key_storage`・`token_sha256`（使用中の値 1 つ・送った未使用の値 1 つ・ローテーション済みの値を新しい順に最大 5 つ、の組。machine.md の決定 163）・`server_nonce`・`recent_jtis`（450 個まで）・`state`（`pending`・`online`・`suspended`・`deleted`）・`suspended_at`・`suspend_reason`・`deleted_at`・`removal_kind`・`last_heartbeat_at`・`runtime_version`・`clock_skew_seconds`・`collector_state`・`created_at`・`version`。名前と型は machine.md の「データ構造」の表の列を #7 と同じ名前で置く。チームの ID は持たない |
| 接続の行の列 | 型 | `rows/local.ts` の `connectionRow` | `user_id`・`machine_id`・`connection_id`・`connected_at`・TTL の列（`connected_at` から 2 時間） |
| nd ランタイムの使う NDF の契約 | 設定値 | `packages/contracts/data/ndf-contract-use.json` | `entrypoints` に `relay` の 2 つのインタフェース（役割のフラグとセッションファイル）、`env` に `site: "local"` の行。インタフェースの ID は NDF が契約の一覧に載せる名前に合わせる（未確認: ai-plugins のレーンで決まる） |

#### セッションの状態の形（`LocalSessionStatus`）

NDF の statusline（ai-plugins のレーン）が、Claude Code から標準入力で受けた JSON から決めた項目だけを抜き出し、共有ディレクトリの `sessions/<ラッパーの ID>.status.json` に上書きで書く（一時ファイルからの名前の変更）。会話の中身は入れない。どの項目も省略でき、欠けた項目は画面に出さない（決定 21）。

| 項目 | 型 | 出どころ（statusline の入力の項目か NDF のラッパー） | 上限 |
| --- | --- | --- | --- |
| `schema` | `1` | 固定 | 1 以外は全体を捨てる |
| `updated_at` | ISO 8601 の時刻 | statusline が書いた時刻 | — |
| `model.id`・`model.display_name` | 文字列 | `model.id`・`model.display_name` | 128 字 |
| `effort` | 文字列 | ラッパーの起動の引数（statusline の入力に無い） | 32 字 |
| `context.used_percentage` | 0 以上の数 | `context_window.total_input_tokens` ÷ `context_window.context_window_size` × 100 | — |
| `context.window_size` | 1 以上の整数 | `context_window.context_window_size` | — |
| `cost_usd` | 0 以上の数 | `cost.total_cost_usd`（そのセッションの、Claude Code が定価で計算した推定） | — |
| `rate_limits.five_hour_used_percentage`・`rate_limits.seven_day_used_percentage` | 0 以上の数 | `rate_limits.five_hour.used_percentage`・`rate_limits.seven_day.used_percentage`（claude.ai の契約のときだけ入力に載る） | — |
| `claude_code_version` | 文字列 | `version` | 32 字 |
| `workspace.repository`・`workspace.branch` | 文字列 | `workspace.current_dir` の git のリポジトリの名前（最上位のディレクトリの名前）とブランチ。フルパスは書かない | 128 字・256 字 |
| `account_label` | 文字列 | relay のアカウントの表示名（ラッパーが渡す）。メールアドレスは書かない | 64 字 |

- statusline は、`updated_at` のほかの項目が変わったとき、または前に書いてから 60 秒たったときだけ書く（statusline は描画のたびに呼ばれるため）。60 秒ごとに書き直すので、セッションが動いている間は `updated_at` が 5 分より古くならない
- 知らない項目は `parseLocalSessionStatus` が落とす。statusline の側が項目を足しても、nd ランタイムとサーバーは壊れない
- ファイルの大きさは `LOCAL_STATUS_MAX_BYTES` まで。超えたファイルは nd ランタイムが読まず、`nd-runtime status` に理由 `status_too_large` を出す

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `machineKey` ほか 6 つ（`rows/local.ts` のキーの関数） | `rowCodec`・`overwriteRow` と、行ごとのキーの関数（`packages/contracts/src/rows/teams.ts` の今の `machineKey` など） | ファイルを読んだ | 同じ形で書く。行の形の検査と版の扱いは `rowCodec` を使う。今の `teams` のマシンの行はダミーデータでしか使っていないので、移行を書かずに外す |
| `machineToken` | `tokenPattern`（`packages/contracts/src/tokens.ts`）・委任の token の形 | ファイルを読んだ | 同じ関数でプレフィックスと 2 つの ID の種類を変える |
| `parseLocalSessionStatus` | zod の `.catch` と `.strip`（`packages/contracts` の今の形の書き方） | ファイルを読んだ | 項目ごとに `.optional().catch(undefined)` を掛け、形に外れた項目だけを落とす |
| `parseLocalSessionStatus` の出どころ | NDF の `ndf-statusline.sh`（NDF 11.4.1） | スクリプトを読んだ | 入力に `model.id`・`model.display_name`・`context_window.context_window_size`・`context_window.total_input_tokens`・`cost.total_cost_usd`・`rate_limits.five_hour.used_percentage`・`rate_limits.seven_day.used_percentage`・`version`・`workspace.current_dir`・`session_id`・`transcript_path` があることを確認した。effort と Claude のアカウントは入力に無い |
| `machineProblem` | `problemBody`（`packages/contracts/src/reasons.ts`） | ファイルを読んだ | 使えない（`strictObject` で `min_version` を持てず、理由のコードの並びに無い）。同じ項目の名前（`type`・`status`・`reason`）にそろえて別の形にする |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `machineKey` ほか 6 つ（`rows/local.ts` のキーの関数） | 見本の行からキーを作り、表の行の種類の `skPattern` に当たる。コンテナの ID だけが違う 2 つの手元の会話のキーが違う。サブエージェントの会話の行とチャンクの行のキーが、同じラッパーの本体の行の後ろ、次のラッパーの行の前に並ぶ（ラッパーの ID が `a` と `a-b` の見本で） | ラッパーの ID とコンテナの ID が 64 字。コンテナの ID が `host`。連番が 16 桁（受けた時刻のミリ秒の値） | ID に `#` を含む行は形の検査で落ちる。エージェントの ID が 65 字か `#`・`.` を含めば落ちる |
| 操作の表（`packages/contracts/test/local-operations.test.ts`） | 足した行の経路が `/v1/local_messages/list`・`/v1/machine/local_messages/create` などになる。見本が形に合う。`local_messages.list` の `direction` を省いた入力が `newer` になる。`local_sessions.list` の行の見本（本体とサブエージェントの会話）が形に合う | `local_messages.list` の `limit` が 50。`local_sessions.list` に `session_id` だけを渡す（`container_id` が無い）と落ちる | `machines.create`・`machines.delete` を委任で引くと `human_only` になり、`machines.list` はならない。`machines.*` の入力にチームの ID が無い |
| `chunkRequest` | 本文か `gap` の片方を持つチャンクの並びの見本が通る。`role` が `conductor` のチャンクも通る | チャンクが 16 個ちょうど。本文の合計が 1 MB ちょうど。本文が 256 KB ちょうど。`offset` が 0 で `prev_tail_sha256` が空 | 両方を持つ・どちらも無い・256 KB を超える本文・復号した長さと `length` の違い・17 個・合計が 1 MB を超える・同じ `container_id`・`session_id`・`agent_id` の組が 2 つ・`container_id` が無いか形の外は落ちる。`agent_id` があって `parent_file_id` が無ければ落ちる。同じラッパーの本体とサブエージェントの会話のチャンクが 1 つずつなら通る |
| `machineToken` | `ndfm_usr_….mch_….<秘密>` が通る | — | チームの ID を持つ token が通らない |
| `chunkRequest`（status） | `chunks` が空で `statuses` だけの要求が通る | `statuses` が 16 個ちょうど。status が 4 KB ちょうど | `chunks` と `statuses` の両方が空・17 個・4 KB を超える status・同じ組の status が 2 つは落ちる。`gap` に `gap_reason` が無いか知らない値なら落ちる |
| `parseLocalSessionStatus`（`packages/contracts/test/local-session-status.test.ts`） | 全項目の見本が同じ値で読める。項目が 1 つも無い（`schema` だけ）見本も通る | 文字列が上限ちょうど。使用率が 0 と 100。`rate_limits` の片方だけ | `schema` が 2・配列・`null` で `null`。知らない項目が落ちる。数でない使用率と上限を超えた文字列がその項目だけ落ち、ほかは残る。メールアドレスの形の `account_label` は形の検査では落とさない（書かないのは statusline の責務。テストの見本は作り物の値だけ） |
| `machineProblem` | 426 の見本（`min_version` つき）と 429 の 2 つの理由の見本が通る | — | 429 に `min_version` があるか、426 に無ければ落ちる |
| `heartbeatRequest` | `paused` が偽で、ホストと 2 つのコンテナ（c1・c2）のセッションと 2 つのコンテナの `places` を持つ見本が通る。`paused` が真で `sessions`・`statuses` が空で `places` の無い見本が通る | 1 つの置き場（c1）にセッションが 3 つある見本が通る。`places` が 32 個ちょうど | `places` の `container_id` が形の外・`host`・33 個なら落ちる。`statuses` が 17 個なら落ちる。`paused` が真で `places` を持てば落ちる |

## DPoP の部品

満たす決定: 決定 1・2、受け入れ条件 6

分け方の理由: 決定 2 のとおり、照合は [machine.md の「要求の検証の判定」](../../docs/design/machine.md#要求の検証の判定) の行を上から順に当てる 1 つの関数にする。行の読み込み・止める書き込み・通知はポート（`DpopPort`）として受ける。照合を通った要求で書く値（新しいサーバーの nonce・記す `jti`・token の差し替え）は、関数が書かずに結果として返す。呼ぶ側が、その要求の書き込みと同じ条件付きの書き込みで書くためである（machine.md の決定 163）。proof の署名は引数の署名器に任せ、端末キーの値を受けない（決定 9）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createDpopProof` | `packages/core/src/auth/dpop.ts` | 新設 | `(input: ProofInput, sign: (data: Uint8Array) => Promise<Uint8Array>) => Promise<string>` | `typ: "dpop+jwt"`・`alg: "ES256"`・`jwk`（端末キーの公開鍵）のヘッダと、`htm`・`htu`・`iat`・`jti`・`ath`・`bdh`・`rqn`・`nonce` を持つペイロードを base64url で組み、署名器が返す 64 バイトの署名（r と s を並べた形）を付けた JWS を返す |
| `verifyDpopRequest` | 同上 | 新設 | `(req: DpopRequest, port: DpopPort, options: DpopOptions) => Promise<DpopVerdict>` | 判定テーブルの行を順に当て、最初に当たった行の扱いを返し、通る行なら書く値を返す |
| `bodyDigest` | 同上 | 新設 | `(body: Uint8Array) => Promise<string>` | 本文のバイト列の SHA-256 を base64url で返す（`bdh` と `ath` の計算） |

この文書で「<数> の行」と書くのは、machine.md の「要求の検証の判定」の表の「順」の番号である。API はこの表を上の行から順に照合し、最初に当たった行で扱いを決める。この文書が番号で引く行は次のとおりである。

| 行 | 当たる要求 | 扱い |
| --- | --- | --- |
| 2 の行 | 登録を解除したマシン・止めたマシン・登録の token の期限を過ぎたマシンからの要求 | 401 `machine_deleted` か `machine_suspended`。マシンの状態は変えない |
| 4 の行 | token は受ける値か退いた値で、proof のキー（ヘッダの JWK のフィンガープリント）が登録したキーと違う要求（署名の正否を問わない） | 401 `dpop_invalid`。マシンは止めない |
| 10 の行 | proof の `nonce` が、マシンの行の今のサーバーの nonce と合わない要求 | 401 `use_dpop_nonce`。応答のヘッダで今の nonce を返す。マシンは止めない |
| 11 の行 | 600 秒以内に受けた `jti` の数が上限（450 個）に達した後に来た、登録したキーの正しい proof つきの要求 | 401 `machine_suspended`。マシンを止める（`token_reused`） |
| 12 の行 | 使い終えた（退いた）token か、組に無い token を、登録したキーの正しい proof つきで出した要求 | 401 `machine_suspended`。マシンを止める（`token_reused`） |

- `verifyDpopRequest`
  - 事前条件: `req.token` は Bearer の値、`req.body` は受けたままのバイト列（JSON に読む前。WebSocket の `$connect` では空のバイト列）
  - 事後条件: 拒む行に当たったときは `{ ok: false, status: 401, reason, row, nonce?, suspend? }` を返す。止める行（11・12）では `port.suspend` を呼び終えている。通る行では `{ ok: true, subject, accept: { jti, iat, nextServerNonce, tokenUse: "current" \| "unused" } }` を返し、行は書いていない
  - 副作用: `port.load`（行の読み込み）・`port.suspend`（止める行）・`port.notify`（通知の列が「しない」でない行）

型 `DpopRequest`・`DpopPort`・`DpopSubject`・`DpopOptions`・`DpopVerdict` の項目は `dpop.ts` の型の定義に書き、ここには写さない。`DpopSubject` は、状態・登録したキーのフィンガープリント・token の要約値の組・今のサーバーの nonce・600 秒以内の `jti` の並び・登録待ちのフラグを持つ。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `verifyDpopRequest` | 判定テーブルの拒む行 | token・proof・nonce・`jti` の誤り | 関数の中 | 呼び出し元へ返す（401 と理由） | nd ランタイムは 401 の理由ごとに扱う（[nd ランタイムの詳細設計](design-detail-nd-runtime.md#nd-ランタイム)） | 10 の行は同じ token で proof を作り直して送り直せる。11・12 の行は登録し直すまで再実行できない |
| `verifyDpopRequest` | `port.load` が投げる | DynamoDB の障害 | 関数の中 | 呼び出し元へ投げる | 呼ぶ側が 503 にする | nd ランタイムが送り直す |
| `verifyDpopRequest` | `port.suspend` が条件に外れる | 同じ行を別の要求が先に書いた | `port.suspend` | 行を読み直して 2 の行から判定し直す（machine.md の「2 の行の状態の読み方」） | 401 | 再実行の可否は判定し直した結果による |
| `verifyDpopRequest` | `port.notify` が投げる | 通知の書き込みの障害 | 関数の中 | 既定値で続ける（通知を落としても 401 は返す。ログに警告） | 401 | 通知は落ちる |
| `createDpopProof` | 署名器が投げるか 64 バイトでない値を返す | 鍵の保管庫の障害・ヘルパーの失敗 | 関数の中 | 呼び出し元へ投げる | nd ランタイムの `run` が「端末キーで署名できません」をログに出し、終了コード 1 | 保管庫の状態を直して起動し直す。キーが失われていれば `init --new-key` から登録し直す |

通知を落としても 401 を返すのは、通知の障害で正規でない要求を通さないためである。

### 分岐の条件と結果

判定テーブルの行の中身は machine.md にあり、ここには写さない。この課題で読み替える点だけを並べる。

| 条件 | 結果 |
| --- | --- |
| 応答の署名の行と、最後に検証できたハートビートの nonce の行 | 当てない（#7 が足す。remote.md の決定 220） |
| 通知先の列 | machine.md の通知先の代わりに、マシンの持ち主本人を `port.notify` に渡す。通知の仕組みがまだ無いので、呼ぶ側は持ち主の操作の記録（`USER#<持ち主>`）へ残す（[サーバーの詳細設計の「手元のマシンのモジュール」](design-detail-server.md#手元のマシンのモジュール)の決めたこと） |
| 11 の行の `jti` の上限 | `options.jtiLimit`。450（remote.md の決定 201） |
| 2 の行の経路の例外（消去の通知） | 当てない。この課題に消去の通知の経路は無い（#7） |
| 登録待ちの最初のハートビート | machine.md の「登録待ちのマシンの最初のハートビート」のとおり。本文の公開鍵は `req.registrationJwk` で受ける |
| WebSocket の `$connect` | `htm` は `GET`、`htu` は WebSocket API の URL、`bdh` は空のバイト列の要約値で照合する |

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `verifyDpopRequest` | jose（LIB1）の `compactVerify`・`EmbeddedJWK`・`calculateJwkThumbprint` | 設計書の決定 2 | 使う |
| `createDpopProof` | jose の `SignJWT` | 設計書の決定 2 | 使えない（キーの値を受けて署名するので、取り出せない端末キーでは署名できない）。ヘッダとペイロードの組み立てを自分で書き、作った proof を `verifyDpopRequest` で通すテストで縛る |
| `verifyDpopRequest` | `secretMatches`・`parseMachineToken`（`packages/core/src/auth/tokens.ts`） | ファイルを読んだ | token の読み取りと、秘密の部分と要約値の照合に使う |
| `bodyDigest` | `packages/contracts/src/sha256.ts` | ファイルの頭の注記を読んだ | 使わない（秘密に関わる値には使わない決まり）。WebCrypto の `crypto.subtle.digest` を使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createDpopProof` | WebCrypto で作った P-256 のキーの署名器で作った proof を `verifyDpopRequest` が通す | サーバーの nonce を持たない最初のハートビート。空の本文（`$connect`） | 署名器が 64 バイトでない値を返すと投げる |
| `verifyDpopRequest` | 使用中の値と送った未使用の値でそれぞれ通り、`tokenUse` が合う | `iat` が前後 300 秒ちょうど。`jti` の並びが 449 個と 450 個 | 拒む行を 1 つずつ起こし、行の番号・状態・理由・通知・止めるかが表のとおり。11・12 の行で `suspend` が 1 回呼ばれる。`notify` が投げても 401 |
| `bodyDigest` | 既知の本文の値と合う | 空の本文 | — |

